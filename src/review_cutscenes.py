"""Dump opening/story cutscenes for Michael Mansion (xm5csau) and Kortz Center (s26csau) to manually verify story flow."""

from __future__ import annotations

import sqlite3
from pathlib import Path

DB = Path(__file__).resolve().parent.parent / "data" / "gtav_tr.db"


def main() -> None:
    conn = sqlite3.connect(str(DB))
    for dlc, gn in (("mp2025_02", "xm5csau.gxt2"), ("mp2025_02", "x25fbau.gxt2"), ("mp2025_02", "x25afau.gxt2"), ("mp2026_01", "s26csau.gxt2"), ("mp2026_01", "s26faau.gxt2")):
        rows = conn.execute(
            """
            SELECT DISTINCT t.text_clean, t.text_tr
            FROM entries e JOIN translations t ON t.text_norm = e.text_norm
            WHERE e.dlc_pack=? AND e.gxt_name=?
            ORDER BY e.id
            """,
            (dlc, gn),
        ).fetchall()
        print(f"\n================ {dlc} / {gn} ({len(rows)} lines) ================")
        for i, (en, tr) in enumerate(rows, 1):
            print(f"{i:3d}. EN: {en}")
            print(f"     TR: {tr}")
    conn.close()


if __name__ == "__main__":
    main()
