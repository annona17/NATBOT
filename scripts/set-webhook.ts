/**
 * Đăng ký webhook và menu lệnh với Telegram.
 *
 *   npm run webhook -- https://nabot.<tên-của-bạn>.workers.dev
 *   npm run webhook -- --info       # xem trạng thái webhook hiện tại
 *
 * Đọc TELEGRAM_BOT_TOKEN và WEBHOOK_SECRET từ biến môi trường hoặc file .dev.vars
 * (phải trùng với secret đã đặt cho Worker bằng `wrangler secret put`).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function loadDevVars(): Record<string, string> {
  const file = join(ROOT, ".dev.vars");
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const COMMANDS = [
  { command: "vocab", description: "Nhận 1 từ vựng tiếp theo" },
  { command: "idiom", description: "Nhận 1 thành ngữ / câu hay" },
  { command: "topic", description: "Chọn hoặc xem chủ đề tuần" },
  { command: "add", description: "Thêm từ/câu vào kho cá nhân" },
  { command: "more", description: "Học thêm ngoài kế hoạch ngày" },
  { command: "settings", description: "Số từ / thành ngữ / câu dịch mỗi ngày" },
  { command: "translate", description: "Luyện dịch Việt → Anh" },
  { command: "stats", description: "Xem tiến độ" },
  { command: "help", description: "Hướng dẫn" },
];

async function call(token: string, method: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const json = (await res.json()) as { ok: boolean; result?: unknown; description?: string };
  if (!json.ok) throw new Error(`${method}: ${json.description}`);
  return json.result;
}

async function main(): Promise<number> {
  const vars = { ...loadDevVars(), ...process.env };
  const token = vars.TELEGRAM_BOT_TOKEN;
  const secret = vars.WEBHOOK_SECRET;
  if (!token) {
    console.error("Thiếu TELEGRAM_BOT_TOKEN (đặt trong .dev.vars)");
    return 1;
  }
  const arg = process.argv[2];

  if (!arg || arg === "--info") {
    console.log(await call(token, "getWebhookInfo"));
    return 0;
  }
  if (!secret) {
    console.error("Thiếu WEBHOOK_SECRET (đặt trong .dev.vars, trùng với secret của Worker)");
    return 1;
  }
  const url = arg.replace(/\/+$/, "") + "/webhook";
  await call(token, "setWebhook", {
    url,
    secret_token: secret,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });
  await call(token, "setMyCommands", { commands: COMMANDS });
  console.log(`Đã đăng ký webhook: ${url}`);
  console.log(await call(token, "getWebhookInfo"));
  return 0;
}

main().then((code) => process.exit(code), (err) => {
  console.error(err.message);
  process.exit(1);
});
