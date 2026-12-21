/**
 * Đồng bộ nội dung tĩnh (data/content) lên D1.
 *
 *   npm run sync:local    # D1 trên máy (dùng với `npm run dev`)
 *   npm run sync:remote   # D1 thật trên Cloudflare
 *   npm run sync:sql      # chỉ sinh file SQL để xem, không chạy
 *
 * Quy tắc:
 * - Mỗi thư mục (vocabulary/, expressions/, drills/) gộp mọi file *.csv. Khóa so khớp:
 *   word / phrase / source_vi (không phân biệt hoa thường, gộp khoảng trắng).
 * - Trùng khóa giữa các file: giữ dòng có nhiều thông tin hơn, ô trống bù từ dòng kia.
 * - Dòng seed không còn trong CSV -> is_active = 0 (ẩn, giữ tiến độ học).
 * - Dòng source = 'user' (thêm qua /add) không bao giờ bị ghi đè.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseCsv } from "csv-parse/sync";
import { parse as parseYaml } from "yaml";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONTENT = join(ROOT, "data", "content");
const OUT_FILE = join(ROOT, "data", "build", "sync.sql");
const DB_NAME = "nabot";

type Row = Record<string, string> & { _file: string };

interface Spec {
  folder: string;
  table: string;
  keyColumn: string; // cột khóa trong CSV
  keyField: string; // cột khóa trong bảng
  textFields: string[];
  intFields?: Record<string, number>; // cột số + mặc định
}

const SPECS: Spec[] = [
  {
    folder: "vocabulary",
    table: "vocabulary",
    keyColumn: "word",
    keyField: "word_key",
    textFields: ["word", "ipa", "pos", "meaning_vi", "usage_note", "example_en", "example_vi", "category"],
  },
  {
    folder: "expressions",
    table: "expressions",
    keyColumn: "phrase",
    keyField: "phrase_key",
    textFields: ["phrase", "kind", "tone", "meaning_vi", "usage_note", "example_en", "example_vi", "category"],
  },
  {
    folder: "drills",
    table: "translation_drills",
    keyColumn: "source_vi",
    keyField: "source_key",
    textFields: ["source_vi", "sample_en", "alt_en", "key_hint", "category"],
    intFields: { level: 1 },
  },
];

/** Cột bot có thể tự điền vào D1; CSV để trống thì giữ giá trị đang có. */
const ENRICHABLE = new Set(["ipa", "usage_note", "example_en", "example_vi"]);

const warnings: string[] = [];

export function normalizeKey(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 255);
}

function sql(value: string | number | null): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  return "'" + value.replace(/\u0000/g, "").replace(/'/g, "''") + "'";
}

function filled(row: Row): number {
  return Object.entries(row).filter(([k, v]) => k !== "_file" && v.trim() !== "").length;
}

function loadRows(spec: Spec): Map<string, Row> {
  const merged = new Map<string, Row>();
  const dir = join(CONTENT, spec.folder);
  const files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".csv")).sort();
  for (const file of files) {
    const records = parseCsv(readFileSync(join(dir, file)), {
      columns: (header: string[]) => header.map((h) => h.trim()),
      bom: true,
      skip_empty_lines: true,
      relax_column_count: true,
      trim: true,
    }) as Record<string, string>[];
    for (const rec of records) {
      const row = { ...rec, _file: file } as Row;
      for (const k of Object.keys(row)) row[k] = (row[k] ?? "").trim();
      const rawKey = row[spec.keyColumn];
      if (!rawKey) continue;
      const key = normalizeKey(rawKey);
      const old = merged.get(key);
      if (!old) {
        merged.set(key, row);
        continue;
      }
      const [winner, other] = filled(row) > filled(old) ? [row, old] : [old, row];
      for (const [k, v] of Object.entries(other)) if (!winner[k]) winner[k] = v;
      merged.set(key, winner);
      warnings.push(`Trùng '${rawKey}' (${old._file} và ${file}): đã gộp, ưu tiên ${winner._file}`);
    }
  }
  return merged;
}

interface TopicDef {
  key: string;
  name?: string;
  name_vi?: string;
  description?: string;
  topics?: TopicDef[]; // chủ đề con (chỉ ở cấp nhóm)
}

