/**
 * Gọi Claude: điền ví dụ còn thiếu cho từ vựng, phân tích mục bạn thêm qua /add, chấm bài dịch.
 * Dùng structured outputs (zod) để nhận JSON đúng khuôn.
 */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { Env } from "./env";

const DEFAULT_MODEL = "claude-haiku-5-5";

/** Model có hỗ trợ chạy lại trên model dự phòng khi bị từ chối nhầm (Haiku 5.5 không có). */
function supportsServerFallback(model: string): boolean {
  return /^claude-(opus-5|sonnet-5-5|fable-5)/.test(model);
}

const LEARNER_CONTEXT = [
  "You help a Vietnamese software engineer learn English. Their TOEIC score is around 520-550 and they want",
  "English they can use at work (meetings, email, code reviews) and in daily life.",
  "Write natural, modern English. Example sentences: one sentence, at most 20 words, realistic workplace or",
  "everyday context, at a level slightly above the learner's. Vietnamese text: natural Vietnamese, not word-for-word.",
  "Usage notes: written in Vietnamese, short (under 25 words), focus on common collocations or when to use it.",
].join(" ");

export class ClaudeError extends Error {}

function client(env: Env): Anthropic {
  if (!env.ANTHROPIC_API_KEY) throw new ClaudeError("Chưa đặt ANTHROPIC_API_KEY");
  return new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 25_000 });
}

type Effort = "low" | "medium" | "high";

async function ask<T extends z.ZodType>(env: Env, schema: T, prompt: string, effort: Effort = "low"): Promise<z.infer<T>> {
  const model = env.ANTHROPIC_MODEL || DEFAULT_MODEL;
  try {
    const response = await client(env).beta.messages.parse({
      model,
      max_tokens: 8000,
      // Model hỗ trợ: nếu bộ lọc an toàn từ chối nhầm, API tự chạy lại trên model dự phòng.
      ...(supportsServerFallback(model)
        ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }
        : {}),
      system: LEARNER_CONTEXT,
      output_config: { effort, format: betaZodOutputFormat(schema) },
      messages: [{ role: "user", content: prompt }],
    });
    if (response.stop_reason === "refusal") throw new ClaudeError("Claude từ chối yêu cầu này");
    if (!response.parsed_output) throw new ClaudeError(`Claude không trả về dữ liệu hợp lệ (${response.stop_reason})`);
    return response.parsed_output as z.infer<T>;
  } catch (err) {
    if (err instanceof ClaudeError) throw err;
    if (err instanceof Anthropic.AuthenticationError) throw new ClaudeError("ANTHROPIC_API_KEY không hợp lệ");
    if (err instanceof Anthropic.RateLimitError) throw new ClaudeError("Claude đang quá tải, thử lại sau ít phút");
    if (err instanceof Anthropic.APIError) throw new ClaudeError(`Lỗi Claude API ${err.status ?? ""}: ${err.message}`);
    throw new ClaudeError(`Không gọi được Claude: ${(err as Error).message}`);
  }
}

// ------------------------------------------------------------------ điền ví dụ cho từ vựng

const EnrichSchema = z.object({
  usage_note: z.string(),
  example_en: z.string(),
  example_vi: z.string(),
});
export type Enrichment = z.infer<typeof EnrichSchema>;

export function enrichVocab(env: Env, word: string, pos: string, meaningVi: string): Promise<Enrichment> {
  return ask(
    env,
    EnrichSchema,
    `Word: "${word}" (${pos || "unknown part of speech"}), Vietnamese meaning: "${meaningVi}".\n` +
      "Give a usage note (Vietnamese), one English example sentence using this word with this meaning, " +
      "and its Vietnamese translation.",
  );
}

// ------------------------------------------------------------------ phân tích mục /add

const AdditionSchema = z.object({
  kind: z.enum(["vocab", "expression"]).describe(
    "vocab = a single word or short collocation/phrasal verb; expression = an idiom or a whole useful sentence",
  ),
  text: z.string().describe("The headword or phrase, spelling corrected, natural capitalization"),
  ipa: z.string().describe("IPA in slashes for vocab (American English); empty string for expressions"),
  pos: z.string().describe("Part of speech abbreviation for vocab: n, v, adj, adv, phr v, prep; empty for expressions"),
  expression_kind: z.enum(["idiom", "interesting_sentence"]).describe("Only meaningful when kind = expression"),
  tone: z.enum(["work", "casual", "general"]),
  meaning_vi: z.string(),
  usage_note: z.string(),
  example_en: z.string(),
  example_vi: z.string(),
  topic_key: z.string().describe("Best matching topic key from the list given"),
});
export type Addition = z.infer<typeof AdditionSchema>;

export function analyzeAddition(env: Env, text: string, topicKeys: string[], userNote: string): Promise<Addition> {
  return ask(
    env,
    AdditionSchema,
    `The learner wants to save this to their study list: "${text}"\n` +
      (userNote ? `Their note: "${userNote}"\n` : "") +
      `Topic keys to choose from: ${topicKeys.join(", ")}.\n` +
      "Fill in the entry. If the text has a typo, correct it. If they wrote Vietnamese, translate it to the most " +
      "natural English word or phrase and use that.",
  );
}

// ------------------------------------------------------------------ chấm bài dịch Việt → Anh

const GradeSchema = z.object({
  score: z.number().int().min(0).max(10).describe("0-10. 10 = natural and fully correct; 7-9 = correct, minor unnaturalness; 4-6 = understandable with errors; 0-3 = wrong meaning"),
  verdict: z.string().describe("One short encouraging sentence in Vietnamese summarizing the result"),
  good_points: z.array(z.string()).describe("What the learner did well, in Vietnamese, 0-2 items"),
  issues: z
    .array(
      z.object({
        category: z.enum(["grammar", "tense", "preposition", "collocation", "word_choice", "meaning", "spelling", "naturalness"]),
        original: z.string().describe("The part of the learner's sentence that has the problem"),
        suggestion: z.string().describe("The corrected English for that part"),
        explanation: z.string().describe("Why, in Vietnamese, one short sentence"),
      }),
    )
    .describe("Most important problems first, at most 4"),
  corrected: z.string().describe("The learner's sentence with the minimum fixes, keeping their wording where possible"),
  natural: z.string().describe("How a native speaker would naturally say it at work or in daily life"),
});
export type Grade = z.infer<typeof GradeSchema>;

export function gradeTranslation(
  env: Env,
  drill: { source_vi: string; sample_en: string; alt_en: string; key_hint: string },
  attempt: string,
): Promise<Grade> {
  return ask(
    env,
    GradeSchema,
    [
      `Vietnamese sentence: "${drill.source_vi}"`,
      `Reference translation: "${drill.sample_en}"`,
      drill.alt_en ? `Other acceptable translations: ${drill.alt_en}` : "",
      drill.key_hint ? `Key point being practiced: ${drill.key_hint}` : "",
      `Learner's translation: "${attempt}"`,
    ]
      .filter(Boolean)
      .join("\n") +
      "\n\nGrade the learner's translation. Any translation that keeps the meaning and is natural English is correct, " +
      "even if it differs from the reference. Point out tense, preposition, collocation and word-choice problems. " +
      "Do not invent problems: if it is correct, return an empty issues list.",
    "medium",
  );
}
