import { timingSafeEqual } from "node:crypto";
import type { DatabaseLike } from "./db.ts";
import { newId, nowMs } from "./db.ts";

/**
 * Integração de pagamento — CAKTO
 * =================================
 *
 * Reescrito com base na documentação oficial da Cakto, consultada nesta
 * revisão:
 *   - Guia geral de webhooks:
 *     https://ajuda.cakto.com.br/pt-br/articles/1-como-funcionam-os-webhooks-na-cakto-guia-completo
 *   - Documentação técnica (Mintlify):
 *     /webhooks/visao-geral, /webhooks/pagamento-unico,
 *     /webhooks/pagamento-recorrente, /webhooks/cancelamento,
 *     /webhooks/renovacao, /webhooks/eventos, /webhooks/status
 *
 * O que a documentação CONFIRMA (não é suposição):
 *   - Todo payload é um POST em JSON com exatamente 3 campos no nível raiz:
 *     `secret`, `event` e `data`.
 *   - A AUTENTICAÇÃO é a comparação direta de `secret` (corpo do JSON) com a
 *     "Chave Secreta" configurada no painel — não é um header HTTP, não é
 *     HMAC, não é assinatura criptográfica. A própria Cakto documenta o
 *     exemplo de código assim: `if (secret !== process.env.WEBHOOK_SECRET)
 *     return res.status(401).end()`. (Isto corrige a implementação anterior
 *     deste arquivo, que assumia um header `x-cakto-signature` com HMAC —
 *     isso NUNCA foi confirmado pela documentação e foi removido.)
 *   - Eventos oficiais e o que disparam cada um: `purchase_approved`
 *     (pagamento único OU recorrente aprovado — inclui `data.subscription`
 *     só quando é recorrente), `purchase_refused`, `pix_gerado`,
 *     `boleto_gerado`, `picpay_gerado`, `refund`, `chargeback`,
 *     `subscription_canceled`, `subscription_renewed`, `checkout_abandonment`.
 *   - `data.customer.email`, `data.id` (id do pedido), `data.product.id`,
 *     `data.product.type` (`unique` | `subscription`), `data.subscription.id`
 *     e `data.subscription.next_payment_date` existem exatamente como
 *     confirmado nos exemplos de payload da documentação técnica.
 *   - A Cakto reenvia webhooks automaticamente em caso de falha (retry) e
 *     permite reenvio manual pelo dashboard — por isso a idempotência é
 *     obrigatória.
 *
 * ⚠️ AINDA PENDENTE (não documentado nas páginas consultadas — não foi
 * inventado, precisa de confirmação real antes de produção):
 *   - O payload exato de `refund` e `chargeback` não tem uma página de
 *     exemplo dedicada (só `pagamento-unico`, `pagamento-recorrente`,
 *     `cancelamento` e `renovacao` têm). Assumimos que seguem o mesmo
 *     formato-base (`secret`/`event`/`data.id`/`data.customer.email`) por
 *     consistência com todos os outros eventos documentados — mas isso só
 *     será 100% confirmado com um evento de teste real desses dois casos
 *     enviado pelo painel da Cakto.
 *   - Não há confirmação de que a Cakto reenvia o MESMO `data.id` em um
 *     reenvio automático/manual (bastante provável, já que é o id do
 *     pedido, mas não está escrito explicitamente). A idempotência abaixo
 *     assume que sim.
 *
 * MODELO COMERCIAL (revisão desta etapa — não altera R$29,90 nem R$19,90):
 *   Kit (R$29,90, pagamento único) → compra aprovada concede 7 dias de
 *   trial. A verificação de e-mail NÃO inicia trial (só confirma o
 *   e-mail). Cada e-mail só recebe um trial, para sempre — controlado por
 *   `trial_registry`. Uma compra do Kit que chega antes do cadastro fica
 *   guardada em `kit_purchases` (claimed_user_id = NULL) e é vinculada
 *   assim que a conta for criada com o mesmo e-mail (ver
 *   `vincularComprasPendentes`, chamada pelo POST /signup em server.ts).
 */

export const TRIAL_DIAS = 7;
const TRIAL_MS = TRIAL_DIAS * 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Modelo interno de eventos (o que o resto do sistema entende)
// ---------------------------------------------------------------------------

