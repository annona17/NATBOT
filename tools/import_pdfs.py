"""Tách 2 file PDF tài liệu thành CSV nội dung cho bot.

Chạy:  .venv\\Scripts\\python tools\\import_pdfs.py
Kết quả (ghi đè):
    data/content/vocabulary/toeic_600.csv
    data/content/drills/phrases_1000.csv

Lưu ý: PDF bị ngắt dòng lộn xộn nên việc tách dựa trên heuristic. Sau khi chạy,
nên mở CSV ra xem lại; các dòng đáng ngờ được in ra màn hình để kiểm tra.
Nếu bạn đã sửa tay các file CSV này thì đừng chạy lại script (sẽ bị ghi đè),
hoặc đổi tên file đã sửa trước.
"""
from __future__ import annotations

import argparse
import csv
import re
import sys
import unicodedata
from pathlib import Path

from pypdf import PdfReader

ROOT = Path(__file__).resolve().parents[1]
CONTENT = ROOT / "data" / "content"

DEFAULT_TOEIC_PDF = ROOT / "tu-vung-toeic-11102026-v1-elsa-speak.pdf"
DEFAULT_PHRASES_PDF = ROOT / "1000 cụm từ tiếng Anh thông dụng nhất 1.pdf"

VOCAB_FIELDS = ["topic", "word", "ipa", "pos", "meaning_vi", "usage_note",
                "example_en", "example_vi", "category"]
DRILL_FIELDS = ["topic", "source_vi", "sample_en", "alt_en", "key_hint", "category"]

# Nhóm TOEIC (tiếng Anh, viết thường) -> topic key trong topics.yaml.
# Nhóm không có trong bảng sẽ rơi vào DEFAULT_VOCAB_TOPIC.
TOEIC_CATEGORY_TOPIC = {
    "contracts": "workplace_tech",
    "business planning": "workplace_tech",
    "computers": "workplace_tech",
    "office technology": "workplace_tech",
    "office procedures": "workplace_tech",
    "electronics": "workplace_tech",
    "job advertising and recruiting": "workplace_tech",
    "hiring and training": "workplace_tech",
    "salaries and benefits": "workplace_tech",
    "promotions, pensions and awards": "workplace_tech",
    "quality control": "workplace_tech",
    "product development": "workplace_tech",
    "renting and leasing": "workplace_tech",
    "accounting": "workplace_tech",
    "investments": "workplace_tech",
    "taxes": "workplace_tech",
    "financial statements": "workplace_tech",
    "property and departments": "workplace_tech",
    "board meetings and committees": "meetings_communication",
    "conferences": "meetings_communication",
    "correspondences": "meetings_communication",
    "correspondence": "meetings_communication",
    "applying and interviewing": "meetings_communication",
    "marketing": "meetings_communication",
    "warranties": "meetings_communication",
    "inventory": "workplace_tech",
    "banking": "everyday_travel",
    "shopping": "everyday_travel",
    "ordering supplies": "everyday_travel",
    "shipping": "everyday_travel",
    "invoices": "everyday_travel",
    "selecting a restaurant": "everyday_travel",
    "eating out": "everyday_travel",
    "ordering lunch": "everyday_travel",
    "cooking as a career": "everyday_travel",
    "events": "everyday_travel",
    "general travel": "everyday_travel",
    "airlines": "everyday_travel",
    "trains": "everyday_travel",
    "hotels": "everyday_travel",
    "car rentals": "everyday_travel",
    "movies": "everyday_travel",
    "theater": "everyday_travel",
    "music": "everyday_travel",
    "museums": "everyday_travel",
    "media": "everyday_travel",
    "doctor's office": "everyday_travel",
    "dentist's office": "everyday_travel",
    "health insurance": "everyday_travel",
    "hospitals": "everyday_travel",
    "pharmacy": "everyday_travel",
    "career": "workplace_tech",
    "emotion": "everyday_travel",
    "politics": "everyday_travel",
    "traffic": "everyday_travel",
}
DEFAULT_VOCAB_TOPIC = "everyday_travel"

