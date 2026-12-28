import http from "node:http";
import { URL } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { db, newId, nowMs } from "./db.ts";
import { hashPassword, verifyPassword, createSession, destroySession, getUserBySessionToken, randomToken, type SessionUser } from "./auth.ts";
import { decidirAcesso, type AccessReason } from "./access.ts";
import { layout, blockingScreen, badge, escapeHtml } from "./views.ts";
import { verificarSecretCakto, normalizarEventoCakto, aplicarEventoCakto, vincularComprasPendentes } from "./billing.ts";
import {
  analisarPreco,
  precoRecomendadoCompleto,
  precoEquilibrio,
  simularDesconto,
  descontoMaximo,
  simularAumentoCusto,
  custoAposAumentoPercentual,
  unidadesNecessarias,
  formatCentavos,
  formatBp,
  parseReaisToCentavos,
  parsePercentToBp,
  type Produto,
} from "./calc.ts";

const PORT = Number(process.env.PORT || 3000);
const CAKTO_WEBHOOK_SECRET = process.env.PRECOCERTO_CAKTO_WEBHOOK_SECRET; // comparado com o campo `secret` do corpo do webhook (mecanismo oficial, ver billing.ts)

// ---------------------------------------------------------------------------
// Utilidades de request/response
// ---------------------------------------------------------------------------

function parseCookies(req: http.IncomingMessage): Record<string, string> {
  const header = req.headers.cookie;
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function setCookie(res: http.ServerResponse, name: string, value: string, maxAgeSeconds: number) {
  const attrs = [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAgeSeconds}`];
  res.setHeader("Set-Cookie", attrs.join("; "));
}

function clearCookie(res: http.ServerResponse, name: string) {
  res.setHeader("Set-Cookie", `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

async function readRawBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, string>> {
  const raw = await readRawBody(req);
  const contentType = req.headers["content-type"] || "";
  if (contentType.includes("application/json")) {
    try {
      return JSON.parse(raw || "{}");
    } catch {
      return {};
    }
  }
  const params = new URLSearchParams(raw);
  const out: Record<string, string> = {};
  for (const [k, v] of params) out[k] = v;
  return out;
}

function html(res: http.ServerResponse, body: string, status = 200) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(body);
}

function redirect(res: http.ServerResponse, location: string) {
  res.writeHead(302, { Location: location });
  res.end();
}

function json(res: http.ServerResponse, obj: unknown, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

// ---------------------------------------------------------------------------
// Helpers de domínio
// ---------------------------------------------------------------------------

async function getStoreTaxasBp(userId: string): Promise<bigint> {
  const rows = await db.prepare("SELECT rate_bp FROM store_fees WHERE user_id = ?").all(userId) as { rate_bp: number }[];
  return rows.reduce((acc, r) => acc + BigInt(r.rate_bp), 0n);
}

async function getStore(userId: string): Promise<any> {
  return await db.prepare("SELECT * FROM stores WHERE user_id = ?").get(userId);
}

function produtoDeRow(row: any, taxasBp: bigint, taxaFixaCent: bigint): Produto {
  return {
    custoCompraCent: BigInt(row.custo_compra_cent),
    outrosCustosCent: BigInt(row.outros_custos_cent),
    taxaFixaCent,
    taxasBp,
  };
}

type Situacao = "prejuizo" | "abaixo_minima" | "abaixo_alvo" | "ok";

function situacaoDoProduto(
  margemAtualBp: bigint,
  lucroAtualCent: bigint,
  margemMinimaBp: bigint,
  margemAlvoBp: bigint | null
): Situacao {
  if (lucroAtualCent < 0n) return "prejuizo";
  if (margemAtualBp < margemMinimaBp) return "abaixo_minima";
  const alvo = margemAlvoBp ?? margemMinimaBp;
  if (margemAtualBp < alvo) return "abaixo_alvo";
  return "ok";
}

function badgeSituacao(s: Situacao): string {
  switch (s) {
    case "prejuizo":
      return badge("Prejuízo", "erro");
    case "abaixo_minima":
      return badge("Abaixo da margem mínima", "erro");
    case "abaixo_alvo":
      return badge("Abaixo da margem alvo", "alerta");
    default:
      return badge("Ok", "ok");
  }
}

// ---------------------------------------------------------------------------
// Autenticação — carrega usuário da sessão (rota "authenticated")
// ---------------------------------------------------------------------------

async function currentUser(req: http.IncomingMessage): Promise<SessionUser | null> {
  const cookies = parseCookies(req);
  return await getUserBySessionToken(cookies["session"]);
}

/** Rotas protegidas: exige sessão + acesso liberado pela regra de acesso (Etapa 2). */
async function requireAccess(req: http.IncomingMessage, res: http.ServerResponse): Promise<{ user: SessionUser; warning?: string } | null> {
  const user = await currentUser(req);
  if (!user) {
    redirect(res, "/login");
    return null;
  }
  // Administradores explicitamente autorizados no ambiente podem testar sem
  // compra/trial/verificação de e-mail. A conta ainda precisa estar ativa.
  // A exceção não cria assinatura nem altera registros de pagamento.
  if (isAdminEmail(user.email)) {
    const adminSub = await db.prepare("SELECT admin_block, status FROM subscriptions WHERE user_id = ?").get(user.id) as any;
    // Respeita bloqueio administrativo e estorno mesmo para a conta de teste.
    if (!adminSub || (!adminSub.admin_block && adminSub.status !== "estornada")) {
      await db.prepare("INSERT OR IGNORE INTO stores (user_id, nome) VALUES (?, '')").run(user.id);
      return { user };
    }
  }
  const decisao = await decidirAcesso(user.id);
  if (!decisao.allowed) {
    redirect(res, `/bloqueado?motivo=${decisao.reason}`);
    return null;
  }
  return { user, warning: decisao.warning };
}

// Painel administrativo mínimo: admin identificado por e-mail em variável
// de ambiente (PRECOCERTO_ADMIN_EMAILS, separados por vírgula). Sem tabela
// de "papel" nova — decisão simples e suficiente para o escopo pedido
// (visualizar usuários, bloquear/desbloquear, conceder acesso, ver eventos
// básicos da Cakto). Independe de decidirAcesso: admin não é sujeito a
// trial/assinatura.
function isAdminEmail(email: string): boolean {
  const lista = (process.env.PRECOCERTO_ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return lista.includes(email.toLowerCase());
}

async function requireAdmin(req: http.IncomingMessage, res: http.ServerResponse): Promise<{ user: SessionUser } | null> {
  const user = await currentUser(req);
  if (!user || !isAdminEmail(user.email)) {
    html(res, layout({ title: "Não encontrado" }, "<h1>Página não encontrada</h1>"), 404);
    return null;
  }
  return { user };
}

const REASON_TEXTO: Record<AccessReason, { titulo: string; mensagem: string; botao: string; href: string; semReativar?: boolean }> = {
  ACCOUNT_CLOSED: {
    titulo: "Conta indisponível",
    mensagem: "Não foi possível acessar sua conta. Fale com o suporte.",
    botao: "Falar com o suporte",
    href: "mailto:suporte@precocerto.app",
    semReativar: true,
  },
  EMAIL_NOT_VERIFIED: {
    titulo: "Confirme seu e-mail",
    mensagem: "Você ainda não confirmou seu e-mail. Verifique sua caixa de entrada ou reenvie o link.",
    botao: "Reenviar e-mail de verificação",
    href: "/assinatura",
  },
  ADMIN_BLOCKED: {
    titulo: "Conta suspensa",
    mensagem: "Sua conta foi suspensa. Fale com o suporte para entender o motivo.",
    botao: "Falar com o suporte",
    href: "mailto:suporte@precocerto.app",
    semReativar: true,
  },
  PAYMENT_REVERSED: {
    titulo: "Pagamento estornado ou contestado",
    mensagem: "Identificamos um estorno ou contestação no seu pagamento. Fale com o suporte para regularizar.",
    botao: "Falar com o suporte",
    href: "mailto:suporte@precocerto.app",
  },
  TRIAL_ENDED: {
    titulo: "Seu teste terminou",
    mensagem: "Seus 7 dias de teste chegaram ao fim. Assine para continuar usando o PREÇO CERTO.",
    botao: "Assinar",
    href: "/assinatura",
  },
  PAYMENT_OVERDUE: {
    titulo: "Pagamento pendente",
    mensagem: "Não identificamos o pagamento da sua assinatura. Regularize para continuar com acesso.",
    botao: "Regularizar pagamento",
    href: "/assinatura",
  },
  SUBSCRIPTION_CANCELED: {
    titulo: "Assinatura cancelada",
    mensagem: "Sua assinatura foi cancelada e o período de acesso já terminou.",
    botao: "Reativar",
    href: "/assinatura",
  },
  SUBSCRIPTION_EXPIRED: {
    titulo: "Assinatura expirada",
    mensagem: "Sua assinatura expirou. Reative para continuar usando o PREÇO CERTO.",
    botao: "Reativar",
    href: "/assinatura",
  },
};

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, params: Record<string, string>, url: URL) => void | Promise<void>;
const routes: { method: string; pattern: RegExp; keys: string[]; handler: Handler }[] = [];

function route(method: string, path: string, handler: Handler) {
  const keys: string[] = [];
  const pattern = new RegExp(
    "^" +
      path.replace(/:[a-zA-Z]+/g, (m) => {
        keys.push(m.slice(1));
        return "([^/]+)";
      }) +
      "$"
  );
  routes.push({ method, pattern, keys, handler });
}

export const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://localhost:${PORT}`);
    if (url.pathname === "/styles.css") {
      const css = fs.readFileSync(path.join(process.cwd(), "public", "styles.css"), "utf8");
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
      res.end(css);
      return;
    }
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const match = r.pattern.exec(url.pathname);
      if (!match) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(match[i + 1])));
      await r.handler(req, res, params, url);
      return;
    }
    html(res, layout({ title: "Não encontrado" }, "<h1>Página não encontrada</h1><a class='btn' href='/'>Voltar ao início</a>"), 404);
  } catch (err) {
    console.error(err);
    html(res, layout({ title: "Erro" }, "<h1>Algo deu errado</h1><p>Tente novamente em instantes.</p>"), 500);
  }
});

