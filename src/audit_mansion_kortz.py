"""Audit mp2025_02 (Michael Mansion) and mp2026_01 (Kortz Center Heist) for any translation flaws,
inconsistent terms (Mommy/Daddy/etc.), English leaks, or broken placeholders."""

from __future__ import annotations

import re
import sqlite3
from pathlib import Path

DB = Path(__file__).resolve().parent.parent / "data" / "gtav_tr.db"

_SUSPECT_RE = re.compile(
    r"\b(Mommy|Daddy|mommy|daddy|the |and |with |that |this |you |your |what |fuck|shit)\b",
    re.IGNORECASE,
)


def main() -> None:
    conn = sqlite3.connect(str(DB))
    for dlc in ("mp2025_02", "mp2026_01"):
        rows = conn.execute(
            """
            SELECT DISTINCT e.gxt_name, t.text_norm, t.text_clean, t.text_tr
            FROM entries e
            JOIN translations t ON t.text_norm = e.text_norm
            WHERE e.dlc_pack = ?
            ORDER BY e.gxt_name, e.id
            """,
            (dlc,),
        ).fetchall()
        print(f"\n=== AUDIT {dlc} ({len(rows)} unique translated rows) ===")
        bad = []
        for gn, norm, en, tr in rows:
            # Skip known exact-English brand/label lines
            if en.count("{...}") != tr.count("{...}") or en.count("[KEY]") != tr.count("[KEY]"):
                bad.append(("PH", gn, en, tr))
            elif len(en) >= 15 and en.strip().lower() == tr.strip().lower():
                bad.append(("SAME", gn, en, tr))
            elif _SUSPECT_RE.search(tr):
                # Ignore legitimate Turkish mentions if rare proper nouns
                bad.append(("SUSPECT", gn, en, tr))
        print(f"Flagged: {len(bad)}")
        for kind, gn, en, tr in bad:
            print(f"  [{kind:7s}] ({gn}) EN: {en}\n                      TR: {tr}")
    conn.close()


if __name__ == "__main__":
    main()
