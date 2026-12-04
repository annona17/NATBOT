export interface Env {
  DB: D1Database;

  // vars (wrangler.jsonc)
  TIMEZONE: string;
  SEND_SLOTS: string;
  DAILY_VOCAB_QUOTA: string;
  DAILY_EXPRESSION_QUOTA: string;
  DAILY_DRILL_QUOTA: string;
  ANTHROPIC_MODEL: string;

  // secrets (.dev.vars / wrangler secret put)
  TELEGRAM_BOT_TOKEN: string;
  OWNER_TELEGRAM_ID: string;
  WEBHOOK_SECRET: string;
  ANTHROPIC_API_KEY: string;
}

/** Số mục mới mỗi ngày theo từng loại. */
export interface DailyPlan {
  vocab: number;
  expression: number;
  drill: number;
}

/** Mặc định khi không đặt gì: 3 từ vựng – 2 thành ngữ – 1 câu dịch. */
export const DEFAULT_PLAN: DailyPlan = { vocab: 3, expression: 2, drill: 1 };

/** Giới hạn khi chỉnh qua /settings. */
export const PLAN_LIMITS: DailyPlan = { vocab: 15, expression: 10, drill: 10 };

export interface Config {
  timezone: string;
  sendSlots: string[]; // "HH:MM", đã sắp xếp
  /** Kế hoạch mặc định (từ wrangler.jsonc, không có thì DEFAULT_PLAN). Giá trị bạn đặt qua bot nằm trong D1. */
  defaultPlan: DailyPlan;
  ownerId: number;
}

function intOr(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isNaN(n) ? fallback : n;
}

export function parseSlots(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d{1,2}:\d{2}$/.test(s))
    .map((s) => s.padStart(5, "0"))
    .sort();
}

export function loadConfig(env: Env): Config {
  return {
    timezone: env.TIMEZONE || "Asia/Ho_Chi_Minh",
    sendSlots: parseSlots(env.SEND_SLOTS || "08:00,11:30,14:00,17:30,21:00"),
    defaultPlan: {
      vocab: intOr(env.DAILY_VOCAB_QUOTA, DEFAULT_PLAN.vocab),
      expression: intOr(env.DAILY_EXPRESSION_QUOTA, DEFAULT_PLAN.expression),
      drill: intOr(env.DAILY_DRILL_QUOTA, DEFAULT_PLAN.drill),
    },
    ownerId: intOr(env.OWNER_TELEGRAM_ID, 0),
  };
}
