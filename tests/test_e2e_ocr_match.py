"""End-to-end verification of WinRT OCR preprocessing + SubtitleMatcher against real DB lines."""

from __future__ import annotations

import sqlite3
import time
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

from src.db import DEFAULT_DB_PATH, SubtitleMatcher
from src.ocr_engine import WinRTOcrWorker


def render_gta_subtitle(text: str, width: int = 1280, height: int = 130, bright_bg: bool = False) -> np.ndarray:
    rng = np.random.default_rng(42 if not bright_bg else 99)
    if bright_bg:
        # Simulate bright outdoor street/sky background
        bg = rng.integers(95, 165, size=(height, width, 3), dtype=np.uint8)
    else:
        # Simulate night / indoor heist background
        bg = rng.integers(15, 75, size=(height, width, 3), dtype=np.uint8)

    pil = Image.fromarray(bg)
    draw = ImageDraw.Draw(pil)
    font = ImageFont.truetype("C:/Windows/Fonts/arialbd.ttf", 30)

    # Word wrap into max 2 lines like GTA V subtitles
    words = text.split()
    lines = []
    cur = ""
    for w in words:
        test = (cur + " " + w).strip()
        if len(test) <= 68:
            cur = test
        else:
            lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    lines = lines[:2]

    y = 22 if len(lines) == 2 else 45
    for line in lines:
        bbox = draw.textbbox((0, 0), line, font=font)
        tw = bbox[2] - bbox[0]
        x = max(16, (width - tw) // 2)
        # GTA V 2px black outline + crisp white fill
        for ox in (-2, -1, 0, 1, 2):
            for oy in (-2, -1, 0, 1, 2):
                if ox or oy:
                    draw.text((x + ox, y + oy), line, font=font, fill=(0, 0, 0))
        draw.text((x, y), line, font=font, fill=(250, 250, 250))
        y += 42

    return cv2.cvtColor(np.array(pil), cv2.COLOR_RGB2BGR)


def main() -> int:
    t0 = time.time()
    matcher = SubtitleMatcher(DEFAULT_DB_PATH)
    print(f"[DB] Loaded {matcher.translated_count:,} TR / {matcher.total_unique:,} EN in {(time.time()-t0)*1000:.0f}ms")

    conn = sqlite3.connect(str(DEFAULT_DB_PATH))
    samples = conn.execute(
        """
        SELECT dlc_hint, text_clean, text_tr
        FROM translations
        WHERE length(text_clean) BETWEEN 35 AND 110
          AND text_clean NOT LIKE '%{...}%'
        ORDER BY RANDOM()
        LIMIT 8
        """
    ).fetchall()
    conn.close()

    ocr = WinRTOcrWorker()
    print(f"[OCR] Ready (lang={ocr.language_tag})")
    hits = 0
    try:
        for i, (dlc, en, expected_tr) in enumerate(samples):
            img = render_gta_subtitle(en, bright_bg=(i % 2 == 1))
            t1 = time.time()
            got_ocr = ocr.recognize_bgr(img)
            ocr_ms = (time.time() - t1) * 1000
            t2 = time.time()
            res = matcher.match(got_ocr, min_score=74.0)
            match_ms = (time.time() - t2) * 1000

            ok = res is not None and res.text_tr == expected_tr
            if ok:
                hits += 1
            status = "PASS" if ok else "FAIL"
            print(f"\n[{status}] #{i+1} ({dlc}, bg={'bright' if i%2 else 'dark'}) ocr={ocr_ms:.0f}ms match={match_ms:.1f}ms")
            print(f"  ORIG : {en}")
            print(f"  OCR  : {got_ocr}")
            print(f"  SCORE: {res.score:.1f}%" if res else "  SCORE: NONE")
            print(f"  TR   : {res.text_tr if res else 'NONE'}")
    finally:
        ocr.close()

    print(f"\n=== E2E SCORE: {hits}/{len(samples)} ===")
    return 0 if hits == len(samples) else 1


if __name__ == "__main__":
    raise SystemExit(main())
