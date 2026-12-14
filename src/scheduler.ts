/**
 * Gửi tự động theo khung giờ.
 *
 * Kế hoạch ngày (vd 3 từ – 2 thành ngữ – 1 câu dịch) được xếp thành một chuỗi: từ vựng và
 * thành ngữ xen kẽ, câu dịch để cuối (buổi tối, có thời gian ngồi dịch). Chuỗi được chia đều
 * cho các khung giờ. Mỗi lần cron chạy, bot gửi đủ số mục lẽ ra đã phải gửi tính đến khung
 * hiện tại — nên lỡ một khung thì khung sau gửi bù, đổi kế hoạch giữa ngày cũng tự khớp.
 */
import { Api } from "grammy";
import { type DailyPlan, type Env, loadConfig } from "./env";
import { deliverDrill, deliverDue, deliverExpression, deliverVocab, getPlan } from "./flows";
import * as repo from "./repo";
import type { PlanKey } from "./repo";
import { dueSlot, localTime } from "./time";

/** Gửi tối đa bấy nhiêu mục trong một lần cron để không dồn dập. */
const MAX_PER_RUN = 3;

/** Chuỗi mục trong ngày: từ vựng và thành ngữ xen kẽ, câu dịch ở cuối. */
export function daySequence(plan: DailyPlan): PlanKey[] {
  const seq: PlanKey[] = [];
  let v = plan.vocab;
  let e = plan.expression;
  while (v > 0 || e > 0) {
    if (v > 0) {
      seq.push("vocab");
      v--;
    }
    if (e > 0) {
      seq.push("expression");
      e--;
    }
  }
  for (let i = 0; i < plan.drill; i++) seq.push("drill");
  return seq;
}

/** Số mục mỗi loại lẽ ra đã gửi tính đến hết khung thứ slotIndex (0-based). */
export function targetUpTo(plan: DailyPlan, slotCount: number, slotIndex: number): Record<PlanKey, number> {
  const seq = daySequence(plan);
  const end = Math.floor(((slotIndex + 1) * seq.length) / slotCount);
  const out: Record<PlanKey, number> = { vocab: 0, expression: 0, drill: 0 };
  for (const k of seq.slice(0, end)) out[k]++;
  return out;
}

export interface SlotRunResult {
  slot: string | null;
  skipped?: "no_slot" | "already_ran";
  sent: string[];
}

/** Trong giờ học (từ khung đầu tới khung cuối trong ngày) thì mới nhắc lại giữa các khung. */
export function withinActiveHours(minutes: number, slots: string[]): boolean {
  if (!slots.length) return false;
  const toMin = (s: string) => {
    const [h, m] = s.split(":").map(Number);
    return h * 60 + m;
  };
  return minutes >= toMin(slots[0]) && minutes <= toMin(slots[slots.length - 1]);
}

export async function runScheduled(env: Env, now: Date, api?: Api): Promise<SlotRunResult> {
  const config = loadConfig(env);
  const slot = dueSlot(now, config.timezone, config.sendSlots);
  const local = localTime(now, config.timezone);
  const telegram = api ?? new Api(env.TELEGRAM_BOT_TOKEN);
  const chatId = config.ownerId;

  if (!slot) {
    // Giữa các khung giờ: chỉ nhắc lại 1 mục gửi rồi mà chưa phản hồi (đã quá REMIND_HOURS giờ),
    // và chỉ trong giờ học để không nhắc lúc nửa đêm.
    const sent: string[] = [];
    if (withinActiveHours(local.minutes, config.sendSlots)) {
      const res = await deliverDue(env, telegram, chatId, { trigger: "schedule", slot: null, force: true, now, awaitingOnly: true });
      if (res.status === "sent") sent.push("reminder");
    }
    return { slot: null, skipped: "no_slot", sent };
  }
  if (!(await repo.claimSlot(env.DB, local.date, slot))) return { slot, skipped: "already_ran", sent: [] };

  const { plan } = await getPlan(env);
  const target = targetUpTo(plan, config.sendSlots.length, config.sendSlots.indexOf(slot));
  const opts = { trigger: "schedule" as const, slot, force: true, now };
  const sent: string[] = [];

  // 1 mục đến hạn (ôn tập hoặc nhắc lại) mỗi khung, không tính vào kế hoạch mục mới.
  const review = await deliverDue(env, telegram, chatId, opts);
  if (review.status === "sent") sent.push("review");

  for (const type of ["vocab", "expression", "drill"] as PlanKey[]) {
    const already = await repo.countSentToday(env.DB, local.date, type, true);
    let missing = target[type] - already;
    while (missing > 0 && sent.length < MAX_PER_RUN + 1) {
      const res =
        type === "vocab"
          ? await deliverVocab(env, telegram, chatId, { ...opts, mode: "new" })
          : type === "expression"
            ? await deliverExpression(env, telegram, chatId, { ...opts, mode: "new" })
            : await deliverDrill(env, telegram, chatId, opts);
      if (res.status !== "sent") break;
      sent.push(type);
      missing--;
    }
  }
  return { slot, sent };
}