export type EventoInterno =
  | "COMPRA_APROVADA" // purchase_approved de produto do tipo "unique" (compra do Kit) → concede trial
  | "ASSINATURA_ATIVA" // purchase_approved (com subscription) OU subscription_renewed
  | "ASSINATURA_CANCELADA" // subscription_canceled
  | "REEMBOLSO" // refund
  | "CHARGEBACK" // chargeback
  | "DESCONHECIDO"; // qualquer outro evento — registrado, sem efeito no acesso

export interface EventoNormalizado {
  tipo: EventoInterno;
  /** true se `event` é um dos 10 identificadores documentados pela Cakto, mesmo quando não afeta o acesso. */
  eventoOficialReconhecido: boolean;
  eventoOriginal: string;
  providerEventId: string;
  /** data.id — id do pedido, usado também para casar com kit_purchases.provider_order_id. */
  pedidoId: string;
  email: string | null;
  /** data.subscription.next_payment_date, convertida para epoch ms, quando existir. */
  periodoFimMs: number | null;
  productType: "unique" | "subscription" | null;
}

export type ResultadoNormalizacao = { ok: true; evento: EventoNormalizado } | { ok: false; erro: "PAYLOAD_INVALIDO" };

// Os 10 identificadores de evento documentados em /webhooks/eventos.
const EVENTOS_OFICIAIS = new Set([
  "purchase_approved",
  "purchase_refused",
  "pix_gerado",
  "boleto_gerado",
  "picpay_gerado",
  "refund",
  "chargeback",
  "subscription_canceled",
  "subscription_renewed",
  "checkout_abandonment",
]);

// ---------------------------------------------------------------------------
// Passo 1 — validar o campo `secret` do corpo (mecanismo oficial confirmado)
// ---------------------------------------------------------------------------

export type ResultadoAutenticacao = "VALIDO" | "INVALIDO" | "SEM_SEGREDO_CONFIGURADO";

/**
 * Confere `payload.secret` contra a Chave Secreta configurada no painel da
 * Cakto (guardada aqui em PRECOCERTO_CAKTO_WEBHOOK_SECRET). Comparação em
 * tempo constante para não vazar informação por timing.
 */
export function verificarSecretCakto(secretRecebido: unknown, segredoConfigurado: string | undefined): ResultadoAutenticacao {
  if (!segredoConfigurado) return "SEM_SEGREDO_CONFIGURADO";
  if (typeof secretRecebido !== "string" || secretRecebido.length === 0) return "INVALIDO";
  const a = Buffer.from(secretRecebido);
  const b = Buffer.from(segredoConfigurado);
  if (a.length !== b.length) return "INVALIDO";
  return timingSafeEqual(a, b) ? "VALIDO" : "INVALIDO";
}

// ---------------------------------------------------------------------------
// Passo 2 — normalizar o payload oficial em um evento interno
// ---------------------------------------------------------------------------

