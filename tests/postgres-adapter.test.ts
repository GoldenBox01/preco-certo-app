import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "precocerto-sql-test-"));
process.env.PRECOCERTO_DB_PATH = path.join(tmpDir, "test.db");
const { prepararSql } = await import("../src/db.ts");

after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test("PostgreSQL: converte placeholders posicionais em parâmetros numerados", () => {
  assert.equal(
    prepararSql("SELECT * FROM products WHERE id = ? AND user_id = ?"),
    "SELECT * FROM products WHERE id = $1 AND user_id = $2"
  );
});

test("PostgreSQL: converte INSERT OR IGNORE em ON CONFLICT DO NOTHING", () => {
  assert.equal(
    prepararSql("INSERT OR IGNORE INTO trial_registry (email, first_trial_started_at) VALUES (?, ?)"),
    "INSERT INTO trial_registry (email, first_trial_started_at) VALUES ($1, $2) ON CONFLICT DO NOTHING"
  );
});

test("PostgreSQL: mantém SQL sem placeholders e sem semântica SQLite", () => {
  assert.equal(prepararSql("SELECT value FROM app_settings WHERE key = 'grace_days'"), "SELECT value FROM app_settings WHERE key = 'grace_days'");
});