# Mục trong file 1000 cụm từ (số La Mã) -> topic key.
PHRASE_SECTION_TOPIC = {
    "I": "idioms_expressions",       # Những thành ngữ thông dụng
    "II": "meetings_communication",  # Chào hỏi
    "III": "everyday_travel",        # Du lịch – phương hướng
    "IV": "everyday_travel",         # Con số – tiền bạc
    "V": "everyday_travel",          # Địa điểm
    "VI": "meetings_communication",  # Điện thoại – internet – thư
    "VII": "everyday_travel",        # Thời gian & ngày tháng
    "VIII": "everyday_travel",       # Chỗ ăn ở
    "IX": "everyday_travel",         # Ăn
    "X": "meetings_communication",   # Kết bạn
    "XI": "everyday_travel",         # Giải trí
    "XII": "everyday_travel",        # Mua sắm
    "XIII": "meetings_communication",  # Khó khăn giao tiếp
    "XIV": "everyday_travel",        # Khẩn cấp & sức khỏe
    "XV": "meetings_communication",  # Câu hỏi thông thường
    "XVI": "workplace_tech",         # Việc làm
    "XVII": "everyday_travel",       # Thời tiết
}


def pdf_text(path: Path) -> str:
    reader = PdfReader(str(path))
    return "\n".join((page.extract_text() or "") for page in reader.pages)


def squash(s: str) -> str:
    return re.sub(r"\s+", " ", s).strip()


def has_vietnamese(token: str) -> bool:
    """True nếu token có chữ cái ngoài ASCII (dấu tiếng Việt)."""
    for ch in token:
        if ch.isalpha() and ord(ch) > 127:
            return True
    return False


# ---------------------------------------------------------------- TOEIC 600

POS = r"(?:n|v|adj|adv|prep|conj|pron|phr\s?v)"
# Mốc nhận diện 1 mục: "(loại từ) /phiên âm/". Từ vựng nằm ngay trước mốc.
ANCHOR_RE = re.compile(r"\((?P<pos>" + POS + r"(?:\s*,\s*" + POS + r")*)\)\s*/(?P<ipa>[^/]{1,80})/")
TABLE_HEADER = "Từ vựng Phiên âm Dịch nghĩa"
PRIVATE_USE_RE = re.compile("[-]")  # ký tự font riêng trong PDF (vd. thay cho dấu ngoặc)
HEADER_EN_RE = re.compile(r"([A-Z][A-Za-z ,'’&]*[A-Za-z])\)?\s*$")


def _split_word(pre: str) -> tuple[str, str]:
    """pre = phần nghĩa của mục trước + từ của mục này. Trả về (nghĩa_trước, từ).

    Mỗi mục bắt đầu ở đầu dòng; từ tiếng Anh có thể bị ngắt sang nhiều dòng.
    Chọn đầu dòng muộn nhất mà từ đó đến mốc không có chữ có dấu và bắt đầu bằng chữ hoa.
    """
    lines = pre.split("\n")
    for k in range(len(lines) - 1, -1, -1):
        seg = "\n".join(lines[k:])
        if has_vietnamese(seg):
            break
        if lines[k].strip()[:1].isupper():
            return "\n".join(lines[:k]), squash(seg)
    return pre, ""


def _clean_meaning(raw: str) -> str:
    lines = [ln for ln in raw.split("\n")]
    out = []
    for i, ln in enumerate(lines):
        if TABLE_HEADER in squash(ln):
            if out:
                out.pop()  # dòng trước là tiêu đề nhóm
            continue
        if re.search(r"Tổng hợp \d+ từ vựng TOEIC", ln):
            continue
        out.append(ln)
    return squash(" ".join(out))


