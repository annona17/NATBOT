import type { Update } from "grammy/types";
import { createBot } from "./bot";
import { type Env, loadConfig } from "./env";
import { runScheduled } from "./scheduler";
import { localTime } from "./time";

export default {
  /** Telegram gọi vào đây mỗi khi bạn nhắn tin hoặc bấm nút. */
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/webhook") {
      if (!env.WEBHOOK_SECRET) return new Response("WEBHOOK_SECRET chưa được đặt", { status: 500 });
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      const update = (await request.json()) as Update;
      // Trả lời Telegram ngay, xử lý trong nền: gọi Claude có thể mất vài giây,
      // nếu chờ thì Telegram sẽ coi là lỗi và gửi lại cùng một update.
      ctx.waitUntil(
        (async () => {
          const bot = await createBot(env);
          await bot.handleUpdate(update);
        })().catch((err) => console.error("handleUpdate failed", err)),
      );
      return new Response("ok");
    }

    if (request.method === "GET" && url.pathname === "/health") {
      const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM vocabulary WHERE is_active = 1").first<{ n: number }>();
      return Response.json({ ok: true, vocabulary: row?.n ?? 0 });
    }

    return new Response("NABOT", { status: 200 });
  },

  /** Cron mỗi 30 phút: đến khung giờ thì gửi phần kế hoạch ngày của khung đó. */
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const config = loadConfig(env);
    const now = new Date(controller.scheduledTime);
    const local = localTime(now, config.timezone);
    if (!config.ownerId) {
      console.error("OWNER_TELEGRAM_ID chưa được đặt: không biết gửi cho ai");
      return;
    }
    const result = await runScheduled(env, now);
    console.log(
      `cron ${local.date} ${local.hhmm}: ` +
        (result.skipped ? `bỏ qua (${result.skipped})` : `khung ${result.slot}, đã gửi [${result.sent.join(", ")}]`),
    );
  },
} satisfies ExportedHandler<Env>;
