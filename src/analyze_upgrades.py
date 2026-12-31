"""Analyze ocr_debug.log and inspect untranslated Online objective lines in update2/base_x64b."""

from __future__ import annotations

import re
import sqlite3
from collections import Counter
from pathlib import Path

DB = Path(__file__).resolve().parent.parent / "data" / "gtav_tr.db"
LOG = Path(__file__).resolve().parent.parent / "data" / "ocr_debug.log"


def main() -> None:
    if LOG.exists():
        lines = LOG.read_text(encoding="utf-8", errors="replace").splitlines()
        counts = Counter()
        no_tr_seen = Counter()
        hits = []
        for ln in lines:
            parts = ln.split(" | ", 1)
            body = parts[1] if len(parts) > 1 else ln
            kind = body.split("(", 1)[0].strip()
            counts[kind] += 1
            if kind == "NO_TR":
                m = re.search(r"EN='([^']+)'", body)
                if m:
                    no_tr_seen[m.group(1)] += 1
            elif kind == "HIT":
                hits.append(body)
        print(f"=== OCR_DEBUG.LOG ({len(lines)} lines) ===")
        print("Counts:", dict(counts))
        print("\nTop NO_TR seen in live play:")
        for txt, n in no_tr_seen.most_common(25):
            print(f"  {n:3d}x  {txt}")
        print(f"\nSample HITs (last 10 of {len(hits)}):")
        for h in hits[-10:]:
            print(" ", h)

    conn = sqlite3.connect(str(DB))
    print("\n=== CHECKING 'deposition' / 'planning room' / 'Help deliver' IN DB ===")
    for kw in ("deposition", "planning room", "help deliver"):
        rows = conn.execute(
            "SELECT dlc_pack, gxt_name, text_clean, text_tr FROM entries WHERE lower(text_clean) LIKE ? LIMIT 10",
            (f"%{kw}%",),
        ).fetchall()
        print(f"  kw={kw!r} ({len(rows)} shown):")
        for r in rows:
            print("   ", r)

    # Count high-value Online objectives in update2/base_x64b that start with action verbs
    verb_re = re.compile(
        r"^(Go to|Deliver|Help deliver|Steal|Collect|Destroy|Eliminate|Take out|Take|Return|"
        r"Protect|Escort|Wait for|Meet|Enter|Exit|Find|Hack|Locate|Follow|Escape|Lose the cops|"
        r"Kill|Capture|Retrieve|Recover|Secure|Defend|Disable|Plant|Pick up|Drop off|Bring|"
        r"Head to|Get to|Get in|Get into|Board|Leave|Clear|Investigate|Search|Photograph|Scope|"
        r"Follow|Intercept|Stop|Chase|Signal|Trigger|Activate|Deactivate|Unlock|Open|Close|"
        r"Use|Press|Hold|Keep)\b",
        re.IGNORECASE,
    )
    seen = set()
    u2_objs = []
    for clean, norm, gxt, tr in conn.execute(
        "SELECT text_clean, text_norm, gxt_name, text_tr FROM entries WHERE dlc_pack='update2'"
    ):
        if tr is not None or norm in seen:
            continue
        if len(clean) < 10 or len(clean) > 160:
            continue
        if verb_re.match(clean):
            seen.add(norm)
            u2_objs.append((gxt, clean))
    print(f"\n=== UNTRANSLATED ACTION OBJECTIVES IN update2: {len(u2_objs)} ===")
    by_gxt = Counter(g for g, _ in u2_objs)
    for g, n in by_gxt.most_common(12):
        print(f"  {g:22s}: {n}")
    conn.close()


if __name__ == "__main__":
    main()
