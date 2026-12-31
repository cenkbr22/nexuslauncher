"""Read-only parser and text normalizer for GTA V .gxt2 localization tables."""

from __future__ import annotations

import re
import struct
from dataclasses import dataclass

GXT2_MAGIC = b"2TXG"

# GTA V inline formatting / color / control tags
_NEWLINE_RE = re.compile(r"~n~", re.IGNORECASE)
_INPUT_RE = re.compile(r"~INPUT_[A-Z0-9_]+~")
_BLIP_RE = re.compile(r"~BLIP_[A-Z0-9_]+~")
_COLOR_STYLE_RE = re.compile(r"~(?:HC_[A-Z0-9_]+|HUD_COLOUR_[A-Z0-9_]+|[a-zA-Z]{1,3})~")
_PLACEHOLDER_RE = re.compile(r"~[a1]~")
_GENERIC_TILDE_RE = re.compile(r"~[^~\s]{1,32}~")
_WS_RE = re.compile(r"\s+")
_NON_ALNUM_RE = re.compile(r"[^a-z0-9\s']+")


@dataclass(slots=True)
class Gxt2Entry:
    hash_val: int
    hash_hex: str
    text_en: str
    text_clean: str
    text_norm: str
    has_placeholder: bool


def clean_gta_text(raw: str) -> str:
    """Convert raw GTA GXT2 markup into clean human-readable English."""
    s = raw.replace("\r\n", " ").replace("\r", " ").replace("\n", " ")
    s = _NEWLINE_RE.sub(" ", s)
    s = _INPUT_RE.sub("[KEY]", s)
    s = _BLIP_RE.sub("", s)
    s = _COLOR_STYLE_RE.sub("", s)
    # Keep ~a~ / ~1~ as {VAR} so translator preserves dynamic names/numbers
    s = _PLACEHOLDER_RE.sub("{...}", s)
    s = _GENERIC_TILDE_RE.sub("", s)
    s = _WS_RE.sub(" ", s).strip()
    return s


_TR_OCR_FOLD = str.maketrans({
    "ş": "s", "Ş": "s",
    "ğ": "g", "Ğ": "g",
    "ı": "i", "İ": "i",
    "ö": "o", "Ö": "o",
    "ü": "u", "Ü": "u",
    "ç": "c", "Ç": "c",
})


def normalize_for_matching(text: str) -> str:
    """Normalize English or OCR-captured text for fast fuzzy lookup."""
    s = text.translate(_TR_OCR_FOLD).lower()
    # Replace placeholders or OCR artifacts around dynamic tokens
    s = s.replace("{...}", " ")
    s = s.replace("[key]", " ")
    # Fix common OCR curly quotes / dashes
    s = s.replace("\u2019", "'").replace("\u2018", "'").replace("`", "'")
    s = s.replace("\u201c", '"').replace("\u201d", '"')
    s = s.replace("\u2014", " ").replace("\u2013", " ").replace("-", " ")
    s = _NON_ALNUM_RE.sub(" ", s)
    s = _WS_RE.sub(" ", s).strip()
    return s


# Common deterministic misreads produced by Turkish WinRT OCR on English GTA V outlines
_OCR_REPAIR_SUBS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"c\]"), "d"),
    (re.compile(r"\]"), "l"),
    (re.compile(r"\["), "i"),
    (re.compile(r"rr[ıi]"), "m"),
    (re.compile(r"rn"), "m"),
    (re.compile(r"vv|yw|yyw"), "w"),
    (re.compile(r"yvm|yvn"), "wn"),
    (re.compile(r"(?<=[a-z])0(?=[a-z])"), "o"),
    (re.compile(r"(?<=[a-z])1(?=[a-z])"), "l"),
    (re.compile(r"j(?=[aeiou])"), "j"),
    (re.compile(r"(?<=[a-z])j(?=[bcdfghklmnpqrstvwxz])"), "i"),
    (re.compile(r"(?<=[bcdfghklmnpqrstvwxz])j(?=[a-z])"), "i"),
)


def repair_ocr_text_for_matching(text: str) -> str:
    """Apply conservative repair rules to compensate for tr-TR WinRT OCR on English GTA subtitles."""
    s = text.translate(_TR_OCR_FOLD).lower()
    s = s.replace("\u2019", "'").replace("\u2018", "'").replace("`", "'")
    for pat, repl in _OCR_REPAIR_SUBS:
        s = pat.sub(repl, s)
    # Remove isolated single-char punctuation noise and normalize spaces
    s = s.replace("\u2014", " ").replace("\u2013", " ").replace("-", " ")
    s = _NON_ALNUM_RE.sub(" ", s)
    s = _WS_RE.sub(" ", s).strip()
    return s


def parse_gxt2(data: bytes) -> list[Gxt2Entry]:
    """Parse a GTA V .gxt2 binary payload into Gxt2Entry records."""
    if len(data) < 16 or data[:4] != GXT2_MAGIC:
        return []

    (count,) = struct.unpack_from("<I", data, 4)
    tdat_header_off = 8 + count * 8
    if tdat_header_off + 8 > len(data):
        return []

    if data[tdat_header_off:tdat_header_off + 4] != GXT2_MAGIC:
        return []

    tdat_data_start = tdat_header_off + 8

    raw_entries: list[tuple[int, int]] = []
    min_off = None
    for i in range(count):
        h, off = struct.unpack_from("<II", data, 8 + i * 8)
        raw_entries.append((h, off))
        if min_off is None or off < min_off:
            min_off = off

    # GTA V GXT2 normally stores absolute offsets (>= tdat_data_start).
    # Support relative offsets too just in case.
    base_off = 0 if (min_off is not None and min_off >= tdat_data_start) else tdat_data_start

    results: list[Gxt2Entry] = []
    n = len(data)
    for h, off in raw_entries:
        pos = base_off + off
        if pos < 0 or pos >= n:
            continue
        end = data.find(b"\x00", pos)
        if end < 0:
            end = n
        raw_str = data[pos:end].decode("utf-8", errors="replace")
        if not raw_str.strip():
            continue
        has_ph = bool(_PLACEHOLDER_RE.search(raw_str))
        clean = clean_gta_text(raw_str)
        if not clean:
            continue
        norm = normalize_for_matching(clean)
        results.append(
            Gxt2Entry(
                hash_val=h,
                hash_hex=f"0x{h:08X}",
                text_en=raw_str,
                text_clean=clean,
                text_norm=norm,
                has_placeholder=has_ph,
            )
        )
    return results


def classify_entry(gxt_name: str, text_clean: str, raw: str) -> str:
    """Roughly categorize a text entry as dialogue, objective, or ui."""
    name_l = gxt_name.lower()
    if any(k in name_l for k in ("aud", "dlg", "cut", "phone", "call", "conv", "sub")):
        return "dialogue"
    if "[KEY]" in text_clean or "~INPUT_" in raw or text_clean.startswith(("Go to ", "Deliver ", "Destroy ", "Eliminate ", "Steal ", "Collect ", "Protect ", "Return ", "Take ", "Lose ", "Wait ", "Meet ", "Enter ", "Exit ", "Find ", "Hack ", "Locate ", "Follow ", "Press ", "Hold ")):
        return "objective"
    word_count = len(text_clean.split())
    if word_count >= 5 and any(ch in text_clean for ch in (".", "?", "!", ",")):
        return "dialogue"
    if word_count >= 4:
        return "objective"
    return "ui"
