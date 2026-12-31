"""Filter real Mansion (mp2025_02) and Kortz Center (mp2026_01) global.gxt2 UI/mission/lore texts
(excluding pure vehicle website flavor blurbs and clothing/car-part names)."""

from __future__ import annotations

import json
import re
import sqlite3
from pathlib import Path

from src.clean_stats import is_real_human_text

DB = Path(__file__).resolve().parent.parent / "data" / "gtav_tr.db"

_MOD_ITEM_RE = re.compile(
    r"\b(Splitter|Diffuser|Spoiler|Skirts|Skirt|Louvers|Hood|Bumper|Roll Cage|Livery|"
    r"Exhaust|Grille|Sunstrip|Fender|Roof|Mirrors|Mirror|Canards|Intake|Trim|Rear Wing|"
    r"Steering|Dash|Gear|Calipers|Bullbars|Headlights|Chassis|Tank|Seats|"
    r"Tee|T-Shirt|Shirt|Jacket|Hoodie|Pants|Shorts|Sweater|Cap|Hat|Mask|Glasses|Boots|"
    r"Sneakers|Heels|Dress|Joggers|Sweatsuit|Polo|Blazer|Coat|Vest|Scarf|Gloves|Watch|Chain|"
    r"Bikini|Gaiter|Suit|Top|Jeans|Cap|Beanie|Bandana|Shoes|Loafers|Sandals|Shades|Pajamas|"
    r"Tank Top|Tracksuit|Jersey|Tuxedo|Robe|Overalls|Cardigan|Pullover|Leggings|Swimsuit)\b",
    re.IGNORECASE,
)


def dump_dlc(conn: sqlite3.Connection, dlc: str) -> list[dict]:
    seen = set()
    out = []
    for clean, norm, cat, gxt in conn.execute(
        """
        SELECT text_clean, text_norm, category, gxt_name
        FROM entries
        WHERE dlc_pack = ? AND gxt_name = 'global.gxt2' AND text_tr IS NULL
        ORDER BY id
        """,
        (dlc,),
    ):
        if norm in seen or not is_real_human_text(clean):
            continue
        seen.add(norm)
        # Skip pure short mod/clothing part names
        if _MOD_ITEM_RE.search(clean) and len(clean) < 70:
            continue
        # Skip vehicle website blurbs containing HSW/Missile Lock-On Jammer or car dealership style
        if "Missile Lock-On Jammer available" in clean or "resale value of $0" in clean:
            continue
        if len(clean) < 3:
            continue
        out.append({"norm": norm, "cat": cat, "en": clean})
    return out


def main() -> None:
    conn = sqlite3.connect(str(DB))
    for dlc in ("mp2025_02", "mp2026_01"):
        items = dump_dlc(conn, dlc)
        out_path = Path(__file__).resolve().parent.parent / "data" / f"pending_{dlc}_global.json"
        out_path.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"{dlc}/global.gxt2 -> {len(items)} meaningful items -> {out_path.name}")
    conn.close()


if __name__ == "__main__":
    main()
