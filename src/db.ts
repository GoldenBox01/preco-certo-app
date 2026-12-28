import { randomUUID } from "node:crypto";
import path from "node:path";
import fs from "node:fs";

export interface DatabaseLike {
  prepare(sql: string): {
    get(...params: any[]): any;
    all(...params: any[]): any;
    run(...params: any[]): any;
  };
}

const SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0, verify_token TEXT, verify_token_expires INTEGER,
  reset_token TEXT, reset_token_expires INTEGER, account_status TEXT NOT NULL DEFAULT 'ativa',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS subscriptions (
  user_id TEXT PRIMARY KEY REFERENCES users(id), status TEXT NOT NULL DEFAULT 'trial',
  trial_started_at INTEGER NOT NULL, trial_ends_at INTEGER NOT NULL, current_period_end INTEGER,
  canceled_at INTEGER, admin_block INTEGER NOT NULL DEFAULT 0, admin_block_reason TEXT,
  manual_grant_until INTEGER, manual_grant_reason TEXT, gateway TEXT, gateway_customer_id TEXT,
  last_event_at INTEGER
);
CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS stores (
  user_id TEXT PRIMARY KEY REFERENCES users(id), nome TEXT NOT NULL DEFAULT '',
  taxa_fixa_cent INTEGER NOT NULL DEFAULT 0, margem_alvo_bp INTEGER,
  margem_minima_bp INTEGER NOT NULL DEFAULT 0, terminar_em_90 INTEGER NOT NULL DEFAULT 0,
  onboarding_completo INTEGER NOT NULL DEFAULT 0, custos_fixos_cent INTEGER NOT NULL DEFAULT 0,
  meta_lucro_cent INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS store_fees (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), nome TEXT NOT NULL, rate_bp INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), nome TEXT NOT NULL,
  custo_compra_cent INTEGER NOT NULL, outros_custos_cent INTEGER NOT NULL DEFAULT 0,
  preco_atual_cent INTEGER NOT NULL, margem_alvo_bp INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY, provider TEXT NOT NULL, provider_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL, user_id TEXT, raw TEXT NOT NULL, received_at INTEGER NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0, UNIQUE(provider, provider_event_id)
);
CREATE TABLE IF NOT EXISTS kit_purchases (
  id TEXT PRIMARY KEY, provider TEXT NOT NULL, provider_order_id TEXT NOT NULL, email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'aprovada', purchased_at INTEGER NOT NULL,
  claimed_user_id TEXT REFERENCES users(id), claimed_at INTEGER,
  UNIQUE(provider, provider_order_id)
);
CREATE TABLE IF NOT EXISTS trial_registry (email TEXT PRIMARY KEY, first_trial_started_at INTEGER NOT NULL);
`;

let dbInstance: any;

if (process.env.PRECOCERTO_DB_PATH) {
  // SQLite é usado apenas pelos testes automatizados; a aplicação usa PostgreSQL.
  const { DatabaseSync } = await import("node:sqlite");
  const DB_PATH = process.env.PRECOCERTO_DB_PATH;
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const sqlite = new DatabaseSync(DB_PATH);
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec(SQLITE_SCHEMA);
  const setting = sqlite.prepare("SELECT value FROM app_settings WHERE key = 'grace_days'").get();
  if (!setting) sqlite.prepare("INSERT INTO app_settings (key, value) VALUES ('grace_days', '3')").run();
  dbInstance = sqlite;
} else {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL não configurada. Defina a conexão PostgreSQL do Supabase no ambiente do servidor.");
  }
  const { Pool, types } = await import("pg");
  // node-postgres retorna BIGINT como string; o app trabalha com epoch-ms e centavos dentro do limite seguro.
  types.setTypeParser(20, (value: string) => Number(value));
  const pool = new Pool({
    connectionString,
    max: Number(process.env.PG_POOL_MAX || 5),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ssl: { rejectUnauthorized: false },
    application_name: "preco-certo",
  });

  function prepararSql(original: string): string {
    let query = original.trim();
    const ignorarDuplicados = /^INSERT\s+OR\s+IGNORE\s+INTO/i.test(query);
    if (ignorarDuplicados) query = query.replace(/^INSERT\s+OR\s+IGNORE\s+INTO/i, "INSERT INTO");
    let index = 0;
    query = query.replace(/\?/g, () => `$${++index}`);
    if (ignorarDuplicados) query = query.replace(/;?$/, " ON CONFLICT DO NOTHING");
    return query;
  }

  dbInstance = {
    prepare(originalSql: string) {
      const sql = prepararSql(originalSql);
      return {
        async get(...params: any[]) {
          const result = await pool.query(sql, params);
          return result.rows[0];
        },
        async all(...params: any[]) {
          const result = await pool.query(sql, params);
          return result.rows;
        },
        async run(...params: any[]) {
          const result = await pool.query(sql, params);
          return { changes: result.rowCount ?? 0, rowCount: result.rowCount ?? 0 };
        },
      };
    },
  };

  // Falha cedo se a conexão estiver incorreta, em vez de descobrir no primeiro cadastro.
  await pool.query("SELECT 1");
  const setting = await dbInstance.prepare("SELECT value FROM app_settings WHERE key = 'grace_days'").get();
  if (!setting) await dbInstance.prepare("INSERT INTO app_settings (key, value) VALUES ('grace_days', '3')").run();
  const closePool = () => void pool.end();
  process.once("SIGTERM", closePool);
  process.once("SIGINT", closePool);
}

export const db: any = dbInstance;

export function newId(): string {
  return randomUUID();
}

export function nowMs(): number {
  return Date.now();
}
