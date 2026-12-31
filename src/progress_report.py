"""Check exact translation progress per DLC across the database."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from src.clean_stats import is_real_human_text

DB = Path(__file__).resolve().parent.parent / "data" / "gtav_tr.db"


def main() -> None:
    conn = sqlite3.connect(str(DB))
    total_tr = conn.execute("SELECT COUNT(*) FROM translations").fetchone()[0]
    print(f"TOTAL TRANSLATIONS IN DB: {total_tr:,}\n")

    print("--- TRANSLATIONS BY DLC_HINT ---")
    for dlc, cnt in conn.execute(
        "SELECT COALESCE(dlc_hint, 'none'), COUNT(*) FROM translations GROUP BY dlc_hint ORDER BY COUNT(*) DESC"
    ):
        print(f"  {dlc:20s}: {cnt:6,}")

    already = {r[0] for r in conn.execute("SELECT text_norm FROM translations")}

    print("\n--- REMAINING MISSION + GLOBAL_OBJ BY DLC ---")
    dlcs = [
        "mp2026_01", "mp2025_02", "mp2025_01",
        "mp2024_02", "mp2024_01", "mpHeist4",
        "mpSecurity", "mpheist3", "mpHeist",
        "mp2023_02", "mp2023_01", "mpChristmas2017",
        "mpTuner", "mpBattle", "mpChristmas3", "mpVinewood",
        "mpSum2", "mpLowrider", "mpexecutive", "mpImportExport",
        "mpGunrunning", "mpSmuggler", "mpbiker", "mpSum",
        "mpApartment", "mpChristmas2018",
    ]
    for dlc in dlcs:
        rows = conn.execute(
            "SELECT gxt_name, category, text_clean, text_norm FROM entries WHERE dlc_pack = ?",
            (dlc,),
        ).fetchall()
        seen = set()
        done = 0
        rem = 0
        for gn, cat, clean, norm in rows:
            if not norm or norm in seen or not is_real_human_text(clean):
                continue
            is_global = gn.lower() == "global.gxt2"
            if is_global and cat != "objective":
                continue
            seen.add(norm)
            if norm in already:
                done += 1
            else:
                rem += 1
        print(f"  {dlc:18s}  done={done:5,}  remaining={rem:5,}  total={done+rem:5,}")

    conn.close()


if __name__ == "__main__":
    main()