// ---------------------------------------------------------------------------
// PÚBLICO — cadastro, login, recuperação de senha
// ---------------------------------------------------------------------------

route("GET", "/signup", async (req, res) => {
  html(
    res,
    layout(
      { title: "Criar conta" },
      `<h1>Criar sua conta</h1>
      <p class="legenda">Se você já comprou o Kit PREÇO CERTO, seus 7 dias de teste começam agora. Ainda não comprou? <a class="link-sutil" href="/assinatura">veja como adquirir o Kit</a> antes de criar a conta.</p>
      <form method="post" action="/signup">
        <label>E-mail</label>
        <input type="email" name="email" required />
        <label>Senha</label>
        <input type="password" name="password" minlength="8" required />
        <button type="submit">Criar conta</button>
      </form>
      <p style="text-align:center;margin-top:14px">Já tem conta? <a class="link-sutil" href="/login">Entrar</a></p>`
    )
  );
});

route("POST", "/signup", async (req, res) => {
  const body = await readBody(req);
  const email = (body.email || "").trim().toLowerCase();
  const password = body.password || "";
  if (!email || !email.includes("@") || password.length < 8) {
    html(
      res,
      layout({ title: "Criar conta" }, `<h1>Criar sua conta</h1><div class="erro">E-mail inválido ou senha muito curta (mínimo 8 caracteres).</div><a class="btn" href="/signup">Voltar</a>`)
    );
    return;
  }
  const existing = await db.prepare("SELECT id FROM users WHERE email = ?").get(email);
  if (existing) {
    html(
      res,
      layout({ title: "Criar conta" }, `<h1>Criar sua conta</h1><div class="erro">Já existe uma conta com este e-mail. <a href="/login">Entrar</a> ou <a href="/esqueci-senha">recuperar a senha</a>.</div>`)
    );
    return;
  }
  const id = newId();
  const verifyToken = randomToken();
  const now = nowMs();
  await db.prepare(
    "INSERT INTO users (id, email, password_hash, email_verified, verify_token, verify_token_expires, account_status, created_at) VALUES (?,?,?,?,?,?,?,?)"
  ).run(id, email, hashPassword(password), 0, verifyToken, now + 48 * 60 * 60 * 1000, "ativa", now);

  // Regra do produto: o trial só começa a partir da compra aprovada do Kit
  // (webhook /webhook/cakto), NUNCA da verificação de e-mail. Se a compra
  // já chegou antes deste cadastro, ela está guardada em kit_purchases —
  // vincula agora e concede o trial (uma única vez por e-mail).
  const concessao = await vincularComprasPendentes(db, email, id, now);

  // LIMITAÇÃO CONHECIDA: nenhum serviço de e-mail foi contratado (fora do escopo
  // autorizado nesta etapa). Em dev, o link de verificação é registrado no
  // console do servidor, para o fluxo poder ser testado de ponta a ponta.
  console.log(`[e-mail simulado] Verificação para ${email}: http://localhost:${PORT}/verificar?token=${verifyToken}`);

  const avisoTrial = concessao?.concedido
    ? `<div class="ok">Encontramos sua compra do Kit — seus 7 dias de teste já começaram.</div>`
    : `<p class="muted">Não encontramos uma compra do Kit para este e-mail ainda. Assim que a compra for aprovada pela Cakto, seu teste começa automaticamente.</p>`;

  html(
    res,
    layout(
      { title: "Confirme seu e-mail" },
      `<h1>Quase lá</h1>
      <div class="ok">Enviamos um link de confirmação para <strong>${escapeHtml(email)}</strong>.</div>
      ${avisoTrial}
      <p class="muted">Ambiente de desenvolvimento: nenhum serviço de e-mail está configurado ainda. O link de verificação foi impresso no console do servidor.</p>`
    )
  );
});

route("GET", "/verificar", async (req, res, params, url) => {
  const token = url.searchParams.get("token") || "";
  const user = await db.prepare("SELECT * FROM users WHERE verify_token = ?").get(token) as any;
  if (!user || !user.verify_token_expires || user.verify_token_expires < nowMs()) {
    html(
      res,
      layout(
        { title: "Link expirado" },
        `<h1>Link expirado ou inválido</h1><p>Solicite um novo link para confirmar seu e-mail.</p><a class="btn" href="/login">Ir para o login</a>`
      )
    );
    return;
  }
  const now = nowMs();
  await db.prepare("UPDATE users SET email_verified = 1, verify_token = NULL, verify_token_expires = NULL WHERE id = ?").run(user.id);
  await db.prepare("INSERT OR IGNORE INTO stores (user_id, nome) VALUES (?, '')").run(user.id);

  // A verificação de e-mail NÃO inicia trial (regra do produto). O trial só
  // começa com a compra aprovada do Kit — mas se ela chegou depois deste
  // cadastro e antes desta verificação, tentamos vincular aqui também, para
  // não depender só do momento exato do /signup.
  const sub = await db.prepare("SELECT user_id FROM subscriptions WHERE user_id = ?").get(user.id);
  if (!sub) await vincularComprasPendentes(db, user.email, user.id, now);

  const temAcesso = await db.prepare("SELECT user_id FROM subscriptions WHERE user_id = ?").get(user.id);

  html(
    res,
    layout(
      { title: "E-mail confirmado" },
      `<h1>E-mail confirmado!</h1>
      ${
        temAcesso
          ? `<div class="ok">Seu teste de 7 dias já está em andamento. Faça login para configurar sua loja.</div>`
          : `<div class="aviso">E-mail confirmado. Assim que identificarmos sua compra do Kit, seu teste de 7 dias começa automaticamente.</div>`
      }
      <a class="btn" href="/login">Entrar</a>`
    )
  );
});

