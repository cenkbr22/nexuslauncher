"""Inspect extracted GTA V Enhanced text database statistics."""

from __future__ import annotations

import sqlite3
from pathlib import Path

DB = Path(__file__).resolve().parent.parent / "data" / "gtav_tr.db"


def main() -> None:
    conn = sqlite3.connect(str(DB))
    print("TOTAL_ROWS:", conn.execute("SELECT COUNT(*) FROM entries").fetchone()[0])
    print("UNIQUE_NORM:", conn.execute("SELECT COUNT(DISTINCT text_norm) FROM entries").fetchone()[0])
    print("ONLINE_UNIQUE:", conn.execute("SELECT COUNT(DISTINCT text_norm) FROM entries WHERE is_online=1").fetchone()[0])
    print("TRANSLATED_UNIQUE:", conn.execute("SELECT COUNT(DISTINCT text_norm) FROM entries WHERE text_tr IS NOT NULL").fetchone()[0])

    print("\n--- BY ONLINE & CATEGORY ---")
    for row in conn.execute(
        "SELECT is_online, category, COUNT(*) as rows, COUNT(DISTINCT text_norm) as uniq "
        "FROM entries GROUP BY is_online, category ORDER BY is_online DESC, uniq DESC"
    ):
        print(f"  online={row[0]}  cat={row[1]:10s}  rows={row[2]:7d}  uniq={row[3]:7d}")

    print("\n--- ONLINE DLCS (unique dialogue + objective) ---")
    for row in conn.execute(
        "SELECT dlc_pack, COUNT(DISTINCT gxt_name) as gxts, "
        "SUM(CASE WHEN category='dialogue' THEN 1 ELSE 0 END) as dlg_rows, "
        "COUNT(DISTINCT CASE WHEN category IN ('dialogue','objective') THEN text_norm END) as uniq_do, "
        "COUNT(DISTINCT text_norm) as uniq_all "
        "FROM entries WHERE is_online=1 GROUP BY dlc_pack ORDER BY dlc_pack"
    ):
        print(f"  {row[0]:22s}  gxts={row[1]:4d}  uniq_dlg_obj={row[3]:6d}  uniq_all={row[4]:6d}")

    print("\n--- SAMPLE mp2026_01 / mp2025_02 DIALOGUES ---")
    for row in conn.execute(
        "SELECT dlc_pack, gxt_name, text_clean FROM entries "
        "WHERE dlc_pack IN ('mp2026_01', 'mp2026_01_G9EC', 'mp2025_02', 'mp2025_01', 'mpHeist4') "
        "AND category='dialogue' LIMIT 25"
    ):
        print(f"  [{row[0]} / {row[1]}] {row[2][:110]}")
    conn.close()


if __name__ == "__main__":
    main()