function buildSql(runId: string): { sql: string; summary: string[] } {
  const out: string[] = [];
  const summary: string[] = [];
  const now = sql(runId);

  // ---- chủ đề: nhóm trước, chủ đề con sau (parent_id trỏ về nhóm)
  const topicsDoc = parseYaml(readFileSync(join(CONTENT, "topics.yaml"), "utf8")) as { groups?: TopicDef[] };
  const groups = topicsDoc.groups ?? [];
  const flat: { t: TopicDef; parent: string | null }[] = [];
  for (const g of groups) {
    flat.push({ t: g, parent: null });
    for (const c of g.topics ?? []) flat.push({ t: c, parent: g.key });
  }
  const topicKeys = new Set<string>();
  flat.forEach(({ t, parent }, i) => {
    if (topicKeys.has(t.key)) warnings.push(`topics.yaml: trùng key '${t.key}'`);
    topicKeys.add(t.key);
    const parentId = parent ? `(SELECT id FROM topics WHERE key = ${sql(parent)})` : "NULL";
    out.push(
      `INSERT INTO topics (key, name, name_vi, description, sort_order, parent_id, is_active, sync_run) VALUES (` +
        [sql(t.key), sql(t.name ?? t.key), sql(t.name_vi ?? ""), sql(t.description ?? ""), sql(i), parentId, "1", now].join(", ") +
        `) ON CONFLICT(key) DO UPDATE SET name = excluded.name, name_vi = excluded.name_vi, ` +
        `description = excluded.description, sort_order = excluded.sort_order, parent_id = excluded.parent_id, ` +
        `is_active = 1, sync_run = excluded.sync_run;`,
    );
  });
  out.push(`UPDATE topics SET is_active = 0 WHERE sync_run IS NOT ${now};`);
  summary.push(`Chủ đề: ${groups.length} nhóm, ${flat.length - groups.length} chủ đề con`);

  // ---- nội dung
  for (const spec of SPECS) {
    const rows = loadRows(spec);
    const intCols = Object.keys(spec.intFields ?? {});
    const cols = ["topic_id", spec.keyField, ...spec.textFields, ...intCols, "source", "source_file", "is_active", "sync_run"];
    const updateCols = cols.filter((c) => c !== spec.keyField && c !== "source");
    for (const [key, row] of rows) {
      const topicKey = row.topic ?? "";
      if (topicKey && !topicKeys.has(topicKey)) {
        warnings.push(`${row._file}: chủ đề '${topicKey}' không có trong topics.yaml ('${row[spec.keyColumn]}')`);
      }
      const intValues = intCols.map((c) => {
        const raw = row[c] ?? "";
        const n = raw === "" ? spec.intFields![c] : Number.parseInt(raw, 10);
        if (Number.isNaN(n)) {
          warnings.push(`${row._file}: '${c}' không phải số: '${raw}'`);
          return spec.intFields![c];
        }
        return n;
      });
      const values = [
        topicKey ? `(SELECT id FROM topics WHERE key = ${sql(topicKey)})` : "NULL",
        sql(key),
        ...spec.textFields.map((f) => sql(row[f] ?? "")),
        ...intValues.map((n) => sql(n)),
        sql("seed"),
        sql(row._file),
        "1",
        now,
      ];
      out.push(
        `INSERT INTO ${spec.table} (${cols.join(", ")}) VALUES (${values.join(", ")}) ` +
          `ON CONFLICT(${spec.keyField}) DO UPDATE SET ` +
          updateCols
            .map((c) =>
              // Ô trống trong CSV không xóa nội dung bot đã tự điền (vd câu ví dụ do Claude tạo).
              ENRICHABLE.has(c)
                ? `${c} = CASE WHEN excluded.${c} <> '' THEN excluded.${c} ELSE ${spec.table}.${c} END`
                : `${c} = excluded.${c}`,
            )
            .join(", ") +
          `, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE ${spec.table}.source = 'seed';`,
      );
    }
    out.push(
      `UPDATE ${spec.table} SET is_active = 0 WHERE source = 'seed' AND is_active = 1 AND sync_run IS NOT ${now};`,
    );
    summary.push(`${spec.folder}: ${rows.size} mục trong CSV`);
  }
  return { sql: out.join("\n") + "\n", summary };
}

function main(): number {
  const args = process.argv.slice(2);
  const target = args.includes("--remote") ? "--remote" : args.includes("--local") ? "--local" : null;
  const sqlOnly = args.includes("--sql-only") || target === null;

  const runId = new Date().toISOString();
  const { sql: script, summary } = buildSql(runId);
  mkdirSync(dirname(OUT_FILE), { recursive: true });
  writeFileSync(OUT_FILE, script, "utf8");

  summary.forEach((s) => console.log(s));
  if (warnings.length) {
    console.log(`Cảnh báo (${warnings.length}):`);
    warnings.slice(0, 30).forEach((w) => console.log("  - " + w));
    if (warnings.length > 30) console.log(`  ... và ${warnings.length - 30} cảnh báo khác`);
  }
  console.log(`\nĐã sinh SQL: ${OUT_FILE}`);
  if (sqlOnly) return 0;

  console.log(`Đang chạy trên D1 (${target})...`);
  const res = spawnSync("npx", ["wrangler", "d1", "execute", DB_NAME, target!, "--file", OUT_FILE, "--yes"], {
    cwd: ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  return res.status ?? 1;
}

process.exit(main());
