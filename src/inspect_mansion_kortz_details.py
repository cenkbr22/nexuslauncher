"""Dump untranslated meaningful texts from mp2025_02/global.gxt2 and mp2026_01/global.gxt2,
plus check Michael/Mansion & Kortz Center dialogues for story coherence issues."""

from __future__ import annotations

import re
import sqlite3
from pathlib import Path

from src.clean_stats import is_real_human_text

DB = Path(__file__).resolve().parent.parent / "data" / "gtav_tr.db"

# Obvious car mod / clothing item suffixes to deprioritize in printout
_MOD_ITEM_RE = re.compile(
    r"\b(Splitter|Diffuser|Spoiler|Skirts|Skirt|Louvers|Hood|Bumper|Roll Cage|Livery|"
    r"Exhaust|Grille|Sunstrip|Fender|Roof|Mirrors|Mirror|Canards|Intake|Trim|Rear Wing|"
    r"Seat|Steering|Dash|Gear|Calipers|Bullbars|Headlights|Chassis|Tank|Seats|"
    r"Tee|T-Shirt|Shirt|Jacket|Hoodie|Pants|Shorts|Sweater|Cap|Hat|Mask|Glasses|Boots|"
    r"Sneakers|Heels|Dress|Joggers|Sweatsuit|Polo|Blazer|Coat|Vest|Scarf|Gloves|Watch|Chain|"
    r"Bikini|Gaiter|Suit|Top|Skirt|Jeans)\b",
    re.IGNORECASE,
)


def main() -> None:
    conn = sqlite3.connect(str(DB))

    print("=== mp2025_02/global.gxt2 NON-MOD UNTRANSLATED STRINGS ===")
    items_25 = []
    seen = set()
    for (clean, norm, cat) in conn.execute(
        "SELECT text_clean, text_norm, category FROM entries WHERE dlc_pack='mp2025_02' AND gxt_name='global.gxt2' AND text_tr IS NULL"
    ):
        if norm in seen or not is_real_human_text(clean):
            continue
        seen.add(norm)
        if not _MOD_ITEM_RE.search(clean) or len(clean) >= 70:
            items_25.append((cat, clean))
    print(f"Count: {len(items_25)} (showing first 120 by length desc)")
    items_25.sort(key=lambda x: len(x[1]), reverse=True)
    for cat, s in items_25[:120]:
        print(f"  [{cat:9s}] {s}")

    print("\n=== mp2026_01/global.gxt2 NON-MOD UNTRANSLATED STRINGS ===")
    items_26 = []
    seen = set()
    for (clean, norm, cat) in conn.execute(
        "SELECT text_clean, text_norm, category FROM entries WHERE dlc_pack='mp2026_01' AND gxt_name='global.gxt2' AND text_tr IS NULL"
    ):
        if norm in seen or not is_real_human_text(clean):
            continue
        seen.add(norm)
        if not _MOD_ITEM_RE.search(clean) or len(clean) >= 70:
            items_26.append((cat, clean))
    print(f"Count: {len(items_26)} (showing first 80 by length desc)")
    items_26.sort(key=lambda x: len(x[1]), reverse=True)
    for cat, s in items_26[:80]:
        print(f"  [{cat:9s}] {s}")

    # Also check how many lines remain in mp2025_02 + mp2026_01 if we check x25a1..x25a6, xm5csau, s26* for literal/weird TR
    print("\n=== QUALITY CHECK: Michael/Mansion (mp2025_02) key files ===")
    for gn in ("xm5csau.gxt2", "x25maau.gxt2", "x25fbau.gxt2", "x25afau.gxt2", "x25a6au.gxt2"):
        rows = conn.execute(
            """
            SELECT DISTINCT t.text_clean, t.text_tr
            FROM entries e JOIN translations t ON t.text_norm = e.text_norm
            WHERE e.dlc_pack='mp2025_02' AND e.gxt_name=?
            ORDER BY e.id
            LIMIT 12
            """,
            (gn,),
        ).fetchall()
        print(f"\n[{gn}] (sample {len(rows)}):")
        for en, tr in rows:
            print(f"  EN: {en}")
            print(f"  TR: {tr}")

    conn.close()


if __name__ == "__main__":
    main()
