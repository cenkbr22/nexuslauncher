"""Seed curated common GTA Online objectives into gtav_tr.db."""

from __future__ import annotations

import sqlite3

from src.db import DEFAULT_DB_PATH, upsert_translation
from src.objective_translator import EXACT_OBJECTIVES


def main() -> None:
    conn = sqlite3.connect(str(DEFAULT_DB_PATH))
    count = 0
    for en_key, tr in EXACT_OBJECTIVES.items():
        # Capitalize first letter nicely for readability
        en_disp = en_key[:1].upper() + en_key[1:] + "."
        upsert_translation(conn, en_disp, tr, source="local_objective", dlc_hint="common_obj")
        count += 1
    conn.commit()
    total = conn.execute("SELECT COUNT(*) FROM translations").fetchone()[0]
    conn.close()
    print(f"Seeded {count} common Online objectives. Total translations in DB: {total:,}")


if __name__ == "__main__":
    main()