def parse_toeic(text: str) -> list[dict]:
    text = text.replace(" ", " ")
    # Tiêu đề nhóm = dòng ngay trước "Từ vựng Phiên âm Dịch nghĩa".
    headers: list[tuple[int, str]] = []
    offset = 0
    lines = text.split("\n")
    prev_line = ""
    for ln in lines:
        if TABLE_HEADER in squash(ln):
            m = HEADER_EN_RE.search(PRIVATE_USE_RE.sub(" ", prev_line).strip())
            headers.append((offset, m.group(1).strip() if m else squash(prev_line)))
        prev_line = ln
        offset += len(ln) + 1

    anchors = list(ANCHOR_RE.finditer(text))
    raw_rows: list[dict] = []
    prev_end = 0
    for a in anchors:
        meaning_prev, word = _split_word(text[prev_end:a.start()])
        if raw_rows:
            raw_rows[-1]["meaning_vi"] = _clean_meaning(meaning_prev)
        category = ""
        for pos, cat in headers:
            if pos <= a.start():
                category = cat
            else:
                break
        raw_rows.append({
            "word": word,
            "ipa": "/" + squash(a.group("ipa")) + "/",
            "pos": squash(a.group("pos")),
            "meaning_vi": "",
            "category": category,
        })
        prev_end = a.end()
    if raw_rows:
        raw_rows[-1]["meaning_vi"] = _clean_meaning(text[prev_end:])

    rows: list[dict] = []
    seen: set[str] = set()
    missing = sum(1 for r in raw_rows if not r["word"])
    if missing:
        print(f"Cảnh báo: {missing} mục không tách được từ vựng (bị bỏ qua)")
    for r in raw_rows:
        key = r["word"].lower()
        if not r["word"] or key in seen:
            continue
        seen.add(key)
        rows.append({
            "topic": TOEIC_CATEGORY_TOPIC.get(r["category"].lower(), DEFAULT_VOCAB_TOPIC),
            "word": r["word"],
            "ipa": r["ipa"],
            "pos": r["pos"],
            "meaning_vi": r["meaning_vi"],
            "usage_note": "",
            "example_en": "",
            "example_vi": "",
            "category": r["category"],
        })
    return rows


# ---------------------------------------------------------- 1000 phrases

PAGE_HEADER_RE = re.compile(r"1000 CỤM TỪ THÔNG DỤNG NHẤT\s*TÀI LIỆU SƯU TẦM\s*–\s*\S+\s*TRANG \d+")
SECTION_RE = re.compile(r"\b(?P<num>[IVX]+)\. (?P<title>[A-ZÀ-Ỹ][A-ZÀ-Ỹ &–\-]+?)(?=\s+[A-ZÀ-Ỹ][a-zà-ỹ]|\s*$)")


def split_vn_en(chunk: str) -> tuple[str, str]:
    """Tách 1 câu (đã có dấu kết thúc) thành phần Việt và phần Anh.

    Phần Anh = đoạn đuôi dài nhất không có chữ có dấu, bắt đầu bằng chữ hoa.
    """
    tokens = chunk.split()
    if not tokens:
        return "", ""
    if not any(has_vietnamese(t) for t in tokens):
        return "", chunk
    i = len(tokens)
    while i > 0 and not has_vietnamese(tokens[i - 1]):
        i -= 1
    # Tìm vị trí bắt đầu chữ hoa trong đoạn đuôi không dấu.
    tail = tokens[i:]
    start = None
    for j, t in enumerate(tail):
        if t[:1].isupper() or t[:1] in "\"'":
            start = j
            break
    if start is None or len(tail) - start < 2:
        return chunk, ""
    vn = " ".join(tokens[:i] + tail[:start])
    en = " ".join(tail[start:])
    return vn, en