route("GET", "/login", async (req, res, params, url) => {
  const erro = url.searchParams.get("erro");
  html(
    res,
    layout(
      { title: "Entrar" },
      `<h1>Entrar</h1>
      ${erro ? `<div class="erro">${escapeHtml(erro)}</div>` : ""}
      <form method="post" action="/login">
        <label>E-mail</label>
        <input type="email" name="email" required />
        <label>Senha</label>
        <input type="password" name="password" required />
        <button type="submit">Entrar</button>
      </form>
      <p style="text-align:center;margin-top:14px">
        <a class="link-sutil" href="/esqueci-senha">Esqueci minha senha</a> ·
        <a class="link-sutil" href="/signup">Criar conta</a>
      </p>`
    )
  );
});

route("POST", "/login", async (req, res) => {
  const body = await readBody(req);
  const email = (body.email || "").trim().toLowerCase();
  const password = body.password || "";
  const user = await db.prepare("SELECT * FROM users WHERE email = ?").get(email) as any;
  if (!user || !verifyPassword(password, user.password_hash)) {
    redirect(res, "/login?erro=" + encodeURIComponent("E-mail ou senha incorretos."));
    return;
  }
  const token = await createSession(user.id);
  setCookie(res, "session", token, 30 * 24 * 60 * 60);
  redirect(res, "/");
});

route("POST", "/logout", async (req, res) => {
  const cookies = parseCookies(req);
  if (cookies["session"]) await destroySession(cookies["session"]);
  clearCookie(res, "session");
  redirect(res, "/login");
});

route("GET", "/esqueci-senha", async (req, res) => {
  html(
    res,
    layout(
      { title: "Recuperar senha" },
      `<h1>Recuperar senha</h1>
      <form method="post" action="/esqueci-senha">
        <label>E-mail</label>
        <input type="email" name="email" required />
        <button type="submit">Enviar link</button>
      </form>`
    )
  );
});

route("POST", "/esqueci-senha", async (req, res) => {
  const body = await readBody(req);
  const email = (body.email || "").trim().toLowerCase();
  const user = await db.prepare("SELECT * FROM users WHERE email = ?").get(email) as any;
  // Mesma resposta exista ou não a conta, para não revelar e-mails cadastrados.
  if (user) {
    const token = randomToken();
    await db.prepare("UPDATE users SET reset_token = ?, reset_token_expires = ? WHERE id = ?").run(token, nowMs() + 2 * 60 * 60 * 1000, user.id);
    console.log(`[e-mail simulado] Redefinição de senha para ${email}: http://localhost:${PORT}/redefinir-senha?token=${token}`);
  }
  html(
    res,
    layout(
      { title: "Verifique seu e-mail" },
      `<h1>Verifique seu e-mail</h1><div class="ok">Se este e-mail estiver cadastrado, enviamos um link de redefinição de senha.</div>`
    )
  );
});

route("GET", "/redefinir-senha", async (req, res, params, url) => {
  const token = url.searchParams.get("token") || "";
  html(
    res,
    layout(
      { title: "Nova senha" },
      `<h1>Defina uma nova senha</h1>
      <form method="post" action="/redefinir-senha">
        <input type="hidden" name="token" value="${escapeHtml(token)}" />
        <label>Nova senha</label>
        <input type="password" name="password" minlength="8" required />
        <button type="submit">Salvar nova senha</button>
      </form>`
    )
  );
});

route("POST", "/redefinir-senha", async (req, res) => {
  const body = await readBody(req);
  const user = await db.prepare("SELECT * FROM users WHERE reset_token = ?").get(body.token || "") as any;
  if (!user || !user.reset_token_expires || user.reset_token_expires < nowMs() || (body.password || "").length < 8) {
    html(res, layout({ title: "Link inválido" }, `<h1>Link inválido ou expirado</h1><a class="btn" href="/esqueci-senha">Solicitar novo link</a>`));
    return;
  }
  await db.prepare("UPDATE users SET password_hash = ?, reset_token = NULL, reset_token_expires = NULL WHERE id = ?").run(hashPassword(body.password), user.id);
  html(res, layout({ title: "Senha alterada" }, `<h1>Senha alterada</h1><div class="ok">Sua senha foi atualizada.</div><a class="btn" href="/login">Entrar</a>`));
});

// ---------------------------------------------------------------------------
// AUTENTICADO (sem exigir acesso liberado) — status da conta / assinatura
// ---------------------------------------------------------------------------

route("GET", "/bloqueado", async (req, res, params, url) => {
  const user = await currentUser(req);
  if (!user) return redirect(res, "/login");
  const motivo = (url.searchParams.get("motivo") || "TRIAL_ENDED") as AccessReason;
  const info = REASON_TEXTO[motivo] || REASON_TEXTO.TRIAL_ENDED;
  html(res, blockingScreen(info.titulo, info.mensagem, info.botao, info.href, !info.semReativar));
});

route("POST", "/reenviar-verificacao", async (req, res) => {
  const user = currentUser(req);
  if (!user) return redirect(res, "/login");
  const full = await db.prepare("SELECT * FROM users WHERE id = ?").get(user.id) as any;
  if (full.email_verified) return redirect(res, "/");
  const token = randomToken();
  await db.prepare("UPDATE users SET verify_token = ?, verify_token_expires = ? WHERE id = ?").run(token, nowMs() + 48 * 60 * 60 * 1000, user.id);
  console.log(`[e-mail simulado] Verificação para ${full.email}: http://localhost:${PORT}/verificar?token=${token}`);
  html(res, layout({ title: "E-mail reenviado" }, `<h1>E-mail reenviado</h1><div class="ok">Confira sua caixa de entrada.</div>`));
});

route("GET", "/assinatura", async (req, res) => {
  const user = currentUser(req);
  if (!user) return redirect(res, "/login");
  const sub = await db.prepare("SELECT * FROM subscriptions WHERE user_id = ?").get(user.id) as any;
  const decisao = await decidirAcesso(user.id);

  let statusLinha = "Sem assinatura";
  let acaoBtn = `<a class="btn" href="#">Configurar Cakto para assinar</a>`;
  const CAKTO_CHECKOUT_URL = process.env.PRECOCERTO_CAKTO_CHECKOUT_URL;

  if (sub) {
    if (sub.status === "trial") {
      const restante = Math.max(0, Math.ceil((sub.trial_ends_at - nowMs()) / (24 * 60 * 60 * 1000)));
      statusLinha = `Em teste — termina em ${new Date(sub.trial_ends_at).toLocaleString("pt-BR")} (${restante} dia(s) restante(s))`;
    } else if (sub.status === "ativa") {
      statusLinha = decisao.warning === "EM_CARENCIA" ? "Pagamento em atraso" : "Ativa";
    } else if (sub.status === "cancelada") {
      statusLinha = "Cancelada" + (sub.current_period_end ? ` — acesso até ${new Date(sub.current_period_end).toLocaleDateString("pt-BR")}` : "");
    } else if (sub.status === "estornada") {
      statusLinha = "Pagamento estornado/contestado";
    }
    acaoBtn = CAKTO_CHECKOUT_URL
      ? `<a class="btn" href="${escapeHtml(CAKTO_CHECKOUT_URL)}">Assinar por R$ 19,90/mês</a>`
      : `<div class="aviso">Checkout da Cakto ainda não configurado (variável PRECOCERTO_CAKTO_CHECKOUT_URL). O acesso continua controlado normalmente pelo webhook assim que a integração existir. Não construímos checkout próprio — o pagamento acontece na Cakto.</div>`;
  }

  html(
    res,
    layout(
      { title: "Minha assinatura" },
      `<h1>Minha assinatura</h1>
      <div class="card"><div class="linha"><span>Plano</span><span>PREÇO CERTO — R$ 19,90/mês</span></div>
      <div class="linha"><span>Situação</span><span>${escapeHtml(statusLinha)}</span></div></div>
      ${acaoBtn}
      <form method="post" action="/logout"><button type="submit" class="btn btn-secundario">Sair</button></form>`
    )
  );
});

