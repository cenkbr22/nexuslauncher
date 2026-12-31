"""SQLite database and fast fuzzy lookup engine for GTA V Enhanced Turkish subtitles."""

from __future__ import annotations

import sqlite3
import time
from dataclasses import dataclass
from pathlib import Path

from rapidfuzz import fuzz, process

from .gxt2_parser import normalize_for_matching, repair_ocr_text_for_matching

DEFAULT_DB_PATH = Path(__file__).resolve().parent.parent / "data" / "gtav_tr.db"

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dlc_pack TEXT NOT NULL,
    rpf_path TEXT NOT NULL,
    gxt_name TEXT NOT NULL,
    hash_hex TEXT NOT NULL,
    text_en TEXT NOT NULL,
    text_clean TEXT NOT NULL,
    text_norm TEXT NOT NULL,
    has_placeholder INTEGER NOT NULL DEFAULT 0,
    category TEXT NOT NULL DEFAULT 'ui',
    is_online INTEGER NOT NULL DEFAULT 0,
    text_tr TEXT,
    tr_source TEXT,
    updated_at REAL,
    UNIQUE(dlc_pack, gxt_name, hash_hex)
);

CREATE INDEX IF NOT EXISTS idx_entries_norm ON entries(text_norm);
CREATE INDEX IF NOT EXISTS idx_entries_dlc ON entries(dlc_pack);
CREATE INDEX IF NOT EXISTS idx_entries_online_cat ON entries(is_online, category);
CREATE INDEX IF NOT EXISTS idx_entries_tr ON entries(text_tr);