def parse_phrases(text: str) -> list[dict]:
    text = PAGE_HEADER_RE.sub(" ", text)
    # Bỏ mục lục: lấy từ lần xuất hiện thứ 2 của "I. NHỮNG THÀNH NGỮ".
    marker = "I. NHỮNG THÀNH NGỮ THÔNG DỤNG"
    first = text.find(marker)
    second = text.find(marker, first + 1)
    if second != -1:
        text = text[second:]
    text = squash(text)

    # Chia theo mục.
    sections: list[tuple[str, str]] = []
    matches = [m for m in SECTION_RE.finditer(text) if m.group("num") in PHRASE_SECTION_TOPIC]
    for k, m in enumerate(matches):
        end = matches[k + 1].start() if k + 1 < len(matches) else len(text)
        sections.append((m.group("num"), text[m.end():end]))

    rows: list[dict] = []
    seen: set[str] = set()
    for num, body in sections:
        title_cat = num
        chunks = re.findall(r"[^.?!]+[.?!]+|[^.?!]+$", body)
        pending_vn = ""
        last: dict | None = None
        for raw in chunks:
            chunk = raw.strip()
            if not chunk or chunk in {".", "?", "!"}:
                continue
            vn, en = split_vn_en(chunk)
            if vn:
                pending_vn = (pending_vn + " " + vn).strip()
            if en:
                if pending_vn:
                    last = {"source_vi": pending_vn, "sample_en": en}
                    pending_vn = ""
                    key = last["source_vi"].lower()
                    if key not in seen:
                        seen.add(key)
                        rows.append({
                            "topic": PHRASE_SECTION_TOPIC[num],
                            "source_vi": last["source_vi"],
                            "sample_en": last["sample_en"],
                            "alt_en": "",
                            "key_hint": "",
                            "category": f"phrases_{title_cat}",
                        })
                elif rows:
                    rows[-1]["sample_en"] = (rows[-1]["sample_en"] + " " + en).strip()
    return rows


# ------------------------------------------------------------------ main

def suspicious_vocab(r: dict) -> bool:
    return (len(r["word"]) > 40 or not r["meaning_vi"] or len(r["meaning_vi"]) > 120
            or not has_vietnamese(r["meaning_vi"]))


def suspicious_drill(r: dict) -> bool:
    return (len(r["source_vi"]) > 160 or len(r["sample_en"]) > 160
            or has_vietnamese(r["sample_en"]))


def write_csv(path: Path, fields: list[str], rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    # utf-8-sig để Excel mở đúng tiếng Việt.
    with path.open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fields)
        w.writeheader()
        w.writerows(rows)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--toeic", type=Path, default=DEFAULT_TOEIC_PDF)
    ap.add_argument("--phrases", type=Path, default=DEFAULT_PHRASES_PDF)
    args = ap.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")

    vocab = parse_toeic(pdf_text(args.toeic))
    drills = parse_phrases(pdf_text(args.phrases))

    write_csv(CONTENT / "vocabulary" / "toeic_600.csv", VOCAB_FIELDS, vocab)
    write_csv(CONTENT / "drills" / "phrases_1000.csv", DRILL_FIELDS, drills)

    cats: dict[str, int] = {}
    for r in vocab:
        cats[r["category"]] = cats.get(r["category"], 0) + 1
    print(f"Từ vựng TOEIC: {len(vocab)} từ, {len(cats)} nhóm")
    for c, n in cats.items():
        mapped = TOEIC_CATEGORY_TOPIC.get(c.lower())
        print(f"  {c or '(không rõ)'}: {n}" + ("" if mapped else "   <- chưa map, dùng " + DEFAULT_VOCAB_TOPIC))
    print(f"Câu luyện dịch: {len(drills)} câu")

    bad_v = [r for r in vocab if suspicious_vocab(r)]
    bad_d = [r for r in drills if suspicious_drill(r)]
    print(f"\nDòng từ vựng đáng ngờ: {len(bad_v)}")
    for r in bad_v[:30]:
        print("  ", r["word"], "|", r["meaning_vi"][:80])
    print(f"Dòng câu dịch đáng ngờ: {len(bad_d)}")
    for r in bad_d[:30]:
        print("  ", r["source_vi"][:70], "|", r["sample_en"][:70])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