// ---------------------------------------------------------------------------
// PROTEGIDO — onboarding
// ---------------------------------------------------------------------------

route("GET", "/onboarding", async (req, res) => {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;
  html(
    res,
    layout(
      { title: "Configurar loja" },
      `<h1>Configure sua loja</h1>
      <p class="legenda">Leva menos de 2 minutos. Você pode editar tudo depois em Ajustes.</p>
      <form method="post" action="/onboarding">
        <label>Nome da loja</label>
        <input type="text" name="nome" required />

        <h2>Taxas sobre a venda</h2>
        <label>Taxa 1 — nome (ex: Cartão)</label>
        <input type="text" name="taxa1_nome" placeholder="Cartão" />
        <label>Taxa 1 (%)</label>
        <input type="text" name="taxa1_pct" placeholder="4,00" />
        <label>Taxa 2 — nome (ex: Imposto)</label>
        <input type="text" name="taxa2_nome" placeholder="Imposto" />
        <label>Taxa 2 (%)</label>
        <input type="text" name="taxa2_pct" placeholder="6,00" />
        <label>Taxa fixa por venda (R$) — opcional</label>
        <input type="text" name="taxa_fixa" placeholder="0,00" />

        <h2>Margens</h2>
        <label>Margem desejada (%)</label>
        <input type="text" name="margem_desejada" placeholder="50,00" required />
        <label>Margem mínima para desconto (%)</label>
        <input type="text" name="margem_minima" placeholder="30,00" />

        <button type="submit">Concluir e cadastrar meu primeiro produto</button>
      </form>`
    )
  );
});

route("POST", "/onboarding", async (req, res) => {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;
  const body = await readBody(req);
  const nome = (body.nome || "").trim();
  const margemDesejadaBp = parsePercentToBp(body.margem_desejada || "");
  const margemMinimaBp = body.margem_minima ? parsePercentToBp(body.margem_minima) : 0n;
  const taxaFixaCent = body.taxa_fixa ? parseReaisToCentavos(body.taxa_fixa) : 0n;

  if (!nome || margemDesejadaBp === null || margemMinimaBp === null || taxaFixaCent === null) {
    html(res, layout({ title: "Configurar loja" }, `<h1>Configurar loja</h1><div class="erro">Confira os valores informados.</div><a class="btn" href="/onboarding">Voltar</a>`));
    return;
  }

  await db.prepare(
    "UPDATE stores SET nome=?, taxa_fixa_cent=?, margem_alvo_bp=?, margem_minima_bp=?, onboarding_completo=1 WHERE user_id=?"
  ).run(nome, taxaFixaCent.toString(), margemDesejadaBp.toString(), margemMinimaBp.toString(), ctx.user.id);

  await db.prepare("DELETE FROM store_fees WHERE user_id = ?").run(ctx.user.id);
  const taxas: [string, string][] = [
    [body.taxa1_nome || "", body.taxa1_pct || ""],
    [body.taxa2_nome || "", body.taxa2_pct || ""],
  ];
  for (const [nomeTaxa, pct] of taxas) {
    if (!nomeTaxa.trim() || !pct.trim()) continue;
    const bp = parsePercentToBp(pct);
    if (bp === null) continue;
    await db.prepare("INSERT INTO store_fees (id, user_id, nome, rate_bp) VALUES (?,?,?,?)").run(newId(), ctx.user.id, nomeTaxa.trim(), bp.toString());
  }

  redirect(res, "/produtos/novo");
});

// ---------------------------------------------------------------------------
// PROTEGIDO — dashboard (Início)
// ---------------------------------------------------------------------------

route("GET", "/", async (req, res) => {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;
  const store = await getStore(ctx.user.id);
  if (!store || !store.onboarding_completo) return redirect(res, "/onboarding");

  const taxasBp = await getStoreTaxasBp(ctx.user.id);
  const taxaFixaCent = BigInt(store.taxa_fixa_cent);
  const margemMinimaBp = BigInt(store.margem_minima_bp);
  const produtos = await db.prepare("SELECT * FROM products WHERE user_id = ?").all(ctx.user.id) as any[];

  let contagem = { prejuizo: 0, abaixo_minima: 0, abaixo_alvo: 0, ok: 0 } as Record<Situacao, number>;
  const comSituacao = produtos.map((row) => {
    const p = produtoDeRow(row, taxasBp, taxaFixaCent);
    const analise = analisarPreco(BigInt(row.preco_atual_cent), p);
    const margem = analise.ok ? analise.value.margemBp : -999999n;
    const lucroC = analise.ok ? analise.value.lucroCent : -1n;
    const s = situacaoDoProduto(margem, lucroC, margemMinimaBp, row.margem_alvo_bp !== null ? BigInt(row.margem_alvo_bp) : null);
    contagem[s]++;
    return { row, s, margem };
  });
  const piores = comSituacao
    .filter((x) => x.s !== "ok")
    .sort((a, b) => Number(a.margem - b.margem))
    .slice(0, 5);

  const avisoAcesso =
    ctx.warning === "EM_CARENCIA"
      ? `<div class="aviso">Pagamento em atraso. Seu acesso continua por alguns dias. <a href="/assinatura">Regularizar</a></div>`
      : ctx.warning === "CANCELADA_COM_ACESSO"
      ? `<div class="aviso">Assinatura cancelada. Você ainda tem acesso até o fim do período pago. <a href="/assinatura">Reativar</a></div>`
      : "";

  const sub = await db.prepare("SELECT * FROM subscriptions WHERE user_id = ?").get(ctx.user.id) as any;
  const trialFaixa =
    sub && sub.status === "trial"
      ? `<div class="card"><strong>Período de teste</strong><p class="muted">Termina em ${new Date(sub.trial_ends_at).toLocaleString("pt-BR")}</p><a class="link-sutil" href="/assinatura">Ver assinatura</a></div>`
      : "";

  html(
    res,
    layout(
      { title: "Início", activeTab: "inicio", showTabbar: true, topbarTitle: "PREÇO CERTO" },
      `${avisoAcesso}
      ${trialFaixa}
      <h2>Precisam de atenção</h2>
      <div class="card">
        <div class="linha"><span>Prejuízo</span><span>${contagem.prejuizo}</span></div>
        <div class="linha"><span>Abaixo da margem mínima</span><span>${contagem.abaixo_minima}</span></div>
        <div class="linha"><span>Abaixo da margem alvo</span><span>${contagem.abaixo_alvo}</span></div>
        <div class="linha"><span>Ok</span><span>${contagem.ok}</span></div>
      </div>
      ${
        piores.length
          ? piores
              .map(
                (x) => `<a class="produto-item" href="/produtos/${x.row.id}"><div class="card"><strong>${escapeHtml(x.row.nome)}</strong> ${badgeSituacao(x.s)}</div></a>`
              )
              .join("")
          : `<p class="muted">Nenhum produto precisa de atenção agora.</p>`
      }
      <h2>Resumo da loja</h2>
      <div class="card">
        <div class="linha"><span>Produtos cadastrados</span><span>${produtos.length}</span></div>
        <div class="linha"><span>Soma das taxas</span><span>${formatBp(taxasBp)}</span></div>
        <div class="linha"><span>Margem alvo padrão</span><span>${formatBp(BigInt(store.margem_alvo_bp))}</span></div>
        <div class="linha"><span>Margem mínima</span><span>${formatBp(margemMinimaBp)}</span></div>
      </div>
      <a class="btn" href="/produtos/novo">+ Novo produto</a>`
    )
  );
});

// ---------------------------------------------------------------------------
// PROTEGIDO — produtos
// ---------------------------------------------------------------------------

