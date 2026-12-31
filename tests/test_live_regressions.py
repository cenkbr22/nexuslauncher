"""Regression test using real missed subtitles from the user's live GTA Online session."""

from __future__ import annotations

import cv2

from src.app import SubtitleBarApp
from src.db import SubtitleMatcher
from src.ocr_engine import WinRTOcrWorker

SNOW_SHOT = r"C:\Users\Umut\.gemini\antigravity\brain\80698018-170d-4375-a6ac-2a79d511a33a\.user_uploaded\media_1798116672906_2cb0c5f8.jpg"


def main() -> int:
    m = SubtitleMatcher()
    queries = [
        "got a problerh - air traffic's redflagged the plane and",
        "We've got a problem - air traffic's redflagged",
        "And me? I'm going to put up some smoke",
        "Demolitions, you're the perimeter team. You'll be hijacking",
    ]
    print("--- PARTIAL / GARBLED REGRESSION CHECKS ---")
    passed = 0
    for q in queries:
        r = m.match(q, min_score=68.0)
        ok = bool(r and r.text_tr)
        if ok:
            passed += 1
        print(f"  [{'PASS' if ok else 'FAIL'}] {q[:52]:52s} => {(r.dlc_pack, round(r.score, 1), r.text_tr) if r else None}")

    img = cv2.imread(SNOW_SHOT)
    h, w = img.shape[:2]
    crop = img[int(h * 0.84) : int(h * 0.992), int(w * 0.14) : int(w * 0.83)]
    ocr = WinRTOcrWorker()
    t1 = ocr.recognize_bgr(crop, mode="outline")
    t2 = ocr.recognize_bgr(crop, mode="bright")
    ocr.close()
    r1 = m.match(t1, min_score=68.0)
    r2 = m.match(t2, min_score=68.0)
    print("\n--- TWO-PASS SNOW SCREENSHOT CHECK ---")
    print(f"  outline: {(r1.dlc_pack, round(r1.score, 1), r1.text_tr) if r1 else None} | OCR={t1!r}")
    print(f"  bright : {(r2.dlc_pack, round(r2.score, 1), r2.text_tr) if r2 else None} | OCR={t2!r}")

    app = SubtitleBarApp()
    print(
        f"\n--- CONFIG V2 CHECK ---\n  version={app.cfg.config_version} "
        f"y1={app.cfg.sub_y1} y2={app.cfg.sub_y2} x2={app.cfg.sub_x2} "
        f"min_score={app.cfg.min_match_score} poll_ms={app.cfg.poll_interval_ms} "
        f"exclude_from_capture={app._exclude_from_capture_ok}"
    )
    app.root.after(250, app.shutdown)
    app.run()
    return 0 if passed == len(queries) else 1


if __name__ == "__main__":
    raise SystemExit(main())
