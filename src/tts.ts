/**
 * Phát âm (🔊 Nghe) bằng Workers AI — mô hình Deepgram Aura-1, xuất OGG/Opus để Telegram
 * hiện thành tin thoại nghe được ngay trong chat.
 *
 * Hạn mức miễn phí Workers AI: 10.000 neuron/ngày (đặt lại 00:00 UTC = 07:00 giờ VN);
 * Aura-1 ≈ 1.364 neuron / 1.000 ký tự, tức khoảng 7.000 ký tự/ngày. Mỗi đoạn đọc chỉ tạo
 * một lần rồi lưu file_id của Telegram (bảng audio_cache), nghe lại không tốn thêm.
 */
import { type Api, InputFile } from "grammy";
import type { Env } from "./env";
import { esc } from "./format";
import * as repo from "./repo";

export const TTS_MODEL = "@cf/deepgram/aura-1";
/** Giọng nữ tiếng Anh Mỹ của Aura-1. Đổi bằng biến TTS_VOICE (vd orion = giọng nam). */
export const DEFAULT_TTS_VOICE = "asteria";

export type SpeechType = "v" | "e" | "d";

export class TtsError extends Error {}

export interface Speech {
  /** Nội dung gửi cho mô hình đọc. */
  text: string;
  /** Chú thích hiện dưới tin thoại (HTML). */
  caption: string;
}

/**
 * Nội dung đọc. Aura không có tham số tốc độ, nên "đọc chậm" = đọc từ / thành ngữ hai lần,
 * có ngắt nghỉ ("...") giữa các lần, rồi mới đọc câu ví dụ.
 */
export async function buildSpeech(env: Env, type: SpeechType, id: number): Promise<Speech | null> {
  if (type === "d") {
    const d = await repo.getDrill(env.DB, id);
    if (!d?.sample_en) return null;
    return { text: d.sample_en, caption: `🔊 <i>${esc(d.sample_en)}</i>` };
  }
  const item = type === "v" ? await repo.getVocab(env.DB, id) : await repo.getExpression(env.DB, id);
  if (!item) return null;
  const head = "word" in item ? item.word : item.phrase;
  const parts = [`${head}.`, "...", `${head}.`];
  if (item.example_en) parts.push("...", item.example_en);
  const caption = [`🔊 <b>${esc(head)}</b>`];
  if (item.example_en) caption.push(`<i>${esc(item.example_en)}</i>`);
  return { text: parts.join(" "), caption: caption.join("\n") };
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Gọi Workers AI, trả về byte OGG/Opus. */
export async function synthesize(env: Env, text: string, voice: string): Promise<Uint8Array> {
  if (!env.AI) throw new TtsError("Chưa bật Workers AI (thêm binding \"ai\" trong wrangler.jsonc rồi deploy lại).");
  let out: unknown;
  try {
    out = await env.AI.run(TTS_MODEL, { text, speaker: voice, encoding: "opus", container: "ogg" }, { returnRawResponse: true });
  } catch (err) {
    console.warn("tts failed", (err as Error).message);
    throw new TtsError("Chưa tạo được âm thanh — có thể đã hết hạn mức miễn phí hôm nay (đặt lại lúc 7h sáng). Thử lại sau nhé.");
  }
  // Tuỳ phiên bản binding: Response, ReadableStream hoặc mảng byte.
  if (out instanceof Response) {
    if (!out.ok) throw new TtsError(`Workers AI trả lỗi ${out.status}. Thử lại sau nhé.`);
    return new Uint8Array(await out.arrayBuffer());
  }
  if (out instanceof ReadableStream) return new Uint8Array(await new Response(out).arrayBuffer());
  if (out instanceof ArrayBuffer) return new Uint8Array(out);
  if (out instanceof Uint8Array) return out;
  throw new TtsError("Workers AI trả về dữ liệu âm thanh không đọc được.");
}

/** Gửi tin thoại phát âm cho mục này (dùng bản đã lưu nếu có). replyTo: trả lời ngay dưới thẻ. */
export async function sendSpeech(
  env: Env,
  api: Api,
  chatId: number,
  type: SpeechType,
  id: number,
  replyTo?: number,
  /** Thay chú thích mặc định (vd câu hỏi nghe ở phần ôn tuần: không được lộ đáp án). */
  caption?: string,
): Promise<void> {
  const speech = await buildSpeech(env, type, id);
  if (!speech) throw new TtsError("Mục này không có nội dung tiếng Anh để đọc.");
  const voice = env.TTS_VOICE || DEFAULT_TTS_VOICE;
  const key = await sha256Hex(`${TTS_MODEL}|${voice}|${speech.text}`);
  const other = {
    caption: caption ?? speech.caption,
    parse_mode: "HTML" as const,
    ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
  };

  const cached = await repo.getAudio(env.DB, key);
  if (cached) {
    await api.sendVoice(chatId, cached, other);
    return;
  }
  await api.sendChatAction(chatId, "record_voice");
  const bytes = await synthesize(env, speech.text, voice);
  const msg = await api.sendVoice(chatId, new InputFile(bytes, "nabot.ogg"), other);
  if (msg.voice?.file_id) await repo.saveAudio(env.DB, key, msg.voice.file_id, speech.text.length);
}