route("GET", "/produtos", async (req, res, params, url) => {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;
  const store = await getStore(ctx.user.id);
  if (!store || !store.onboarding_completo) return redirect(res, "/onboarding");

  const busca = (url.searchParams.get("q") || "").trim().toLowerCase();
  const taxasBp = await getStoreTaxasBp(ctx.user.id);
  const taxaFixaCent = BigInt(store.taxa_fixa_cent);
  const margemMinimaBp = BigInt(store.margem_minima_bp);
  let produtos = await db.prepare("SELECT * FROM products WHERE user_id = ? ORDER BY nome").all(ctx.user.id) as any[];
  if (busca) produtos = produtos.filter((p) => p.nome.toLowerCase().includes(busca));

  const itens = produtos
    .map((row) => {
      const p = produtoDeRow(row, taxasBp, taxaFixaCent);
      const analise = analisarPreco(BigInt(row.preco_atual_cent), p);
      if (!analise.ok) return `<a class="produto-item" href="/produtos/${row.id}"><div class="card"><strong>${escapeHtml(row.nome)}</strong><p class="muted">Dados incompletos</p></div></a>`;
      const s = situacaoDoProduto(analise.value.margemBp, analise.value.lucroCent, margemMinimaBp, row.margem_alvo_bp !== null ? BigInt(row.margem_alvo_bp) : null);
      return `<a class="produto-item" href="/produtos/${row.id}"><div class="card">
        <strong>${escapeHtml(row.nome)}</strong> ${badgeSituacao(s)}
        <div class="linha"><span>Preço</span><span>${formatCentavos(BigInt(row.preco_atual_cent))}</span></div>
        <div class="linha"><span>Lucro</span><span>${formatCentavos(analise.value.lucroCent)}</span></div>
        <div class="linha"><span>Margem</span><span>${formatBp(analise.value.margemBp)}</span></div>
      </div></a>`;
    })
    .join("");

  html(
    res,
    layout(
      { title: "Produtos", activeTab: "produtos", showTabbar: true, topbarTitle: "Produtos" },
      `<form method="get" action="/produtos" style="margin-bottom:14px">
        <input type="text" name="q" placeholder="Buscar produto" value="${escapeHtml(busca)}" />
      </form>
      ${produtos.length ? itens : `<p class="muted">Nenhum produto ainda.</p>`}
      <a class="btn" href="/produtos/novo">+ Novo produto</a>`
    )
  );
});

function formProduto(titulo: string, action: string, row: any | null, erro?: string): string {
  return layout(
    { title: titulo, activeTab: "produtos", showTabbar: true, topbarTitle: titulo },
    `<h1>${escapeHtml(titulo)}</h1>
    ${erro ? `<div class="erro">${escapeHtml(erro)}</div>` : ""}
    <form method="post" action="${action}">
      <label>Nome</label>
      <input type="text" name="nome" required value="${row ? escapeHtml(row.nome) : ""}" />
      <label>Custo de compra (R$)</label>
      <input type="text" name="custo_compra" required value="${row ? (Number(row.custo_compra_cent) / 100).toFixed(2).replace(".", ",") : ""}" />
      <label>Preço atual (R$)</label>
      <input type="text" name="preco_atual" required value="${row ? (Number(row.preco_atual_cent) / 100).toFixed(2).replace(".", ",") : ""}" />
      <details ${row ? "open" : ""}>
        <summary>Mais opções</summary>
        <label>Outros custos por unidade (R$)</label>
        <input type="text" name="outros_custos" value="${row ? (Number(row.outros_custos_cent) / 100).toFixed(2).replace(".", ",") : ""}" />
        <label>Margem alvo específica (%) — opcional</label>
        <input type="text" name="margem_alvo" value="${row && row.margem_alvo_bp !== null ? (Number(row.margem_alvo_bp) / 100).toFixed(2).replace(".", ",") : ""}" />
      </details>
      <button type="submit">${row ? "Salvar" : "Salvar e ver resultado"}</button>
    </form>
    ${
      row
        ? `<form method="post" action="/produtos/${row.id}/excluir" onsubmit="return confirm('Isso apaga o produto. Não dá para desfazer.');">
             <button type="submit" class="btn btn-perigo">Excluir produto</button>
           </form>`
        : ""
    }`
  );
}

route("GET", "/produtos/novo", async (req, res) => {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;
  const store = await getStore(ctx.user.id);
  if (!store || !store.onboarding_completo) return redirect(res, "/onboarding");
  html(res, formProduto("Novo produto", "/produtos/novo", null));
});

route("POST", "/produtos/novo", async (req, res) => {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;
  const body = await readBody(req);
  const custoCompra = parseReaisToCentavos(body.custo_compra || "");
  const outrosCustos = body.outros_custos ? parseReaisToCentavos(body.outros_custos) : 0n;
  const precoAtual = parseReaisToCentavos(body.preco_atual || "");
  const margemAlvo = body.margem_alvo ? parsePercentToBp(body.margem_alvo) : null;
  const nome = (body.nome || "").trim();

  if (!nome || custoCompra === null || custoCompra <= 0n || outrosCustos === null || precoAtual === null || precoAtual <= 0n) {
    html(res, formProduto("Novo produto", "/produtos/novo", null, "Confira os valores: custo e preço precisam ser maiores que zero."), 400);
    return;
  }

  const id = newId();
  const now = nowMs();
  await db.prepare(
    "INSERT INTO products (id, user_id, nome, custo_compra_cent, outros_custos_cent, preco_atual_cent, margem_alvo_bp, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)"
  ).run(id, ctx.user.id, nome, custoCompra.toString(), outrosCustos.toString(), precoAtual.toString(), margemAlvo !== null ? margemAlvo.toString() : null, now, now);

  redirect(res, `/produtos/${id}`);
});

