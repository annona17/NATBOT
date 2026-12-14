/** Phần binding Workers AI mà bot dùng (đọc phát âm). */
export interface AiBinding {
  run(model: string, inputs: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

export interface Env {
  DB: D1Database;
  /** Workers AI (binding "ai" trong wrangler.jsonc): đọc phát âm. Không có thì nút 🔊 báo chưa bật. */
  AI?: AiBinding;

  // vars (wrangler.jsonc)
  TIMEZONE: string;
  SEND_SLOTS: string;
  DAILY_VOCAB_QUOTA: string;
  DAILY_EXPRESSION_QUOTA: string;
  DAILY_DRILL_QUOTA: string;
  ANTHROPIC_MODEL: string;
  /** Số giờ chờ rồi nhắc lại từ / thành ngữ chưa phản hồi (mặc định 1, 0 = tắt). Đè được bằng /settings. */
  REMIND_HOURS?: string;
  /** Giọng đọc Aura-1 cho nút 🔊 Nghe (mặc định asteria). */
  TTS_VOICE?: string;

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

/** Mặc định / giới hạn số giờ nhắc lại mục chưa phản hồi. */
export const DEFAULT_REMIND_HOURS = 1;
export const REMIND_HOURS_LIMIT = 12;

export interface Config {
  timezone: string;
  sendSlots: string[]; // "HH:MM", đã sắp xếp
  /** Kế hoạch mặc định (từ wrangler.jsonc, không có thì DEFAULT_PLAN). Giá trị bạn đặt qua bot nằm trong D1. */
  defaultPlan: DailyPlan;
  /** Giờ nhắc lại mặc định (giá trị bạn đặt qua bot nằm trong D1). */
  defaultRemindHours: number;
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
    defaultRemindHours: Math.max(0, Math.min(REMIND_HOURS_LIMIT, intOr(env.REMIND_HOURS, DEFAULT_REMIND_HOURS))),
    ownerId: intOr(env.OWNER_TELEGRAM_ID, 0),
  };
}
