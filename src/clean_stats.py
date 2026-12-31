"""Count genuine human-readable English Online mission strings (excluding GTA audio routing codes)."""

from __future__ import annotations

import re
import sqlite3
from pathlib import Path

DB = Path(__file__).resolve().parent.parent / "data" / "gtav_tr.db"

# GTA audio routing / speaker metadata strings in *au.gxt2 files:
# e.g. "110010011000001100100", "010292292...", "C90D90C...", "292010...", "zzzzz", "sfx"
_META_ONLY_RE = re.compile(r"^[0-9A-F\s_\-:]+$")
_HAS_LOWER_WORD_RE = re.compile(r"[a-z]{2,}")
_SPEAKER_CODE_RE = re.compile(r"^[A-Z0-9_]{3,}$")


def is_real_human_text(s: str) -> bool:
    t = s.strip()
    if len(t) < 3:
        return False
    if _META_ONLY_RE.match(t):
        return False
    if _SPEAKER_CODE_RE.match(t):
        return False
    # Exclude GTA subtitle cue strings like "z" or "C01D02"
    if not _HAS_LOWER_WORD_RE.search(t):
        # Allow short real uppercase exclamations like "GO!" or "STOP!"
        letters = re.findall(r"[A-Za-z]+", t)
        if not letters or all(len(w) <= 2 for w in letters):
            return False
    # Exclude hex/digit dominated strings (>45% digits)
    digits = sum(c.isdigit() for c in t)
    if digits > len(t) * 0.45:
        return False
    return True


def main() -> None:
    conn = sqlite3.connect(str(DB))
    rows = conn.execute(
        """
        SELECT dlc_pack, gxt_name, text_clean, text_norm
        FROM entries
        WHERE is_online = 1
        """
    ).fetchall()

    by_dlc_mission: dict[str, set[str]] = {}
    by_dlc_global: dict[str, set[str]] = {}
    all_mission: set[str] = set()
    all_global: set[str] = set()

    for dlc, gn, clean, norm in rows:
        if not is_real_human_text(clean):
            continue
        if gn.lower() == "global.gxt2":
            by_dlc_global.setdefault(dlc, set()).add(norm)
            all_global.add(norm)
        else:
            by_dlc_mission.setdefault(dlc, set()).add(norm)
            all_mission.add(norm)

    print(f"REAL Online MISSION (non-global) unique strings: {len(all_mission):,}")
    print(f"REAL Online GLOBAL unique strings:               {len(all_global):,}")
    print(f"TOTAL REAL Online unique strings:                {len(all_mission | all_global):,}")
    print("\n--- REAL MISSION SUBTITLES BY ONLINE DLC ---")
    for dlc, s in sorted(by_dlc_mission.items(), key=lambda kv: len(kv[1]), reverse=True):
        print(f"  {dlc:20s}  mission={len(s):5d}  global={len(by_dlc_global.get(dlc, set())):5d}")

    conn.close()


if __name__ == "__main__":
    main()