route("GET", "/produtos/:id", async (req, res, params, url) => {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;
  const row = await db.prepare("SELECT * FROM products WHERE id = ? AND user_id = ?").get(params.id, ctx.user.id) as any;
  if (!row) return html(res, layout({ title: "Produto não encontrado" }, "<h1>Produto não encontrado</h1>"), 404);

  const store = await getStore(ctx.user.id);
  const taxasBp = await getStoreTaxasBp(ctx.user.id);
  const taxaFixaCent = BigInt(store.taxa_fixa_cent);
  const margemMinimaBp = BigInt(store.margem_minima_bp);
  const margemAlvoBp = row.margem_alvo_bp !== null ? BigInt(row.margem_alvo_bp) : BigInt(store.margem_alvo_bp);
  const p = produtoDeRow(row, taxasBp, taxaFixaCent);
  const precoAtualCent = BigInt(row.preco_atual_cent);

  const analise = analisarPreco(precoAtualCent, p);
  const recomendado = precoRecomendadoCompleto(p, margemAlvoBp);
  const equilibrio = precoEquilibrio(p);

  let resultadoHtml: string;
  if (!analise.ok) {
    resultadoHtml = `<div class="erro">Não foi possível calcular: confira o custo e o preço cadastrados.</div>`;
  } else {
    const s = situacaoDoProduto(analise.value.margemBp, analise.value.lucroCent, margemMinimaBp, margemAlvoBp);
    resultadoHtml = `
      <div class="card">
        <div class="linha"><span>Você lucra</span><span>${formatCentavos(analise.value.lucroCent)}</span></div>
        <div class="linha"><span>Margem</span><span>${formatBp(analise.value.margemBp)} ${badgeSituacao(s)}</span></div>
      </div>
      <h2>Para onde vai o preço (${formatCentavos(precoAtualCent)})</h2>
      <div class="card">
        <div class="linha"><span>Custo do produto</span><span>${formatCentavos(BigInt(row.custo_compra_cent) + BigInt(row.outros_custos_cent))}</span></div>
        <div class="linha"><span>Taxas</span><span>${formatCentavos(analise.value.taxasEmReaisCent)}</span></div>
        <div class="linha"><span>Taxa fixa</span><span>${formatCentavos(taxaFixaCent)}</span></div>
        <div class="linha"><span>Sobra (seu lucro)</span><span>${formatCentavos(analise.value.lucroCent)}</span></div>
      </div>
      <h2>Preço recomendado (margem alvo ${formatBp(margemAlvoBp)})</h2>
      ${
        recomendado.ok
          ? `<div class="card">
              <div class="linha"><span>Preço</span><span>${formatCentavos(recomendado.value.precoCent)}</span></div>
              <div class="linha"><span>Lucro nesse preço</span><span>${formatCentavos(recomendado.value.lucroCent)}</span></div>
              <div class="linha"><span>Margem nesse preço</span><span>${formatBp(recomendado.value.margemBp)}</span></div>
             </div>
             <form method="post" action="/produtos/${row.id}/aplicar-preco">
               <input type="hidden" name="preco_cent" value="${recomendado.value.precoCent.toString()}" />
               <button type="submit" class="btn btn-secundario">Aplicar este preço</button>
             </form>`
          : `<div class="aviso">Taxas + margem alvo somam 100% ou mais. Ajuste a margem em Ajustes ou no produto.</div>`
      }
      <details><summary>Ver detalhes</summary>
        <div class="card">
          <div class="linha"><span>Markup</span><span>${formatBp(analise.value.markupBp)}</span></div>
          <div class="linha"><span>Preço de equilíbrio</span><span>${equilibrio.ok ? formatCentavos(equilibrio.value) : "—"}</span></div>
        </div>
        <p class="muted">Markup é sobre o custo. Margem é sobre o preço. São números diferentes.</p>
      </details>`;
  }

  const descontoSel = url.searchParams.get("desconto");
  const aumentoSel = url.searchParams.get("aumento");

  let descontoHtml = "";
  if (descontoSel) {
    const dBp = parsePercentToBp(descontoSel);
    if (dBp !== null) {
      const sim = simularDesconto(precoAtualCent, dBp, p);
      const max = descontoMaximo(precoAtualCent, margemMinimaBp, p);
      descontoHtml = sim.ok
        ? `<div class="card">
            <div class="linha"><span>Novo preço</span><span>${formatCentavos(sim.value.novoPrecoCent)}</span></div>
            <div class="linha"><span>Lucro</span><span>${formatCentavos(sim.value.lucroCent)}</span></div>
            <div class="linha"><span>Margem</span><span>${formatBp(sim.value.margemBp)}</span></div>
            ${max.ok ? `<div class="linha"><span>Desconto máximo (margem mínima)</span><span>${formatBp(max.value.descontoMaximoBp)} (${formatCentavos(max.value.descontoMaximoCent)})</span></div>` : ""}
          </div>`
        : `<div class="erro">Desconto inválido.</div>`;
    }
  }

  let aumentoHtml = "";
  if (aumentoSel) {
    const aumentoBp = parsePercentToBp(aumentoSel);
    if (aumentoBp !== null) {
      const custoAtualTotal = BigInt(row.custo_compra_cent) + BigInt(row.outros_custos_cent);
      const novoCusto = custoAposAumentoPercentual(custoAtualTotal, aumentoBp);
      const sim = simularAumentoCusto(precoAtualCent, novoCusto, p);
      aumentoHtml = `<div class="card">
        <div class="linha"><span>Novo custo</span><span>${formatCentavos(sim.novoCustoCent)}</span></div>
      </div>
      <h2>Manter o preço</h2>
      <div class="card"><div class="linha"><span>Lucro</span><span>${formatCentavos(sim.manterPreco.lucroCent)}</span></div><div class="linha"><span>Margem</span><span>${formatBp(sim.manterPreco.margemBp)}</span></div></div>
      <h2>Manter o lucro em R$</h2>
      ${sim.manterLucro.ok ? `<div class="card"><div class="linha"><span>Preço necessário</span><span>${formatCentavos(sim.manterLucro.value.precoCent)}</span></div><div class="linha"><span>Margem resultante</span><span>${formatBp(sim.manterLucro.value.margemBp)}</span></div></div>` : `<div class="aviso">Não é possível calcular.</div>`}
      <h2>Manter a margem atual</h2>
      ${sim.manterMargem.ok ? `<div class="card"><div class="linha"><span>Preço necessário</span><span>${formatCentavos(sim.manterMargem.value.precoCent)}</span></div><div class="linha"><span>Margem resultante</span><span>${formatBp(sim.manterMargem.value.margemBp)}</span></div></div>` : `<div class="aviso">Ajuste a margem — taxas + margem atual somam 100% ou mais.</div>`}`;
    }
  }

  html(
    res,
    layout(
      { title: row.nome, activeTab: "produtos", showTabbar: true, topbarTitle: row.nome },
      `<a class="link-sutil" href="/produtos/${row.id}/editar">Editar</a>
      ${resultadoHtml}
      <h2>Simular desconto</h2>
      <form method="get" action="/produtos/${row.id}">
        <label>Desconto (%)</label>
        <div class="rodape-form">
          <input type="text" name="desconto" placeholder="10" value="${descontoSel ? escapeHtml(descontoSel) : ""}" />
          <button type="submit" class="btn" style="width:auto">Simular</button>
        </div>
      </form>
      ${descontoHtml}
      <h2>Simular aumento de custo</h2>
      <form method="get" action="/produtos/${row.id}">
        <label>Aumento no custo (%)</label>
        <div class="rodape-form">
          <input type="text" name="aumento" placeholder="12" value="${aumentoSel ? escapeHtml(aumentoSel) : ""}" />
          <button type="submit" class="btn" style="width:auto">Simular</button>
        </div>
      </form>
      ${aumentoHtml}`
    )
  );
});

route("GET", "/produtos/:id/editar", async (req, res, params) => {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;
  const row = await db.prepare("SELECT * FROM products WHERE id = ? AND user_id = ?").get(params.id, ctx.user.id) as any;
  if (!row) return html(res, layout({ title: "Produto não encontrado" }, "<h1>Produto não encontrado</h1>"), 404);
  html(res, formProduto("Editar produto", `/produtos/${row.id}`, row));
});

route("POST", "/produtos/:id", async (req, res, params) => {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;
  const row = await db.prepare("SELECT * FROM products WHERE id = ? AND user_id = ?").get(params.id, ctx.user.id) as any;
  if (!row) return html(res, layout({ title: "Produto não encontrado" }, "<h1>Produto não encontrado</h1>"), 404);

  const body = await readBody(req);
  const custoCompra = parseReaisToCentavos(body.custo_compra || "");
  const outrosCustos = body.outros_custos ? parseReaisToCentavos(body.outros_custos) : 0n;
  const precoAtual = parseReaisToCentavos(body.preco_atual || "");
  const margemAlvo = body.margem_alvo ? parsePercentToBp(body.margem_alvo) : null;
  const nome = (body.nome || "").trim();

  if (!nome || custoCompra === null || custoCompra <= 0n || outrosCustos === null || precoAtual === null || precoAtual <= 0n) {
    html(res, formProduto("Editar produto", `/produtos/${row.id}`, row, "Confira os valores: custo e preço precisam ser maiores que zero."), 400);
    return;
  }

  await db.prepare(
    "UPDATE products SET nome=?, custo_compra_cent=?, outros_custos_cent=?, preco_atual_cent=?, margem_alvo_bp=?, updated_at=? WHERE id=?"
  ).run(nome, custoCompra.toString(), outrosCustos.toString(), precoAtual.toString(), margemAlvo !== null ? margemAlvo.toString() : null, nowMs(), row.id);

  redirect(res, `/produtos/${row.id}`);
});

route("POST", "/produtos/:id/excluir", async (req, res, params) => {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;
  await db.prepare("DELETE FROM products WHERE id = ? AND user_id = ?").run(params.id, ctx.user.id);
  redirect(res, "/produtos");
});

