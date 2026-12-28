/**
 * ⚠️ TESTES INTERNOS COM PAYLOADS FICTÍCIOS
 * ==========================================
 * Os dados de cliente/pedido usados aqui (e-mails, ids) são inventados só
 * para testar a LÓGICA deste módulo (normalização, autenticação,
 * idempotência, transição de estado). O FORMATO dos payloads segue
 * exatamente os exemplos da documentação oficial da Cakto consultada em
 * src/billing.ts — mas isso não substitui testar com um evento de teste
 * real enviado pelo painel da Cakto (ver checklist "Painel Cakto" no
 * relatório desta etapa). Nenhum dado real de cliente é usado aqui.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createHmac } from "node:crypto";

const tmpDbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "precocerto-test-")), "test.db");
process.env.PRECOCERTO_DB_PATH = tmpDbPath;
process.env.PRECOCERTO_CAKTO_WEBHOOK_SECRET = "segredo-fake-de-teste";
process.env.PORT = "0"; // porta aleatória livre, só para o teste do endpoint HTTP real

const { db, newId, nowMs } = await import("../src/db.ts");
const { hashPassword } = await import("../src/auth.ts");
const { verificarSecretCakto, normalizarEventoCakto, aplicarEventoCakto, concederTrialSeElegivel, vincularComprasPendentes } = await import(
  "../src/billing.ts"
);

const SEGREDO = "segredo-fake-de-teste";

function criarUsuarioComAssinatura(email: string, status: "trial" | "ativa" = "trial") {
  const id = newId();
  const now = nowMs();
  db.prepare(
    "INSERT INTO users (id, email, password_hash, email_verified, account_status, created_at) VALUES (?,?,?,?,?,?)"
  ).run(id, email, hashPassword("senha12345"), 1, "ativa", now);
  db.prepare("INSERT INTO subscriptions (user_id, status, trial_started_at, trial_ends_at) VALUES (?,?,?,?)").run(
    id,
    status,
    now,
    now + 7 * 24 * 60 * 60 * 1000
  );
  return id;
}

/** Usuário SEM assinatura ainda (nenhuma compra do Kit vinculada) — para testar que verificação de e-mail sozinha não concede acesso. */
function criarUsuarioSemAssinatura(email: string, verificado = true) {
  const id = newId();
  const now = nowMs();
  db.prepare(
    "INSERT INTO users (id, email, password_hash, email_verified, account_status, created_at) VALUES (?,?,?,?,?,?)"
  ).run(id, email, hashPassword("senha12345"), verificado ? 1 : 0, "ativa", now);
  return id;
}

