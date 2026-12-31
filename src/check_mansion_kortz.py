"""Check exact translation coverage for Michael's Mansion (mp2025_02) and Kortz Center (mp2026_01)."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from src.clean_stats import is_real_human_text

DB = Path(__file__).resolve().parent.parent / "data" / "gtav_tr.db"


def main() -> None:
    conn = sqlite3.connect(str(DB))
    print("TOTAL TRANSLATIONS:", conn.execute("SELECT COUNT(*) FROM translations").fetchone()[0])

    print("\n--- mp2025_02 (Michael Mansion) & mp2026_01 (Kortz Center) GXT2 COVERAGE ---")
    for dlc, gn, rows, tr_rows, uniq, tr_uniq in conn.execute(
        """
        SELECT dlc_pack, gxt_name,
               COUNT(*),
               SUM(CASE WHEN text_tr IS NOT NULL THEN 1 ELSE 0 END),
               COUNT(DISTINCT text_norm),
               COUNT(DISTINCT CASE WHEN text_tr IS NOT NULL THEN text_norm END)
        FROM entries
        WHERE dlc_pack LIKE '%2025_02%' OR dlc_pack LIKE '%2026_01%'
        GROUP BY dlc_pack, gxt_name
        ORDER BY dlc_pack, gxt_name
        """
    ):
        # Count remaining human-readable lines
        rem_human = 0
        seen = set()
        for clean, norm, tr in conn.execute(
            "SELECT text_clean, text_norm, text_tr FROM entries WHERE dlc_pack=? AND gxt_name=?",
            (dlc, gn),
        ):
            if tr is not None or norm in seen:
                continue
            seen.add(norm)
            if is_real_human_text(clean):
                rem_human += 1
        print(f"  {dlc:12s} {gn:16s} uniq={uniq:4d} tr_uniq={tr_uniq:4d} rem_human={rem_human:4d}")

    print("\n--- UNTRANSLATED MENTIONS ACROSS ALL DLCS ---")
    for kw in ("michael", "mansion", "kortz", "de santa", "safehouse", "angelis", "amanda", "jimmy", "faber"):
        cnt = conn.execute(
            "SELECT COUNT(DISTINCT text_norm) FROM entries WHERE lower(text_clean) LIKE ? AND text_tr IS NULL",
            (f"%{kw}%",),
        ).fetchone()[0]
        dlcs = [
            r[0]
            for r in conn.execute(
                "SELECT DISTINCT dlc_pack FROM entries WHERE lower(text_clean) LIKE ? AND text_tr IS NULL LIMIT 10",
                (f"%{kw}%",),
            )
        ]
        print(f"  kw={kw:10s} untranslated_uniq={cnt:4d}  dlcs={dlcs}")

    print("\n--- CHECK update2 / patch GXT2 PACKS FOR 2025_02 / 2026_01 ---")
    for r in conn.execute(
        "SELECT DISTINCT dlc_pack, gxt_name FROM entries WHERE lower(gxt_name) LIKE '%25%' OR lower(gxt_name) LIKE '%26%' OR lower(gxt_name) LIKE '%xm5%' ORDER BY dlc_pack, gxt_name"
    ):
        print(" ", r)

    print("\n--- SAMPLE UNTRANSLATED IN mp2025_02/global.gxt2 (non-car-part) ---")
    c = 0
    for (clean,) in conn.execute(
        "SELECT DISTINCT text_clean FROM entries WHERE dlc_pack='mp2025_02' AND gxt_name='global.gxt2' AND text_tr IS NULL ORDER BY length(text_clean) DESC LIMIT 25"
    ):
        if is_real_human_text(clean):
            print("  [25_02]", clean[:115])
            c += 1

    print("\n--- SAMPLE UNTRANSLATED IN mp2026_01/global.gxt2 ---")
    for (clean,) in conn.execute(
        "SELECT DISTINCT text_clean FROM entries WHERE dlc_pack='mp2026_01' AND gxt_name='global.gxt2' AND text_tr IS NULL ORDER BY length(text_clean) DESC LIMIT 25"
    ):
        if is_real_human_text(clean):
            print("  [26_01]", clean[:115])

    conn.close()


if __name__ == "__main__":
    main()