route("POST", "/produtos/:id/aplicar-preco", async (req, res, params) => {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;
  const row = await db.prepare("SELECT * FROM products WHERE id = ? AND user_id = ?").get(params.id, ctx.user.id) as any;
  if (!row) return html(res, layout({ title: "Produto não encontrado" }, "<h1>Produto não encontrado</h1>"), 404);
  const body = await readBody(req);
  const precoCent = BigInt(body.preco_cent || "0");
  if (precoCent > 0n) {
    await db.prepare("UPDATE products SET preco_atual_cent = ?, updated_at = ? WHERE id = ?").run(precoCent.toString(), nowMs(), row.id);
  }
  redirect(res, `/produtos/${row.id}`);
});

// ---------------------------------------------------------------------------
// PROTEGIDO — meta de lucro
// ---------------------------------------------------------------------------

route("GET", "/meta", async (req, res) => {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;
  const store = await getStore(ctx.user.id);
  if (!store || !store.onboarding_completo) return redirect(res, "/onboarding");

  const taxasBp = await getStoreTaxasBp(ctx.user.id);
  const taxaFixaCent = BigInt(store.taxa_fixa_cent);
  const custosFixosCent = BigInt(store.custos_fixos_cent || 0);
  const metaLucroCent = BigInt(store.meta_lucro_cent || 0);
  const produtos = await db.prepare("SELECT * FROM products WHERE user_id = ?").all(ctx.user.id) as any[];

  const linhas = produtos
    .map((row) => {
      const p = produtoDeRow(row, taxasBp, taxaFixaCent);
      const analise = analisarPreco(BigInt(row.preco_atual_cent), p);
      if (!analise.ok) return "";
      const unidades = unidadesNecessarias(custosFixosCent, metaLucroCent, analise.value.lucroCent);
      return `<div class="card"><strong>${escapeHtml(row.nome)}</strong>
        <div class="linha"><span>Lucro por unidade</span><span>${formatCentavos(analise.value.lucroCent)}</span></div>
        <div class="linha"><span>Se vendesse só este produto</span><span>${unidades.ok ? unidades.value.toString() + " un/mês" : "não gera sobra"}</span></div>
      </div>`;
    })
    .join("");

  html(
    res,
    layout(
      { title: "Meta", activeTab: "meta", showTabbar: true, topbarTitle: "Meta de lucro" },
      `<form method="post" action="/meta">
        <label>Custos fixos mensais (R$)</label>
        <input type="text" name="custos_fixos" value="${(Number(custosFixosCent) / 100).toFixed(2).replace(".", ",")}" />
        <label>Meta de lucro mensal (R$)</label>
        <input type="text" name="meta_lucro" value="${(Number(metaLucroCent) / 100).toFixed(2).replace(".", ",")}" />
        <button type="submit">Salvar</button>
      </form>
      <div class="card"><div class="linha"><span>Você precisa cobrir</span><span>${formatCentavos(custosFixosCent + metaLucroCent)}/mês</span></div></div>
      <p class="muted">Cada linha abaixo vale para aquele produto sozinho — não some os resultados.</p>
      ${produtos.length ? linhas : `<p class="muted">Cadastre produtos para ver quantas unidades você precisa vender.</p>`}`
    )
  );
});

route("POST", "/meta", async (req, res) => {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;
  const body = await readBody(req);
  const custosFixos = parseReaisToCentavos(body.custos_fixos || "0") ?? 0n;
  const metaLucro = parseReaisToCentavos(body.meta_lucro || "0") ?? 0n;
  await db.prepare("UPDATE stores SET custos_fixos_cent = ?, meta_lucro_cent = ? WHERE user_id = ?").run(custosFixos.toString(), metaLucro.toString(), ctx.user.id);
  redirect(res, "/meta");
});

// ---------------------------------------------------------------------------
// PROTEGIDO — ajustes
// ---------------------------------------------------------------------------

route("GET", "/ajustes", async (req, res) => {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;
  const store = await getStore(ctx.user.id);
  if (!store) return redirect(res, "/onboarding");
  const fees = await db.prepare("SELECT * FROM store_fees WHERE user_id = ?").all(ctx.user.id) as any[];

  html(
    res,
    layout(
      { title: "Ajustes", activeTab: "ajustes", showTabbar: true, topbarTitle: "Ajustes" },
      `<h1>Loja e taxas</h1>
      <form method="post" action="/ajustes">
        <label>Nome da loja</label>
        <input type="text" name="nome" value="${escapeHtml(store.nome)}" required />
        <label>Taxa 1 — nome</label>
        <input type="text" name="taxa1_nome" value="${escapeHtml(fees[0]?.nome || "")}" />
        <label>Taxa 1 (%)</label>
        <input type="text" name="taxa1_pct" value="${fees[0] ? (Number(fees[0].rate_bp) / 100).toFixed(2).replace(".", ",") : ""}" />
        <label>Taxa 2 — nome</label>
        <input type="text" name="taxa2_nome" value="${escapeHtml(fees[1]?.nome || "")}" />
        <label>Taxa 2 (%)</label>
        <input type="text" name="taxa2_pct" value="${fees[1] ? (Number(fees[1].rate_bp) / 100).toFixed(2).replace(".", ",") : ""}" />
        <label>Taxa fixa por venda (R$)</label>
        <input type="text" name="taxa_fixa" value="${(Number(store.taxa_fixa_cent) / 100).toFixed(2).replace(".", ",")}" />
        <label>Margem desejada (%)</label>
        <input type="text" name="margem_desejada" value="${(Number(store.margem_alvo_bp) / 100).toFixed(2).replace(".", ",")}" required />
        <label>Margem mínima para desconto (%)</label>
        <input type="text" name="margem_minima" value="${(Number(store.margem_minima_bp) / 100).toFixed(2).replace(".", ",")}" />
        <button type="submit">Salvar</button>
      </form>
      <h1>Minha conta</h1>
      <a class="btn btn-secundario" href="/assinatura">Minha assinatura</a>
      <form method="post" action="/logout"><button type="submit" class="btn btn-secundario">Sair</button></form>`
    )
  );
});

route("POST", "/ajustes", async (req, res) => {
  const ctx = await requireAccess(req, res);
  if (!ctx) return;
  const body = await readBody(req);
  const margemDesejadaBp = parsePercentToBp(body.margem_desejada || "");
  const margemMinimaBp = body.margem_minima ? parsePercentToBp(body.margem_minima) : 0n;
  const taxaFixaCent = body.taxa_fixa ? parseReaisToCentavos(body.taxa_fixa) : 0n;
  const nome = (body.nome || "").trim();

  if (!nome || margemDesejadaBp === null || margemMinimaBp === null || taxaFixaCent === null) {
    redirect(res, "/ajustes");
    return;
  }

  await db.prepare("UPDATE stores SET nome=?, taxa_fixa_cent=?, margem_alvo_bp=?, margem_minima_bp=? WHERE user_id=?").run(
    nome,
    taxaFixaCent.toString(),
    margemDesejadaBp.toString(),
    margemMinimaBp.toString(),
    ctx.user.id
  );

  await db.prepare("DELETE FROM store_fees WHERE user_id = ?").run(ctx.user.id);
  const taxas: [string, string][] = [
    [body.taxa1_nome || "", body.taxa1_pct || ""],
    [body.taxa2_nome || "", body.taxa2_pct || ""],
  ];
  for (const [nomeTaxa, pct] of taxas) {
    if (!nomeTaxa.trim() || !pct.trim()) continue;
    const bp = parsePercentToBp(pct);
    if (bp === null) continue;
    await db.prepare("INSERT INTO store_fees (id, user_id, nome, rate_bp) VALUES (?,?,?,?)").run(newId(), ctx.user.id, nomeTaxa.trim(), bp.toString());
  }

  redirect(res, "/ajustes");
});

// ---------------------------------------------------------------------------
// WEBHOOK — Cakto
// ---------------------------------------------------------------------------
// Mecanismo de autenticação confirmado pela documentação oficial da Cakto:
// o corpo JSON traz um campo `secret`, comparado com a Chave Secreta
// configurada no painel — não é um header HTTP, não é HMAC (isso foi
// corrigido nesta revisão; ver o topo de src/billing.ts para as fontes
// consultadas e o que ainda depende de confirmação real no painel).

