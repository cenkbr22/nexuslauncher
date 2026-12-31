"""Optional fallback translator for rare strings not yet in the curated Turkish DB.

Also logs any unseen/untranslated strings to data/untranslated_seen.jsonl so they
can be reviewed and upgraded to hand-curated story translations later.
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from urllib.parse import quote

import requests

UNTRANSLATED_LOG = Path(__file__).resolve().parent.parent / "data" / "untranslated_seen.jsonl"


def log_untranslated(text_en: str, dlc_pack: str = "unknown") -> None:
    UNTRANSLATED_LOG.parent.mkdir(parents=True, exist_ok=True)
    rec = {"ts": round(time.time(), 1), "dlc": dlc_pack, "en": text_en}
    with open(UNTRANSLATED_LOG, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")


def translate_fallback_en_to_tr(text_en: str, timeout: float = 3.5) -> str | None:
    """Lightweight fallback translation when a live string is not yet in the local DB."""
    clean = text_en.strip()
    if len(clean) < 3:
        return None
    try:
        url = (
            "https://translate.googleapis.com/translate_a/single"
            f"?client=gtx&sl=en&tl=tr&dt=t&q={quote(clean)}"
        )
        r = requests.get(url, timeout=timeout, headers={"User-Agent": "Mozilla/5.0"})
        if r.status_code != 200:
            return None
        data = r.json()
        parts = [seg[0] for seg in data[0] if seg and seg[0]]
        result = "".join(parts).strip()
        return result or None
    except Exception:
        return None
