"""Inspect mission & objective counts for top Online DLCs and sample lines."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from src.clean_stats import is_real_human_text

DB = Path(__file__).resolve().parent.parent / "data" / "gtav_tr.db"

PRIORITY_DLCS = [
    "mp2026_01",
    "mp2025_02",
    "mp2025_01",
    "mp2024_02",
    "mp2024_01",
    "mpHeist4",
    "mpSecurity",
    "mpheist3",
    "mpHeist",
    "mp2023_02",
    "mp2023_01",
    "mpChristmas2017",
    "mpTuner",
    "mpBattle",
    "mpChristmas3",
    "mpVinewood",
]


def main() -> None:
    conn = sqlite3.connect(str(DB))
    tot_m = 0
    tot_g_obj = 0
    for dlc in PRIORITY_DLCS:
        rows = conn.execute(
            "SELECT gxt_name, category, text_clean, text_norm FROM entries WHERE dlc_pack = ?",
            (dlc,),
        ).fetchall()
        m_set = set()
        g_obj_set = set()
        for gn, cat, clean, norm in rows:
            if not is_real_human_text(clean):
                continue
            if gn.lower() != "global.gxt2":
                m_set.add(norm)
            elif cat == "objective":
                g_obj_set.add(norm)
        tot_m += len(m_set)
        tot_g_obj += len(g_obj_set)
        print(f"  {dlc:18s}  mission={len(m_set):5d}  global_obj={len(g_obj_set):4d}  sum={len(m_set)+len(g_obj_set):5d}")
    print(f"\nPRIORITY TOTAL: mission={tot_m:,}, global_obj={tot_g_obj:,}, combined={tot_m+tot_g_obj:,}")

    print("\n--- SAMPLE mp2026_01 MISSION DIALOGUES ---")
    for r in conn.execute(
        "SELECT gxt_name, text_clean FROM entries WHERE dlc_pack='mp2026_01' AND lower(gxt_name)!='global.gxt2' LIMIT 30"
    ):
        if is_real_human_text(r[1]):
            print(f"  [{r[0]}] {r[1]}")
    conn.close()


if __name__ == "__main__":
    main()