function paraEpochMs(valor: unknown): number | null {
  if (valor === null || valor === undefined) return null;
  const parsed = Date.parse(String(valor));
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Mapeamento EXPLÍCITO por `event` — sem heurística por palavra-chave.
 * `purchase_approved` é o único evento ambíguo: distinguimos compra única
 * de assinatura pela presença de `data.subscription` e por
 * `data.product.type === "subscription"`, exatamente como a documentação
 * de pagamento recorrente instrui.
 */
export function normalizarEventoCakto(payload: any): ResultadoNormalizacao {
  if (!payload || typeof payload !== "object" || typeof payload.event !== "string" || !payload.data || typeof payload.data !== "object") {
    return { ok: false, erro: "PAYLOAD_INVALIDO" };
  }

  const data = payload.data;
  const eventoOriginal: string = payload.event;
  const email: string | null = typeof data.customer?.email === "string" ? data.customer.email.trim().toLowerCase() : null;
  const pedidoId: string = data.id !== undefined && data.id !== null ? String(data.id) : newId();
  const providerEventId = `${eventoOriginal}:${pedidoId}`;
  const productType: "unique" | "subscription" | null = data.product?.type === "subscription" || data.product?.type === "unique" ? data.product.type : null;
  const temAssinatura = !!data.subscription;
  const periodoFimMs = paraEpochMs(data.subscription?.next_payment_date);
  const eventoOficialReconhecido = EVENTOS_OFICIAIS.has(eventoOriginal);

  let tipo: EventoInterno = "DESCONHECIDO";
  switch (eventoOriginal) {
    case "purchase_approved":
      // Confirmado pela doc de pagamento recorrente: mesma cobrança usa
      // este evento tanto na primeira aprovação quanto nas renovações.
      tipo = productType === "subscription" || temAssinatura ? "ASSINATURA_ATIVA" : "COMPRA_APROVADA";
      break;
    case "subscription_renewed":
      tipo = "ASSINATURA_ATIVA";
      break;
    case "subscription_canceled":
      tipo = "ASSINATURA_CANCELADA";
      break;
    case "refund":
      tipo = "REEMBOLSO";
      break;
    case "chargeback":
      tipo = "CHARGEBACK";
      break;
    default:
      // purchase_refused, pix_gerado, boleto_gerado, picpay_gerado,
      // checkout_abandonment e qualquer evento futuro não mapeado: não
      // afetam o acesso. Ficam registrados em payment_events para auditoria.
      tipo = "DESCONHECIDO";
  }

  return {
    ok: true,
    evento: { tipo, eventoOficialReconhecido, eventoOriginal, providerEventId, pedidoId, email, periodoFimMs, productType },
  };
}

// ---------------------------------------------------------------------------
// Passo 3 — Kit → trial (registro da compra, vínculo, concessão única)
// ---------------------------------------------------------------------------

export interface ResultadoConcessaoTrial {
  concedido: boolean;
  motivo: "CONCEDIDO" | "EMAIL_JA_TEVE_TRIAL" | "USUARIO_JA_TEM_ASSINATURA";
}

/**
 * Concede o trial de 7 dias UMA ÚNICA VEZ por e-mail (nunca reinicia,
 * mesmo com compra duplicada do Kit ou conta recriada). Cria a linha em
 * `subscriptions` só se o usuário ainda não tiver nenhuma.
 */
export async function concederTrialSeElegivel(db: DatabaseLike, email: string, userId: string, now: number = nowMs()): Promise<ResultadoConcessaoTrial> {
  const jaTeveTrial = await db.prepare("SELECT email FROM trial_registry WHERE email = ?").get(email);
  if (jaTeveTrial) return { concedido: false, motivo: "EMAIL_JA_TEVE_TRIAL" };

  const subExistente = await db.prepare("SELECT user_id FROM subscriptions WHERE user_id = ?").get(userId);
  if (subExistente) {
    // Já existe assinatura por outro motivo (ex.: concessão manual do admin
    // antes da compra). Não sobrescreve — só consome o direito ao trial
    // deste e-mail, para nunca conceder de novo no futuro.
    await db.prepare("INSERT OR IGNORE INTO trial_registry (email, first_trial_started_at) VALUES (?, ?)").run(email, now);
    return { concedido: false, motivo: "USUARIO_JA_TEM_ASSINATURA" };
  }

  await db.prepare("INSERT INTO subscriptions (user_id, status, trial_started_at, trial_ends_at) VALUES (?, 'trial', ?, ?)").run(userId, now, now + TRIAL_MS);
  await db.prepare("INSERT OR IGNORE INTO trial_registry (email, first_trial_started_at) VALUES (?, ?)").run(email, now);
  return { concedido: true, motivo: "CONCEDIDO" };
}

/**
 * Registra a compra do Kit de forma idempotente (mesmo pedido nunca gera
 * duas linhas). Chamada tanto pelo webhook (`purchase_approved` do Kit)
 * quanto — indiretamente, para leitura — pelo cadastro.
 */
async function registrarCompraKit(db: DatabaseLike, params: { providerOrderId: string; email: string; now: number }): Promise<void> {
  const jaExiste = await db.prepare("SELECT id FROM kit_purchases WHERE provider = 'cakto' AND provider_order_id = ?").get(params.providerOrderId);
  if (jaExiste) return;
  await db.prepare("INSERT INTO kit_purchases (id, provider, provider_order_id, email, status, purchased_at) VALUES (?,?,?,?,?,?)").run(
    newId(),
    "cakto",
    params.providerOrderId,
    params.email,
    "aprovada",
    params.now
  );
}

/**
 * Chamada no momento do CADASTRO (POST /signup em server.ts): procura
 * compra(s) do Kit já aprovadas para este e-mail que ainda não foram
 * vinculadas a nenhuma conta (a compra chegou antes do cadastro) e
 * concede o trial agora, sem perder a compra.
 */
export async function vincularComprasPendentes(db: DatabaseLike, email: string, userId: string, now: number = nowMs()): Promise<ResultadoConcessaoTrial | null> {
  const pendente = await db
    .prepare("SELECT id FROM kit_purchases WHERE email = ? AND status = 'aprovada' AND claimed_user_id IS NULL ORDER BY purchased_at ASC LIMIT 1")
    .get(email) as any;
  if (!pendente) return null;
  await db.prepare("UPDATE kit_purchases SET claimed_user_id = ?, claimed_at = ? WHERE id = ?").run(userId, now, pendente.id);
  // Vincula qualquer outra compra pendente do mesmo e-mail (ex.: comprou 2x
  // antes de cadastrar), sem conceder trial extra — a concessão é única.
  await db.prepare("UPDATE kit_purchases SET claimed_user_id = ?, claimed_at = ? WHERE email = ? AND claimed_user_id IS NULL").run(userId, now, email);
  return await concederTrialSeElegivel(db, email, userId, now);
}

// ---------------------------------------------------------------------------
// Passo 4 — aplicar o evento (idempotente, registrado, sem checkout próprio)
// ---------------------------------------------------------------------------

export type ResultadoAplicacao =
  | { status: "IGNORADO_DUPLICADO" }
  | { status: "USUARIO_NAO_ENCONTRADO" }
  | { status: "COMPRA_REGISTRADA_AGUARDANDO_CADASTRO" } // kit comprado antes de existir conta — não é erro
  | { status: "SEM_ASSINATURA_INICIADA" }
  | { status: "SEM_EMAIL_NO_PAYLOAD" }
  | { status: "EVENTO_SEM_EFEITO_NO_ACESSO" } // DESCONHECIDO, mas registrado
  | { status: "APLICADO"; tipo: EventoInterno; userId: string };

/**
 * Aplica um evento já normalizado. Sempre registra em `payment_events`
 * primeiro (idempotência via UNIQUE(provider, provider_event_id), usando
 * `event:data.id` como chave) antes de tocar em `subscriptions`.
 *
 * Regra do produto (preservada, não duplicada aqui):
 *  - `COMPRA_APROVADA` (Kit) concede o trial (uma única vez por e-mail —
 *    ver `concederTrialSeElegivel`). Se a conta ainda não existir, a
 *    compra fica registrada em `kit_purchases` e é vinculada no cadastro
 *    (`vincularComprasPendentes`, chamada por server.ts) — nada se perde.
 *  - `ASSINATURA_ATIVA` cobre tanto a primeira aprovação da assinatura
 *    mensal quanto renovações (`subscription_renewed` ou `purchase_approved`
 *    recorrente) — cria a assinatura se ainda não existir, ou estende o
 *    período se já existir.
 *  - `ASSINATURA_CANCELADA` só muda `subscriptions.status` para
 *    "cancelada" — quem decide se o acesso continua até o fim do período
 *    pago é a função `decidirAcesso` em access.ts (não alterada), que já
 *    lê `current_period_end`. Este módulo não recalcula nem duplica essa
 *    lógica de bloqueio.
 *  - `REEMBOLSO` e `CHARGEBACK` mudam o status para "estornada", que
 *    `access.ts` já trata como bloqueio imediato (regra existente).
 */
export async function aplicarEventoCakto(db: DatabaseLike, evento: EventoNormalizado, rawBody: string): Promise<ResultadoAplicacao> {
  const now = nowMs();

  const jaExiste = await db.prepare("SELECT id FROM payment_events WHERE provider = 'cakto' AND provider_event_id = ?").get(evento.providerEventId);
  if (jaExiste) return { status: "IGNORADO_DUPLICADO" };

  let userId: string | null = null;
  if (evento.email) {
    const user = await db.prepare("SELECT id FROM users WHERE email = ?").get(evento.email) as any;
    userId = user ? user.id : null;
  }

  await db.prepare(
    "INSERT INTO payment_events (id, provider, provider_event_id, event_type, user_id, raw, received_at, processed) VALUES (?,?,?,?,?,?,?,1)"
  ).run(newId(), "cakto", evento.providerEventId, evento.eventoOriginal, userId, rawBody, now);

  if (evento.tipo === "DESCONHECIDO") return { status: "EVENTO_SEM_EFEITO_NO_ACESSO" };
  if (!evento.email) return { status: "SEM_EMAIL_NO_PAYLOAD" };

  // COMPRA_APROVADA (Kit) é o único evento que faz sentido sem a conta já
  // existir — a compra normalmente vem ANTES do cadastro. Guarda e sai.
  if (evento.tipo === "COMPRA_APROVADA") {
    await registrarCompraKit(db, { providerOrderId: evento.pedidoId, email: evento.email, now });
    if (!userId) return { status: "COMPRA_REGISTRADA_AGUARDANDO_CADASTRO" };
    await concederTrialSeElegivel(db, evento.email, userId, now);
    return { status: "APLICADO", tipo: evento.tipo, userId };
  }

  if (!userId) return { status: "USUARIO_NAO_ENCONTRADO" };

  const periodoFim = evento.periodoFimMs ?? now + 30 * 24 * 60 * 60 * 1000; // fallback se a Cakto não enviar next_payment_date

  switch (evento.tipo) {
    case "ASSINATURA_ATIVA": {
      const sub = await db.prepare("SELECT user_id FROM subscriptions WHERE user_id = ?").get(userId);
      if (sub) {
        await db.prepare("UPDATE subscriptions SET status='ativa', current_period_end=?, gateway='cakto', last_event_at=? WHERE user_id=?").run(
          periodoFim,
          now,
          userId
        );
      } else {
        // Assinatura aprovada sem trial prévio (ex.: cliente pagou direto,
        // sem passar pelo Kit). Cria a assinatura já ativa.
        await db.prepare(
          "INSERT INTO subscriptions (user_id, status, trial_started_at, trial_ends_at, current_period_end, gateway, last_event_at) VALUES (?, 'ativa', ?, ?, ?, 'cakto', ?)"
        ).run(userId, now, now, periodoFim, now);
        await db.prepare("INSERT OR IGNORE INTO trial_registry (email, first_trial_started_at) VALUES (?, ?)").run(evento.email, now);
      }
      return { status: "APLICADO", tipo: evento.tipo, userId };
    }

    case "ASSINATURA_CANCELADA": {
      const sub = await db.prepare("SELECT user_id FROM subscriptions WHERE user_id = ?").get(userId);
      if (!sub) return { status: "SEM_ASSINATURA_INICIADA" };
      await db.prepare("UPDATE subscriptions SET status='cancelada', canceled_at=?, last_event_at=? WHERE user_id=?").run(now, now, userId);
      return { status: "APLICADO", tipo: evento.tipo, userId };
    }

    case "REEMBOLSO":
    case "CHARGEBACK": {
      const sub = await db.prepare("SELECT user_id FROM subscriptions WHERE user_id = ?").get(userId);
      if (!sub) return { status: "SEM_ASSINATURA_INICIADA" };
      await db.prepare("UPDATE subscriptions SET status='estornada', last_event_at=? WHERE user_id=?").run(now, userId);
      return { status: "APLICADO", tipo: evento.tipo, userId };
    }

    default:
      return { status: "EVENTO_SEM_EFEITO_NO_ACESSO" };
  }
}

/**
 * PENDENTE — checklist do que falta confirmar/configurar no painel da
 * Cakto antes de considerar esta integração pronta para produção. Nada
 * abaixo foi inventado: é exatamente o que a documentação consultada não
 * cobre, ou o que só existe dentro do painel (não em documentação pública).
 *
 * 1. Criar o webhook em Integrações > Webhooks, com a URL de produção
 *    (`https://SEU-DOMINIO/webhook/cakto`).
 * 2. Selecionar o(s) Produto(s) que devem acionar este webhook.
 * 3. Selecionar os eventos: purchase_approved, subscription_canceled,
 *    subscription_renewed, refund, chargeback (mínimo necessário para o
 *    controle de acesso do Preço Certo).
 * 4. Definir a Chave Secreta no painel e usar o MESMO valor em
 *    PRECOCERTO_CAKTO_WEBHOOK_SECRET no servidor.
 * 5. Usar "Enviar evento de teste" (menu de três pontos do webhook) para
 *    cada evento relevante e confirmar no Request Bin (ou direto no nosso
 *    log) que o payload bate com o que este módulo espera — especialmente
 *    `refund` e `chargeback`, cujo payload exato ainda não foi visto.
 * 6. Confirmar, com um evento de teste real, se um reenvio (automático ou
 *    pelo botão "Reenviar Este Webhook") chega com o mesmo `data.id` —
 *    a idempotência aqui depende disso.
 * 7. Depois de configurado, verificar no Dashboard de Webhooks da Cakto
 *    (cards "Enviados"/"Entregues"/"Falharam") que os eventos de teste
 *    chegaram e que nosso endpoint respondeu 200.
 */
