"""Audit translated rows in gtav_tr.db for placeholder fidelity, English leaks, and naturalness."""

from __future__ import annotations

import sqlite3
from pathlib import Path

DB = Path(__file__).resolve().parent.parent / "data" / "gtav_tr.db"


def main() -> None:
    conn = sqlite3.connect(str(DB))
    total = conn.execute("SELECT COUNT(*) FROM translations").fetchone()[0]
    print(f"TOTAL TRANSLATIONS IN DB: {total:,}")

    print("\n--- BY DLC ---")
    for r in conn.execute("SELECT dlc_hint, COUNT(*) FROM translations GROUP BY dlc_hint ORDER BY dlc_hint"):
        print(f"  {r[0] or 'none':18s} : {r[1]:5d}")

    rows = conn.execute("SELECT text_norm, text_clean, text_tr, dlc_hint FROM translations").fetchall()

    missing_ph = []
    same_en = []
    empty_or_short = []
    for norm, en, tr, dlc in rows:
        if en.count("{...}") != tr.count("{...}") or en.count("[KEY]") != tr.count("[KEY]"):
            missing_ph.append((dlc, en, tr))
        if len(en) >= 18 and en.strip().lower() == tr.strip().lower():
            same_en.append((dlc, en, tr))
        if len(tr.strip()) < 2:
            empty_or_short.append((dlc, en, tr))

    print(f"\nQC CHECKS:")
    print(f"  Placeholder mismatch ({{...}} / [KEY]): {len(missing_ph)}")
    print(f"  Untranslated identical (len>=18):       {len(same_en)}")
    print(f"  Empty/too short:                        {len(empty_or_short)}")

    if missing_ph:
        print("\n--- SAMPLE PLACEHOLDER MISMATCHES (up to 10) ---")
        for dlc, en, tr in missing_ph[:10]:
            print(f"  [{dlc}] EN: {en}\n         TR: {tr}")

    if same_en:
        print("\n--- SAMPLE IDENTICAL EN==TR (up to 10) ---")
        for dlc, en, tr in same_en[:10]:
            print(f"  [{dlc}] {en}")

    print("\n--- RANDOM STORY DIALOGUE SAMPLES (Wave 3: mpSecurity, mpHeist) ---")
    for dlc in ("mpSecurity", "mpHeist"):
        print(f"\n[{dlc}]")
        sample = conn.execute(
            """
            SELECT e.gxt_name, t.text_clean, t.text_tr
            FROM translations t
            JOIN entries e ON e.text_norm = t.text_norm AND e.dlc_pack = t.dlc_hint
            WHERE t.dlc_hint = ? AND lower(e.gxt_name) != 'global.gxt2' AND length(t.text_clean) >= 35
            ORDER BY RANDOM()
            LIMIT 6
            """,
            (dlc,),
        ).fetchall()
        for gn, en, tr in sample:
            print(f"  ({gn}) EN: {en}")
            print(f"              TR: {tr}")

    conn.close()


if __name__ == "__main__":
    main()