route("POST", "/webhook/cakto", async (req, res) => {
  const rawBody = await readRawBody(req);

  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    json(res, { ok: false, erro: "payload inválido (JSON malformado)" }, 400);
    return;
  }

  const resultadoAuth = verificarSecretCakto(payload?.secret, CAKTO_WEBHOOK_SECRET);
  if (resultadoAuth === "INVALIDO") {
    json(res, { error: "secret inválido" }, 401);
    return;
  }
  if (resultadoAuth === "SEM_SEGREDO_CONFIGURADO") {
    // Regra explícita: nunca aceitar webhook sem segredo configurado em
    // produção. Fora de produção (dev/teste local, sem NODE_ENV=production),
    // aceitamos e avisamos no log, só para permitir testar o endpoint antes
    // de a Chave Secreta existir — mas isso nunca deve ir ao ar assim.
    if (process.env.NODE_ENV === "production") {
      console.error("[webhook/cakto] Recusado: PRECOCERTO_CAKTO_WEBHOOK_SECRET não configurado em produção.");
      json(res, { error: "webhook não configurado (segredo ausente)" }, 503);
      return;
    }
    console.warn("[webhook/cakto] PRECOCERTO_CAKTO_WEBHOOK_SECRET não configurado — aceito só por não estar em produção.");
  }

  const normalizado = normalizarEventoCakto(payload);
  if (!normalizado.ok) {
    json(res, { ok: false, erro: "payload inválido (faltam campos event/data)" }, 400);
    return;
  }

  const resultado = await aplicarEventoCakto(db, normalizado.evento, rawBody);
  json(res, { ok: true, resultado: resultado.status, evento: normalizado.evento.eventoOriginal });
});

// ---------------------------------------------------------------------------
// ADMIN — mínimo necessário: ver usuários/status, bloquear, conceder acesso,
// ver eventos básicos da Cakto. Admin identificado por e-mail (ver
// isAdminEmail); não usa decidirAcesso (admin não é sujeito a trial/assinatura).
// ---------------------------------------------------------------------------

function linhaStatusAssinatura(sub: any): string {
  if (!sub) return "sem assinatura (aguardando compra do Kit)";
  if (sub.admin_block) return `bloqueado pelo admin${sub.admin_block_reason ? ` (${sub.admin_block_reason})` : ""}`;
  if (sub.manual_grant_until) return `concessão manual até ${sub.manual_grant_until === -1 ? "sem prazo" : new Date(sub.manual_grant_until).toLocaleString("pt-BR")}`;
  if (sub.status === "trial") return `trial até ${new Date(sub.trial_ends_at).toLocaleString("pt-BR")}`;
  if (sub.status === "ativa") return `ativa — vence ${sub.current_period_end ? new Date(sub.current_period_end).toLocaleDateString("pt-BR") : "—"}`;
  if (sub.status === "cancelada") return `cancelada — acesso até ${sub.current_period_end ? new Date(sub.current_period_end).toLocaleDateString("pt-BR") : "—"}`;
  if (sub.status === "estornada") return "estornada (reembolso/chargeback)";
  return sub.status;
}

route("GET", "/admin", async (req, res) => {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;
  const usuarios = db
    .prepare(
      `SELECT u.id, u.email, u.email_verified, u.account_status, s.status as sub_status, s.trial_ends_at,
              s.current_period_end, s.admin_block, s.admin_block_reason, s.manual_grant_until
       FROM users u LEFT JOIN subscriptions s ON s.user_id = u.id
       ORDER BY u.created_at DESC LIMIT 200`
    )
    .all() as any[];

  const linhas = usuarios
    .map(
      (u) => `<div class="card">
        <div class="linha"><span>${escapeHtml(u.email)}</span><span>${u.email_verified ? "e-mail verificado" : "e-mail não verificado"}</span></div>
        <div class="linha"><span>Status</span><span>${escapeHtml(linhaStatusAssinatura(u))}</span></div>
        <form method="post" action="/admin/usuarios/${u.id}/bloquear" style="display:inline-block;width:48%">
          <input type="hidden" name="motivo" value="Bloqueado pelo admin" />
          <button type="submit" class="btn btn-secundario" style="margin-top:8px">Bloquear</button>
        </form>
        <form method="post" action="/admin/usuarios/${u.id}/desbloquear" style="display:inline-block;width:48%;margin-left:4%">
          <button type="submit" class="btn btn-secundario" style="margin-top:8px">Desbloquear</button>
        </form>
        <form method="post" action="/admin/usuarios/${u.id}/conceder-acesso" style="margin-top:8px">
          <input type="text" name="dias" placeholder="Dias de acesso (vazio = sem prazo)" />
          <button type="submit" class="btn" style="margin-top:8px">Conceder acesso</button>
        </form>
      </div>`
    )
    .join("");

  html(
    res,
    layout(
      { title: "Admin" },
      `<h1>Usuários</h1>
      <p class="muted"><a class="link-sutil" href="/admin/eventos">Ver eventos da Cakto</a></p>
      ${linhas || `<p class="muted">Nenhum usuário cadastrado.</p>`}`
    )
  );
});

route("POST", "/admin/usuarios/:id/bloquear", async (req, res, params) => {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;
  const body = await readBody(req);
  const motivo = (body.motivo || "Bloqueado pelo admin").trim();
  await db.prepare("UPDATE subscriptions SET admin_block = 1, admin_block_reason = ? WHERE user_id = ?").run(motivo, params.id);
  redirect(res, "/admin");
});

route("POST", "/admin/usuarios/:id/desbloquear", async (req, res, params) => {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;
  await db.prepare("UPDATE subscriptions SET admin_block = 0, admin_block_reason = NULL WHERE user_id = ?").run(params.id);
  redirect(res, "/admin");
});

route("POST", "/admin/usuarios/:id/conceder-acesso", async (req, res, params) => {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;
  const body = await readBody(req);
  const dias = (body.dias || "").trim();
  const ate = dias ? nowMs() + Number(dias) * 24 * 60 * 60 * 1000 : -1; // -1 = sem prazo (ver access.ts)
  const existe = await db.prepare("SELECT user_id FROM subscriptions WHERE user_id = ?").get(params.id);
  if (existe) {
    await db.prepare("UPDATE subscriptions SET manual_grant_until = ?, manual_grant_reason = 'Concessão manual do admin' WHERE user_id = ?").run(ate, params.id);
  } else {
    const now = nowMs();
    await db.prepare(
      "INSERT INTO subscriptions (user_id, status, trial_started_at, trial_ends_at, manual_grant_until, manual_grant_reason) VALUES (?, 'trial', ?, ?, ?, 'Concessão manual do admin')"
    ).run(params.id, now, now, ate);
  }
  redirect(res, "/admin");
});

route("GET", "/admin/eventos", async (req, res) => {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;
  const eventos = db
    .prepare(
      `SELECT pe.event_type, pe.received_at, pe.user_id, u.email
       FROM payment_events pe LEFT JOIN users u ON u.id = pe.user_id
       WHERE pe.provider = 'cakto' ORDER BY pe.received_at DESC LIMIT 100`
    )
    .all() as any[];
  const linhas = eventos
    .map(
      (e) =>
        `<div class="linha"><span>${escapeHtml(e.event_type)} — ${escapeHtml(e.email || "sem usuário vinculado")}</span><span>${new Date(e.received_at).toLocaleString("pt-BR")}</span></div>`
    )
    .join("");
  html(
    res,
    layout(
      { title: "Eventos Cakto" },
      `<h1>Eventos da Cakto</h1><p class="muted"><a class="link-sutil" href="/admin">Voltar</a></p><div class="card">${linhas || "<p class='muted'>Nenhum evento ainda.</p>"}</div>`
    )
  );
});

// ---------------------------------------------------------------------------

server.listen(PORT, () => {
  console.log(`PREÇO CERTO rodando em http://localhost:${PORT}`);
});
