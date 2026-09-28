import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import path from "node:path";
import fs from "node:fs";

/**
 * Banco de dados do PREÇO CERTO — ambiente de desenvolvimento/teste.
 *
 * DECISÃO TÉCNICA (restrição de ambiente, sem custo): este sandbox não tem
 * acesso à internet, então não é possível instalar pacotes npm (Express,
 * Prisma, driver de Postgres, etc.) nem contratar um Postgres gerenciado.
 * A alternativa mais simples, sem custo e sem serviço externo é usar o
 * módulo `node:sqlite`, nativo do Node.js 22+ (zero instalação). O schema
 * abaixo é o mesmo definido na Etapa 3; migrar para PostgreSQL depois é
 * só trocar esta camada — nenhuma regra de negócio depende do SQLite.
 */

const DB_PATH = process.env.PRECOCERTO_DB_PATH || path.join(process.cwd(), "data", "precocerto.db");
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0,
  verify_token TEXT,
  verify_token_expires INTEGER,
  reset_token TEXT,
  reset_token_expires INTEGER,
  account_status TEXT NOT NULL DEFAULT 'ativa', -- ativa | encerrada
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, -- hash do token, nunca o token em si
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS subscriptions (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'trial', -- trial | ativa | cancelada | estornada
  trial_started_at INTEGER NOT NULL,
  trial_ends_at INTEGER NOT NULL,
  current_period_end INTEGER,
  canceled_at INTEGER,
  admin_block INTEGER NOT NULL DEFAULT 0,
  admin_block_reason TEXT,
  manual_grant_until INTEGER,
  manual_grant_reason TEXT,
  gateway TEXT,
  gateway_customer_id TEXT,
  last_event_at INTEGER
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stores (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  nome TEXT NOT NULL DEFAULT '',
  taxa_fixa_cent INTEGER NOT NULL DEFAULT 0,
  margem_alvo_bp INTEGER,
  margem_minima_bp INTEGER NOT NULL DEFAULT 0,
  terminar_em_90 INTEGER NOT NULL DEFAULT 0,
  onboarding_completo INTEGER NOT NULL DEFAULT 0,
  custos_fixos_cent INTEGER NOT NULL DEFAULT 0,
  meta_lucro_cent INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS store_fees (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  nome TEXT NOT NULL,
  rate_bp INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  nome TEXT NOT NULL,
  custo_compra_cent INTEGER NOT NULL,
  outros_custos_cent INTEGER NOT NULL DEFAULT 0,
  preco_atual_cent INTEGER NOT NULL,
  margem_alvo_bp INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  user_id TEXT,
  raw TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0,
  UNIQUE(provider, provider_event_id)
);

-- Compra do Kit (pagamento único). Existe mesmo antes do cadastro: a
-- compra pode chegar via webhook antes de o comprador criar a conta no
-- Web App, e não pode ser perdida (claimed_user_id fica NULL até então).
CREATE TABLE IF NOT EXISTS kit_purchases (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_order_id TEXT NOT NULL,
  email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'aprovada', -- aprovada | reembolsada
  purchased_at INTEGER NOT NULL,
  claimed_user_id TEXT REFERENCES users(id),
  claimed_at INTEGER,
  UNIQUE(provider, provider_order_id)
);

-- Garante "um trial por e-mail, para sempre" (mesmo que o e-mail compre o
-- Kit de novo, ou crie uma nova conta depois de encerrar a anterior).
CREATE TABLE IF NOT EXISTS trial_registry (
  email TEXT PRIMARY KEY,
  first_trial_started_at INTEGER NOT NULL
);
`);

// grace_days padrão (A4, aprovado: 3 dias de carência)
const graceSetting = db.prepare("SELECT value FROM app_settings WHERE key = 'grace_days'").get();
if (!graceSetting) {
  db.prepare("INSERT INTO app_settings (key, value) VALUES ('grace_days', '3')").run();
}

export function newId(): string {
  return randomUUID();
}

export function nowMs(): number {
  return Date.now();
}
