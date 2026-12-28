import { randomBytes, scryptSync, timingSafeEqual, createHash } from "node:crypto";
import { db, newId, nowMs } from "./db.ts";

const SCRYPT_KEYLEN = 64;
const SESSION_DAYS = 30;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT_KEYLEN);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const salt = Buffer.from(saltHex, "hex");
  const expected = Buffer.from(hashHex, "hex");
  const actual = scryptSync(password, salt, SCRYPT_KEYLEN);
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function createSession(userId: string): Promise<string> {
  const token = randomBytes(32).toString("hex");
  const id = hashToken(token);
  const now = nowMs();
  await db.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?,?,?,?)").run(
    id,
    userId,
    now,
    now + SESSION_DAYS * 24 * 60 * 60 * 1000
  );
  return token;
}

export async function destroySession(token: string): Promise<void> {
  await db.prepare("DELETE FROM sessions WHERE id = ?").run(hashToken(token));
}

export interface SessionUser {
  id: string;
  email: string;
  email_verified: number;
  account_status: string;
}

export async function getUserBySessionToken(token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null;
  const id = hashToken(token);
  const session = await db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as any;
  if (!session) return null;
  if (session.expires_at < nowMs()) {
    await db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
    return null;
  }
  const user = await db.prepare("SELECT id, email, email_verified, account_status FROM users WHERE id = ?").get(session.user_id) as any;
  return user ?? null;
}

export function randomToken(): string {
  return randomBytes(24).toString("hex");
}