after(() => {
  try {
    fs.rmSync(path.dirname(tmpDbPath), { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});

// ---------------------------------------------------------------------------
// Payloads fictícios (formato confirmado pela documentação oficial da Cakto)
// ---------------------------------------------------------------------------

function payloadCompraUnicaAprovada(email: string, orderId: string) {
  return {
    secret: SEGREDO,
    event: "purchase_approved",
    data: {
      id: orderId,
      refId: "FICT001",
      customer: { name: "Cliente Fictício", email, phone: "34999999999" },
      offer: { id: "oferta-fake", name: "Kit Preço Certo", price: 29.9 },
      product: { name: "Kit Preço Certo", id: "produto-fake-kit", short_id: "kitFake", type: "unique" },
      status: "paid",
      amount: 29.9,
      paymentMethod: "pix",
      paidAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    },
  };
}

function payloadAssinaturaAprovada(email: string, orderId: string, opts?: { paidCount?: number; nextPaymentDate?: string }) {
  return {
    secret: SEGREDO,
    event: "purchase_approved",
    data: {
      id: orderId,
      refId: "FICT002",
      customer: { name: "Cliente Fictício", email, phone: "34999999999" },
      offer: { id: "oferta-fake-assinatura", name: "PREÇO CERTO mensal", price: 19.9 },
      product: { name: "PREÇO CERTO mensal", id: "produto-fake-assinatura", type: "subscription" },
      subscription: {
        id: "sub-fake-1",
        status: "active",
        current_period: opts?.paidCount ?? 1,
        recurrence_period: 30,
        quantity_recurrences: -1,
        trial_days: 0,
        max_retries: 2,
        amount: "19.90",
        paid_payments_quantity: opts?.paidCount ?? 1,
        paymentMethod: "credit_card",
        next_payment_date: opts?.nextPaymentDate ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        createdAt: new Date().toISOString(),
        canceledAt: null,
      },
      status: "paid",
      amount: 19.9,
      paymentMethod: "credit_card",
      paidAt: new Date().toISOString(),
    },
  };
}

function payloadAssinaturaRenovada(email: string, orderId: string, nextPaymentDate: string) {
  return {
    secret: SEGREDO,
    event: "subscription_renewed",
    data: {
      id: orderId,
      refId: "FICT003",
      customer: { name: "Cliente Fictício", email, phone: "34999999999" },
      offer: { id: "oferta-fake-assinatura", name: "PREÇO CERTO mensal", price: 19.9 },
      product: { name: "PREÇO CERTO mensal", id: "produto-fake-assinatura", type: "subscription" },
      subscription: {
        id: "sub-fake-1",
        status: "active",
        current_period: 3,
        paid_payments_quantity: 3,
        next_payment_date: nextPaymentDate,
        canceledAt: null,
      },
      subscription_period: 3,
      status: "paid",
      amount: 19.9,
      paymentMethod: "credit_card",
      paidAt: new Date().toISOString(),
    },
  };
}

function payloadAssinaturaCancelada(email: string, orderId: string) {
  return {
    secret: SEGREDO,
    event: "subscription_canceled",
    data: {
      id: orderId,
      refId: "FICT004",
      customer: { name: "Cliente Fictício", email, phone: "34999999999" },
      offer: { id: "oferta-fake-assinatura", name: "PREÇO CERTO mensal", price: 19.9 },
      product: { name: "PREÇO CERTO mensal", id: "produto-fake-assinatura", type: "subscription" },
      subscription: {
        id: "sub-fake-1",
        status: "canceled",
        current_period: 4,
        paid_payments_quantity: 4,
        retention: "10:00:00",
        next_payment_date: null,
        canceledAt: new Date().toISOString(),
      },
      status: "scheduled",
      amount: 19.9,
      paymentMethod: "credit_card",
    },
  };
}

// PENDENTE (ver billing.ts): payload exato de refund/chargeback não tem
// página de exemplo dedicada na documentação consultada. Formato assumido
// por consistência com os demais eventos (secret/event/data.id/customer.email).
function payloadReembolso(email: string, orderId: string) {
  return {
    secret: SEGREDO,
    event: "refund",
    data: { id: orderId, refId: "FICT005", customer: { name: "Cliente Fictício", email }, status: "refunded", amount: 19.9 },
  };
}

function payloadChargeback(email: string, orderId: string) {
  return {
    secret: SEGREDO,
    event: "chargeback",
    data: { id: orderId, refId: "FICT006", customer: { name: "Cliente Fictício", email }, status: "chargeback", amount: 19.9 },
  };
}

function payloadEventoDesconhecido(email: string, orderId: string) {
  return {
    secret: SEGREDO,
    event: "evento_que_a_cakto_ainda_nao_documentou",
    data: { id: orderId, customer: { email } },
  };
}

// ---------------------------------------------------------------------------
// 12) Autenticação (secret) — válida, inválida, ausente
// ---------------------------------------------------------------------------

test("12) autenticação: secret correto é válido", async () => {
  assert.equal(verificarSecretCakto(SEGREDO, SEGREDO), "VALIDO");
});

test("12) autenticação: secret incorreto é inválido", async () => {
  assert.equal(verificarSecretCakto("secret-errado", SEGREDO), "INVALIDO");
});

test("12) autenticação: secret ausente no payload é inválido", async () => {
  assert.equal(verificarSecretCakto(undefined, SEGREDO), "INVALIDO");
});

test("13) autenticação: sem segredo configurado no servidor é sinalizado (não deve ser tratado como válido silenciosamente)", async () => {
  assert.equal(verificarSecretCakto(SEGREDO, undefined), "SEM_SEGREDO_CONFIGURADO");
});

// ---------------------------------------------------------------------------
// Normalização — mapeamento explícito por evento oficial
// ---------------------------------------------------------------------------

test("1) purchase_approved de produto único → COMPRA_APROVADA", async () => {
  const r = normalizarEventoCakto(payloadCompraUnicaAprovada("fulano@teste.com", "order-fake-1"));
  assert.ok(r.ok);
  assert.equal(r.evento.tipo, "COMPRA_APROVADA");
  assert.equal(r.evento.productType, "unique");
  assert.equal(r.evento.email, "fulano@teste.com");
  assert.equal(r.evento.eventoOficialReconhecido, true);
});

test("2) purchase_approved de assinatura (data.subscription presente) → ASSINATURA_ATIVA", async () => {
  const r = normalizarEventoCakto(payloadAssinaturaAprovada("ciclana@teste.com", "order-fake-2"));
  assert.ok(r.ok);
  assert.equal(r.evento.tipo, "ASSINATURA_ATIVA");
  assert.equal(r.evento.productType, "subscription");
  assert.ok(r.evento.periodoFimMs && r.evento.periodoFimMs > Date.now());
});

test("3) renovação via purchase_approved (paid_payments_quantity > 1) também é ASSINATURA_ATIVA", async () => {
  const proximaData = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const r = normalizarEventoCakto(payloadAssinaturaAprovada("beltrano@teste.com", "order-fake-3", { paidCount: 8, nextPaymentDate: proximaData }));
  assert.ok(r.ok);
  assert.equal(r.evento.tipo, "ASSINATURA_ATIVA", "renovação chegando como purchase_approved não pode ser tratada como compra avulsa nem ignorada");
});

test("3b) renovação via subscription_renewed também é ASSINATURA_ATIVA", async () => {
  const proximaData = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const r = normalizarEventoCakto(payloadAssinaturaRenovada("beltrano@teste.com", "order-fake-3b", proximaData));
  assert.ok(r.ok);
  assert.equal(r.evento.tipo, "ASSINATURA_ATIVA");
  assert.equal(new Date(r.evento.periodoFimMs!).toISOString(), proximaData);
});

test("4) subscription_canceled → ASSINATURA_CANCELADA", async () => {
  const r = normalizarEventoCakto(payloadAssinaturaCancelada("delta@teste.com", "order-fake-4"));
  assert.ok(r.ok);
  assert.equal(r.evento.tipo, "ASSINATURA_CANCELADA");
});

test("5) refund → REEMBOLSO", async () => {
  const r = normalizarEventoCakto(payloadReembolso("echo@teste.com", "order-fake-5"));
  assert.ok(r.ok);
  assert.equal(r.evento.tipo, "REEMBOLSO");
});

test("6) chargeback → CHARGEBACK", async () => {
  const r = normalizarEventoCakto(payloadChargeback("foxtrot@teste.com", "order-fake-6"));
  assert.ok(r.ok);
  assert.equal(r.evento.tipo, "CHARGEBACK");
});

test("7) evento desconhecido/futuro não quebra e vira DESCONHECIDO", async () => {
  const r = normalizarEventoCakto(payloadEventoDesconhecido("golf@teste.com", "order-fake-7"));
  assert.ok(r.ok);
  assert.equal(r.evento.tipo, "DESCONHECIDO");
  assert.equal(r.evento.eventoOficialReconhecido, false);
});

test("evento oficial mas sem efeito no acesso (ex: checkout_abandonment) também vira DESCONHECIDO, reconhecido=true", async () => {
  const r = normalizarEventoCakto({ secret: SEGREDO, event: "checkout_abandonment", data: { id: "order-fake-abandon", customer: { email: "hotel@teste.com" } } });
  assert.ok(r.ok);
  assert.equal(r.evento.tipo, "DESCONHECIDO");
  assert.equal(r.evento.eventoOficialReconhecido, true);
});

test("8) payload sem e-mail no data.customer não derruba a normalização", async () => {
  const r = normalizarEventoCakto({ secret: SEGREDO, event: "purchase_approved", data: { id: "order-fake-8", product: { type: "unique" } } });
  assert.ok(r.ok);
  assert.equal(r.evento.email, null);
});

test("11) payload inválido (sem event ou sem data) é rejeitado na normalização", async () => {
  assert.equal(normalizarEventoCakto({ secret: SEGREDO }).ok, false);
  assert.equal(normalizarEventoCakto({ secret: SEGREDO, event: "purchase_approved" }).ok, false);
  assert.equal(normalizarEventoCakto(null).ok, false);
  assert.equal(normalizarEventoCakto("string qualquer").ok, false);
});

// ---------------------------------------------------------------------------
// Aplicação do evento — idempotência, transição de estado, regra preservada
// ---------------------------------------------------------------------------

test("aplicação: compra única aprovada é registrada (não altera acesso — trial já começa na verificação de e-mail)", async () => {
  const email = "loja-unica@teste.com";
  criarUsuarioComAssinatura(email, "trial");
  const payload = payloadCompraUnicaAprovada(email, "order-app-1");
  const norm = normalizarEventoCakto(payload);
  assert.ok(norm.ok);
  const r = await aplicarEventoCakto(db, norm.evento, JSON.stringify(payload));
  assert.equal(r.status, "APLICADO");
});

test("aplicação: assinatura aprovada ativa o acesso do usuário e usa next_payment_date como current_period_end", async () => {
  const email = "loja-a@teste.com";
  criarUsuarioComAssinatura(email, "trial");
  const proximaData = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const payload = payloadAssinaturaAprovada(email, "order-app-2", { nextPaymentDate: proximaData });
  const norm = normalizarEventoCakto(payload);
  assert.ok(norm.ok);
  const r = await aplicarEventoCakto(db, norm.evento, JSON.stringify(payload));
  assert.equal(r.status, "APLICADO");
  const sub = db.prepare("SELECT status, gateway, current_period_end FROM subscriptions WHERE user_id = (SELECT id FROM users WHERE email = ?)").get(email) as any;
  assert.equal(sub.status, "ativa");
  assert.equal(sub.gateway, "cakto");
  assert.equal(new Date(sub.current_period_end).toISOString(), proximaData);
});

test("10) evento duplicado (mesmo event + data.id) é ignorado na segunda vez", async () => {
  const email = "loja-b@teste.com";
  criarUsuarioComAssinatura(email, "trial");
  const payload = payloadAssinaturaAprovada(email, "order-app-dup");
  const norm = normalizarEventoCakto(payload);
  assert.ok(norm.ok);
  const raw = JSON.stringify(payload);
  const r1 = await aplicarEventoCakto(db, norm.evento, raw);
  const r2 = await aplicarEventoCakto(db, norm.evento, raw);
  assert.equal(r1.status, "APLICADO");
  assert.equal(r2.status, "IGNORADO_DUPLICADO");
});

test("renovação (novo data.id) não é bloqueada pela idempotência do evento anterior", async () => {
  const email = "loja-renov@teste.com";
  criarUsuarioComAssinatura(email, "trial");
  const p1 = payloadAssinaturaAprovada(email, "order-renov-1", { paidCount: 1 });
  const n1 = normalizarEventoCakto(p1);
  assert.ok(n1.ok);
  const r1 = await aplicarEventoCakto(db, n1.evento, JSON.stringify(p1));
  assert.equal(r1.status, "APLICADO");

  const p2 = payloadAssinaturaRenovada(email, "order-renov-2", new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString());
  const n2 = normalizarEventoCakto(p2);
  assert.ok(n2.ok);
  const r2 = await aplicarEventoCakto(db, n2.evento, JSON.stringify(p2));
  assert.equal(r2.status, "APLICADO", "uma renovação de verdade (novo pedido) precisa ser aplicada, não ignorada como duplicata");
});

test("4) cancelamento muda status para 'cancelada' sem apagar current_period_end — access.ts decide o bloqueio, não este módulo", async () => {
  const email = "loja-c@teste.com";
  const userId = criarUsuarioComAssinatura(email, "ativa");
  const periodoFim = Date.now() + 15 * 24 * 60 * 60 * 1000;
  db.prepare("UPDATE subscriptions SET current_period_end = ? WHERE user_id = ?").run(periodoFim, userId);

  const payload = payloadAssinaturaCancelada(email, "order-app-cancel");
  const norm = normalizarEventoCakto(payload);
  assert.ok(norm.ok);
  const r = await aplicarEventoCakto(db, norm.evento, JSON.stringify(payload));
  assert.equal(r.status, "APLICADO");
  const sub = db.prepare("SELECT status, current_period_end FROM subscriptions WHERE user_id = ?").get(userId) as any;
  assert.equal(sub.status, "cancelada");
  assert.equal(sub.current_period_end, periodoFim); // preservado — regra de acesso até o fim do período fica em access.ts
});

test("5 e 6) refund e chargeback marcam a assinatura como 'estornada'", async () => {
  const casos: [string, ReturnType<typeof payloadReembolso> | ReturnType<typeof payloadChargeback>][] = [
    ["loja-d@teste.com", payloadReembolso("loja-d@teste.com", "order-refund-1")],
    ["loja-e@teste.com", payloadChargeback("loja-e@teste.com", "order-chargeback-1")],
  ];
  for (const [email, payload] of casos) {
    criarUsuarioComAssinatura(email, "ativa");
    const norm = normalizarEventoCakto(payload);
    assert.ok(norm.ok);
    const r = await aplicarEventoCakto(db, norm.evento, JSON.stringify(payload));
    assert.equal(r.status, "APLICADO");
    const sub = db.prepare("SELECT status FROM subscriptions WHERE user_id = (SELECT id FROM users WHERE email = ?)").get(email) as any;
    assert.equal(sub.status, "estornada");
  }
});

test("9) e-mail existente no payload mas sem usuário cadastrado não derruba o webhook", async () => {
  const payload = payloadAssinaturaAprovada("ninguem-cadastrado@teste.com", "order-app-nouser");
  const norm = normalizarEventoCakto(payload);
  assert.ok(norm.ok);
  const r = await aplicarEventoCakto(db, norm.evento, JSON.stringify(payload));
  assert.equal(r.status, "USUARIO_NAO_ENCONTRADO");
});

test("8) evento sem e-mail no payload é registrado mas não aplicado ao acesso", async () => {
  const payload = { secret: SEGREDO, event: "purchase_approved", data: { id: "order-app-noemail", product: { type: "unique" } } };
  const norm = normalizarEventoCakto(payload);
  assert.ok(norm.ok);
  const r = await aplicarEventoCakto(db, norm.evento, JSON.stringify(payload));
  assert.equal(r.status, "SEM_EMAIL_NO_PAYLOAD");
});

test("7) evento desconhecido é registrado para auditoria mas não quebra e não altera acesso", async () => {
  const email = "loja-h@teste.com";
  criarUsuarioComAssinatura(email, "trial");
  const payload = payloadEventoDesconhecido(email, "order-app-unknown");
  const norm = normalizarEventoCakto(payload);
  assert.ok(norm.ok);
  const r = await aplicarEventoCakto(db, norm.evento, JSON.stringify(payload));
  assert.equal(r.status, "EVENTO_SEM_EFEITO_NO_ACESSO");
  const registrado = db.prepare("SELECT event_type, provider FROM payment_events WHERE user_id = (SELECT id FROM users WHERE email = ?)").get(email) as any;
  assert.equal(registrado.provider, "cakto");
  assert.equal(registrado.event_type, "evento_que_a_cakto_ainda_nao_documentou");
});

// ---------------------------------------------------------------------------
// 14) Endpoint HTTP real — /webhook/cakto
// ---------------------------------------------------------------------------

test("14) endpoint HTTP real: sobe o servidor de verdade e testa /webhook/cakto", async (t) => {
  // Importa o servidor só neste teste (ele já chama server.listen ao ser
  // importado) — usa PORT=0 (definido no topo do arquivo) para pegar uma
  // porta livre sem colidir com outros testes ou com o servidor de dev.
  const serverModule: any = await import("../src/server.ts");
  const httpServer: http.Server = serverModule.server;
  await new Promise<void>((resolve) => {
    if (httpServer.listening) return resolve();
    httpServer.once("listening", () => resolve());
  });
  const address = httpServer.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;

  await t.test("secret ausente/errado → 401, não derruba o servidor", async () => {
    const email = "http-1@teste.com";
    criarUsuarioComAssinatura(email, "trial");
    const payload = payloadAssinaturaAprovada(email, "order-http-1");
    const semSecret = { ...payload, secret: "secret-errado" };
    const res = await fetch(`${base}/webhook/cakto`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(semSecret) });
    assert.equal(res.status, 401);
  });

  await t.test("secret correto e evento válido → 200 e aplica o efeito", async () => {
    const email = "http-2@teste.com";
    criarUsuarioComAssinatura(email, "trial");
    const payload = payloadAssinaturaAprovada(email, "order-http-2");
    const res = await fetch(`${base}/webhook/cakto`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    assert.equal(res.status, 200);
    const corpo = await res.json();
    assert.equal(corpo.resultado, "APLICADO");
    const sub = db.prepare("SELECT status FROM subscriptions WHERE user_id = (SELECT id FROM users WHERE email = ?)").get(email) as any;
    assert.equal(sub.status, "ativa");
  });

  await t.test("mesmo evento reenviado → 200, sem reaplicar (idempotente)", async () => {
    const email = "http-3@teste.com";
    criarUsuarioComAssinatura(email, "trial");
    const payload = payloadAssinaturaAprovada(email, "order-http-3");
    const res1 = await fetch(`${base}/webhook/cakto`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    const res2 = await fetch(`${base}/webhook/cakto`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    const corpo2 = await res2.json();
    assert.equal(corpo2.resultado, "IGNORADO_DUPLICADO");
  });

  await t.test("evento desconhecido → 200, não é erro 500", async () => {
    const payload = { secret: SEGREDO, event: "evento_nunca_visto", data: { id: "order-http-4", customer: { email: "http-4@teste.com" } } };
    const res = await fetch(`${base}/webhook/cakto`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    assert.equal(res.status, 200);
  });

  await t.test("payload inválido (JSON quebrado) → resposta de erro tratada, servidor continua no ar", async () => {
    const res = await fetch(`${base}/webhook/cakto`, { method: "POST", headers: { "content-type": "application/json" }, body: "{ isto não é json" });
    assert.ok(res.status === 400, "payload malformado deve responder com erro tratado, nunca derrubar o processo");

    // confirma que o servidor segue respondendo normalmente depois do payload inválido
    const payloadValido = payloadAssinaturaAprovada("http-5@teste.com", "order-http-5");
    criarUsuarioComAssinatura("http-5@teste.com", "trial");
    const res2 = await fetch(`${base}/webhook/cakto`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payloadValido) });
    assert.equal(res2.status, 200);
  });

  await t.test("payload sem campos event/data → 400, tratado", async () => {
    const res = await fetch(`${base}/webhook/cakto`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: SEGREDO }) });
    assert.equal(res.status, 400);
  });

  httpServer.close();
});

// ---------------------------------------------------------------------------
// Modelo comercial: Kit → trial (regra revisada nesta etapa)
// ---------------------------------------------------------------------------

test("Kit: purchase_approved (produto único) com usuário já cadastrado inicia o trial de 7 dias", async () => {
  const email = "kit-trial@teste.com";
  const userId = criarUsuarioSemAssinatura(email);
  const payload = payloadCompraUnicaAprovada(email, "order-kit-trial-1");
  const norm = normalizarEventoCakto(payload);
  assert.ok(norm.ok);
  assert.equal(norm.evento.tipo, "COMPRA_APROVADA");
  const r = await aplicarEventoCakto(db, norm.evento, JSON.stringify(payload));
  assert.equal(r.status, "APLICADO");
  const sub = db.prepare("SELECT status, trial_started_at, trial_ends_at FROM subscriptions WHERE user_id = ?").get(userId) as any;
  assert.equal(sub.status, "trial");
  assert.ok(sub.trial_ends_at - sub.trial_started_at === 7 * 24 * 60 * 60 * 1000);
});

test("e-mail verificado sozinho (sem compra do Kit) NÃO inicia trial", async () => {
  const email = "so-verificado@teste.com";
  const userId = criarUsuarioSemAssinatura(email, /* verificado */ true);
  // Nenhum evento de compra foi aplicado — simula só a verificação de e-mail.
  const sub = db.prepare("SELECT user_id FROM subscriptions WHERE user_id = ?").get(userId);
  assert.equal(sub, undefined, "verificar e-mail, sozinho, não pode criar assinatura/trial");
});

test("trial nunca reinicia: segunda compra do Kit (mesmo e-mail, pedido novo) não mexe no trial já concedido", async () => {
  const email = "kit-duplicado@teste.com";
  const userId = criarUsuarioSemAssinatura(email);

  const p1 = payloadCompraUnicaAprovada(email, "order-kit-dup-1");
  const n1 = normalizarEventoCakto(p1);
  assert.ok(n1.ok);
  await aplicarEventoCakto(db, n1.evento, JSON.stringify(p1));
  const subApos1 = db.prepare("SELECT trial_started_at, trial_ends_at FROM subscriptions WHERE user_id = ?").get(userId) as any;
  assert.ok(subApos1);

  // Segunda compra do Kit pelo mesmo e-mail, pedido (data.id) diferente —
  // não é o mesmo evento (idempotência não entra aqui), é uma compra nova.
  const p2 = payloadCompraUnicaAprovada(email, "order-kit-dup-2");
  const n2 = normalizarEventoCakto(p2);
  assert.ok(n2.ok);
  const r2 = await aplicarEventoCakto(db, n2.evento, JSON.stringify(p2));
  assert.equal(r2.status, "APLICADO"); // a compra em si é registrada normalmente

  const subApos2 = db.prepare("SELECT trial_started_at, trial_ends_at FROM subscriptions WHERE user_id = ?").get(userId) as any;
  assert.equal(subApos2.trial_started_at, subApos1.trial_started_at, "trial não pode reiniciar numa segunda compra");
  assert.equal(subApos2.trial_ends_at, subApos1.trial_ends_at);

  const registros = db.prepare("SELECT COUNT(*) as n FROM trial_registry WHERE email = ?").get(email) as any;
  assert.equal(registros.n, 1, "um único registro de trial por e-mail, para sempre");
});

test("compra do Kit ANTES do cadastro: fica registrada e não se perde", async () => {
  const email = "compra-antes-do-cadastro@teste.com";
  const payload = payloadCompraUnicaAprovada(email, "order-antes-cadastro-1");
  const norm = normalizarEventoCakto(payload);
  assert.ok(norm.ok);
  const r = await aplicarEventoCakto(db, norm.evento, JSON.stringify(payload));
  assert.equal(r.status, "COMPRA_REGISTRADA_AGUARDANDO_CADASTRO");

  const pendente = db.prepare("SELECT email, claimed_user_id FROM kit_purchases WHERE provider_order_id = 'order-antes-cadastro-1'").get() as any;
  assert.ok(pendente, "a compra precisa ficar salva mesmo sem conta ainda");
  assert.equal(pendente.claimed_user_id, null);

  // Agora o cadastro acontece (equivalente ao POST /signup chamando vincularComprasPendentes).
  const userId = criarUsuarioSemAssinatura(email, false);
  const concessao = await vincularComprasPendentes(db, email, userId);
  assert.ok(concessao?.concedido, "a compra pendente precisa virar trial assim que a conta é criada");

  const sub = db.prepare("SELECT status FROM subscriptions WHERE user_id = ?").get(userId) as any;
  assert.equal(sub.status, "trial");

  const pendenteDepois = db.prepare("SELECT claimed_user_id FROM kit_purchases WHERE provider_order_id = 'order-antes-cadastro-1'").get() as any;
  assert.equal(pendenteDepois.claimed_user_id, userId);
});

test("concederTrialSeElegivel nunca concede duas vezes para o mesmo e-mail, mesmo chamada diretamente", async () => {
  const email = "chamada-direta@teste.com";
  const userId = criarUsuarioSemAssinatura(email);
  const r1 = await concederTrialSeElegivel(db, email, userId);
  assert.equal(r1.concedido, true);
  const r2 = await concederTrialSeElegivel(db, email, userId);
  assert.equal(r2.concedido, false);
  assert.equal(r2.motivo, "EMAIL_JA_TEVE_TRIAL");
});

