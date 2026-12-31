"""Catalog all Online DLC .gxt2 tables to separate real mission dialogues/objectives from UI/car-mod labels."""

from __future__ import annotations

import sqlite3
from pathlib import Path

DB = Path(__file__).resolve().parent.parent / "data" / "gtav_tr.db"


def main() -> None:
    conn = sqlite3.connect(str(DB))
    print("=== OVERALL DB STATS ===")
    print("Total rows:", conn.execute("SELECT COUNT(*) FROM entries").fetchone()[0])
    print("Unique normalized:", conn.execute("SELECT COUNT(DISTINCT text_norm) FROM entries").fetchone()[0])
    print("Online unique:", conn.execute("SELECT COUNT(DISTINCT text_norm) FROM entries WHERE is_online=1").fetchone()[0])

    print("\n=== NON-GLOBAL GXT2 FILES (MISSION DIALOGUES & OBJECTIVES) BY ONLINE DLC ===")
    rows = conn.execute(
        """
        SELECT dlc_pack,
               COUNT(DISTINCT CASE WHEN lower(gxt_name) != 'global.gxt2' THEN gxt_name END) AS mission_gxts,
               COUNT(DISTINCT CASE WHEN lower(gxt_name) != 'global.gxt2' THEN text_norm END) AS mission_uniq,
               COUNT(DISTINCT CASE WHEN lower(gxt_name) = 'global.gxt2' THEN text_norm END) AS global_uniq
        FROM entries
        WHERE is_online = 1
        GROUP BY dlc_pack
        ORDER BY mission_uniq DESC
        """
    ).fetchall()
    tot_mission = 0
    for dlc, gxts, m_uniq, g_uniq in rows:
        tot_mission += m_uniq
        print(f"  {dlc:20s}  mission_gxts={gxts:3d}  mission_uniq={m_uniq:6d}  global_uniq={g_uniq:6d}")
    print(f"\nSUM of per-DLC mission_uniq = {tot_mission}")

    dedup_mission = conn.execute(
        """
        SELECT COUNT(DISTINCT text_norm)
        FROM entries
        WHERE is_online = 1 AND lower(gxt_name) != 'global.gxt2'
        """
    ).fetchone()[0]
    print(f"DEDUPLICATED Online non-global mission strings = {dedup_mission}")

    print("\n=== SAMPLE MISSION GXT2 FILES FOR NEWEST & MAJOR HEIST DLCS ===")
    for dlc in ("mp2026_01", "mp2025_02", "mp2025_01", "mp2024_02", "mp2024_01", "mpHeist4", "mpSecurity", "mpheist3", "mpHeist"):
        gxt_rows = conn.execute(
            """
            SELECT gxt_name, COUNT(DISTINCT text_norm) as n
            FROM entries
            WHERE dlc_pack = ? AND lower(gxt_name) != 'global.gxt2'
            GROUP BY gxt_name
            ORDER BY n DESC
            """,
            (dlc,),
        ).fetchall()
        print(f"\n[{dlc}] ({len(gxt_rows)} mission gxt2 files):")
        for gn, cnt in gxt_rows[:12]:
            samples = conn.execute(
                "SELECT text_clean FROM entries WHERE dlc_pack=? AND gxt_name=? AND length(text_clean) >= 20 LIMIT 2",
                (dlc, gn),
            ).fetchall()
            ex = " | ".join(s[0][:65] for s in samples)
            print(f"  {gn:26s} ({cnt:5d}) -> {ex}")

    conn.close()


if __name__ == "__main__":
    main()