CREATE TABLE IF NOT EXISTS translations (
    text_norm TEXT PRIMARY KEY,
    text_clean TEXT NOT NULL,
    text_tr TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'ai_reviewed',
    dlc_hint TEXT,
    updated_at REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_translations_source ON translations(source);
"""


def get_connection(db_path: Path = DEFAULT_DB_PATH) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.executescript(SCHEMA_SQL)
    return conn


def upsert_translation(
    conn: sqlite3.Connection,
    text_clean: str,
    text_tr: str,
    source: str = "ai_reviewed",
    dlc_hint: str | None = None,
) -> None:
    norm = normalize_for_matching(text_clean)
    if not norm:
        return
    now = time.time()
    conn.execute(
        """
        INSERT INTO translations (text_norm, text_clean, text_tr, source, dlc_hint, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(text_norm) DO UPDATE SET
            text_tr = excluded.text_tr,
            source = excluded.source,
            dlc_hint = COALESCE(excluded.dlc_hint, translations.dlc_hint),
            updated_at = excluded.updated_at
        """,
        (norm, text_clean, text_tr, source, dlc_hint, now),
    )
    conn.execute(
        """
        UPDATE entries
        SET text_tr = ?, tr_source = ?, updated_at = ?
        WHERE text_norm = ?
        """,
        (text_tr, source, now, norm),
    )


@dataclass(slots=True)
class MatchResult:
    matched_en: str
    text_tr: str | None
    score: float
    dlc_pack: str
    source: str


class SubtitleMatcher:
    """In-memory fast matcher combining exact lookup + length-bucketed RapidFuzz."""

    def __init__(self, db_path: Path = DEFAULT_DB_PATH) -> None:
        self.db_path = db_path
        # norm -> (text_clean, text_tr, dlc_pack, source)
        self.exact: dict[str, tuple[str, str | None, str, str]] = {}
        # Length buckets (len // 10) -> list of norm strings for fast fuzzy search
        self.buckets: dict[int, list[str]] = {}
        self.translated_count = 0
        self.total_unique = 0
        self.reload()

    def reload(self) -> None:
        self.exact.clear()
        self.buckets.clear()
        conn = get_connection(self.db_path)
        try:
            # First load all unique extracted English entries (prefer Online & translated)
            cur = conn.execute(
                """
                SELECT text_norm, text_clean, text_tr, dlc_pack, COALESCE(tr_source, 'untranslated')
                FROM entries
                WHERE length(text_norm) >= 4
                ORDER BY (text_tr IS NOT NULL) DESC, is_online DESC, id DESC
                """
            )
            for norm, clean, tr, dlc, src in cur:
                if norm not in self.exact:
                    self.exact[norm] = (clean, tr, dlc, src)

            # Overlay direct translations table (always highest priority)
            cur2 = conn.execute(
                "SELECT text_norm, text_clean, text_tr, COALESCE(dlc_hint, 'custom'), source FROM translations"
            )
            for norm, clean, tr, dlc, src in cur2:
                prev = self.exact.get(norm)
                dlc_use = prev[2] if prev else dlc
                self.exact[norm] = (clean, tr, dlc_use, src)
        finally:
            conn.close()

        self.total_unique = len(self.exact)
        self.translated_count = sum(1 for v in self.exact.values() if v[1])
        for norm in self.exact:
            b = len(norm) // 12
            self.buckets.setdefault(b, []).append(norm)

    def add_live_translation(self, text_clean: str, text_tr: str, source: str = "live_cache") -> None:
        norm = normalize_for_matching(text_clean)
        if not norm:
            return
        conn = get_connection(self.db_path)
        try:
            upsert_translation(conn, text_clean, text_tr, source=source)
            conn.commit()
        finally:
            conn.close()
        prev = self.exact.get(norm)
        dlc = prev[2] if prev else "live"
        is_new_bucket = norm not in self.exact
        was_translated = bool(prev and prev[1])
        self.exact[norm] = (text_clean, text_tr, dlc, source)
        if is_new_bucket:
            self.buckets.setdefault(len(norm) // 12, []).append(norm)
            self.total_unique += 1
        if not was_translated:
            self.translated_count += 1

    def match(self, ocr_text: str, min_score: float = 70.0) -> MatchResult | None:
        norm_raw = normalize_for_matching(ocr_text)
        norm_rep = repair_ocr_text_for_matching(ocr_text)
        if len(norm_raw) < 4 and len(norm_rep) < 4:
            return None

        # Short OCR fragments need a stricter score to prevent false jumps to unrelated DLC lines
        eff_min = max(min_score, 78.0) if len(norm_raw) < 24 else min_score

        # 1. Instant exact hit (<0.1ms) on raw or repaired OCR
        for cand in (norm_raw, norm_rep):
            hit = self.exact.get(cand)
            if hit is not None:
                return MatchResult(
                    matched_en=hit[0],
                    text_tr=hit[1],
                    score=100.0,
                    dlc_pack=hit[2],
                    source=hit[3],
                )

        # Build candidate pool from neighboring length buckets (very fast)
        norm = norm_rep if len(norm_rep) >= 4 else norm_raw
        b = len(norm) // 12
        candidates: list[str] = []
        for delta in (-2, -1, 0, 1, 2):
            bucket = self.buckets.get(b + delta)
            if bucket:
                candidates.extend(bucket)

        if not candidates:
            return None

        def _pick_best(query: str, pool: list[str], scorer, cutoff: float) -> tuple[str, float] | None:
            # Fetch top-4 so a translated entry beats a near-tied untranslated duplicate
            hits = process.extract(query, pool, scorer=scorer, score_cutoff=cutoff, limit=4)
            if not hits:
                return None
            top_score = float(hits[0][1])
            for cand_norm, sc, _ in hits:
                if self.exact[cand_norm][1] and float(sc) >= top_score - 3.5:
                    return cand_norm, float(sc)
            return hits[0][0], top_score

        # 2. Primary fuzzy match (try repaired OCR first, then raw if repaired missed)
        best = _pick_best(norm_rep, candidates, fuzz.ratio, eff_min)
        if best is None and norm_raw != norm_rep:
            best = _pick_best(norm_raw, candidates, fuzz.ratio, eff_min)

        # 3. Token-sort fallback when words split or reorder slightly
        if best is None:
            best = _pick_best(norm_rep, candidates, fuzz.token_sort_ratio, max(eff_min, 76.0))

        # 4. Partial match for 1-line captures of 2-line subtitles or clipped edges
        if best is None and len(norm_rep) >= 20:
            partial_candidates: list[str] = []
            min_len = int(len(norm_rep) * 0.85)
            max_len = int(len(norm_rep) * 2.4) + 14
            for delta in range(-1, 6):
                bucket = self.buckets.get(b + delta)
                if bucket:
                    for cand in bucket:
                        if min_len <= len(cand) <= max_len:
                            partial_candidates.append(cand)
            if partial_candidates:
                best = _pick_best(norm_rep, partial_candidates, fuzz.partial_ratio, 84.0)

        if best is None:
            return None

        matched_norm, score = best
        rec = self.exact[matched_norm]
        return MatchResult(
            matched_en=rec[0],
            text_tr=rec[1],
            score=float(score),
            dlc_pack=rec[2],
            source=rec[3],
        )
