import { db } from "./db.ts";

export type AccessReason =
  | "ACCOUNT_CLOSED"
  | "EMAIL_NOT_VERIFIED"
  | "ADMIN_BLOCKED"
  | "PAYMENT_REVERSED"
  | "TRIAL_ENDED"
  | "PAYMENT_OVERDUE"
  | "SUBSCRIPTION_CANCELED"
  | "SUBSCRIPTION_EXPIRED";

export interface AccessDecision {
  allowed: boolean;
  reason?: AccessReason;
  warning?: "EM_CARENCIA" | "CANCELADA_COM_ACESSO";
}

interface UserRow {
  account_status: string;
  email_verified: number;
}

interface SubscriptionRow {
  status: string;
  trial_ends_at: number;
  current_period_end: number | null;
  admin_block: number;
  admin_block_reason: string | null;
  manual_grant_until: number | null;
}

async function graceDays(): Promise<number> {
  const row = await db.prepare("SELECT value FROM app_settings WHERE key = 'grace_days'").get() as any;
  return row ? Number(row.value) : 3;
}

/**
 * Regra única de decisão de acesso (Etapa 2). Avalia na ordem definida,
 * parando na primeira condição que se aplica. Roda no backend, em toda
 * requisição a uma rota protegida — nunca confia no frontend.
 */
export async function decidirAcesso(userId: string, now: number = Date.now()): Promise<AccessDecision> {
  const user = await db.prepare("SELECT account_status, email_verified, email FROM users WHERE id = ?").get(userId) as
    | (UserRow & { email: string })
    | undefined;
  if (!user) return { allowed: false, reason: "ACCOUNT_CLOSED" };
  if (user.account_status !== "ativa") return { allowed: false, reason: "ACCOUNT_CLOSED" };

  // Exceção administrativa restrita a e-mails definidos no servidor.
  // Nunca confiar em dados enviados pelo navegador e nunca criar trial fictício.
  const adminEmails = (process.env.PRECOCERTO_ADMIN_EMAILS || "")
    .split(",").map((email) => email.trim().toLowerCase()).filter(Boolean);
  if (adminEmails.includes(user.email.toLowerCase())) return { allowed: true };

  if (!user.email_verified) return { allowed: false, reason: "EMAIL_NOT_VERIFIED" };

  const sub = await db.prepare("SELECT * FROM subscriptions WHERE user_id = ?").get(userId) as SubscriptionRow | undefined;
  if (!sub) return { allowed: false, reason: "TRIAL_ENDED" };

  if (sub.admin_block) return { allowed: false, reason: "ADMIN_BLOCKED" };
  if (sub.status === "estornada") return { allowed: false, reason: "PAYMENT_REVERSED" };

  if (sub.manual_grant_until === null || sub.manual_grant_until === undefined) {
    // sem concessão manual ativa — segue avaliação normal
  } else if (sub.manual_grant_until === -1 || now < sub.manual_grant_until) {
    // -1 representa "sem data" (concessão permanente até ser removida)
    return { allowed: true };
  }

  const grace = (await graceDays()) * 24 * 60 * 60 * 1000;

  if (sub.status === "ativa") {
    if (sub.current_period_end && now <= sub.current_period_end) return { allowed: true };
    if (sub.current_period_end && now <= sub.current_period_end + grace) {
      return { allowed: true, warning: "EM_CARENCIA" };
    }
    return { allowed: false, reason: "PAYMENT_OVERDUE" };
  }

  if (sub.status === "cancelada") {
    if (sub.current_period_end && now <= sub.current_period_end) {
      return { allowed: true, warning: "CANCELADA_COM_ACESSO" };
    }
    return { allowed: false, reason: "SUBSCRIPTION_CANCELED" };
  }

  if (sub.status === "trial") {
    if (now < sub.trial_ends_at) return { allowed: true };
    return { allowed: false, reason: "TRIAL_ENDED" };
  }

  return { allowed: false, reason: "SUBSCRIPTION_EXPIRED" };
}
