"""Comprehensive test suite for v2 upgrades:
- OCR error repair (tr-TR WinRT misreads)
- Dynamic GTA Online objective template translator
- Prefer-translated & short-line false-positive prevention in SubtitleMatcher
- Real live session debug-log regressions
- UI smoke test
"""

from __future__ import annotations

from src.app import SubtitleBarApp, _is_hud_noise
from src.db import SubtitleMatcher
from src.gxt2_parser import repair_ocr_text_for_matching
from src.objective_translator import translate_objective_local


def main() -> int:
    print("=== 1. OCR REPAIR CHECKS ===")
    repairs = [
        ("Team one have made the drop - c]ocuments securev", "documents"),
        ("Target irs doyvm, Get out of there", "target"),
        ("Help delıvgrr) deposition to the plannjng room", "deposition"),
        ("Arıcı rrıe? llrrj gojrjg", "go"),
    ]
    for raw, must_contain in repairs:
        out = repair_ocr_text_for_matching(raw)
        print(f"  {raw[:48]:48s} -> {out}")
        assert must_contain in out, f"Expected {must_contain!r} in {out!r}"

    print("\n=== 2. LOCAL OBJECTIVE TRANSLATOR CHECKS ===")
    objs = [
        "Leave the area.",
        "Take out the guards.",
        "Help deliver the deposition to the planning room.",
        "Help deliver the weapons to the Mansion.",
        "Deliver the stolen truck to the Hangar.",
        "Go to the airfield.",
        "Return to the Kosatka.",
        "Destroy the cameras.",
        "Protect the buyer.",
        "Lose the cops.",
    ]
    for o in objs:
        tr = translate_objective_local(o)
        print(f"  {o:52s} => {tr}")
        assert tr, f"Missing local objective translation for {o!r}"

    print("\n=== 3. HUD NOISE FILTER CHECKS ===")
    for noisy in ("Profile", "90/10", "Take", "Insurgent", "Rockstar Games Account", "Popov"):
        assert _is_hud_noise(noisy), f"Expected noise: {noisy!r}"
    for real in ("Leave the area.", "Team one have made the drop", "Target is down. Get out of there."):
        assert not _is_hud_noise(real), f"False noise: {real!r}"
    print("  ALL NOISE CHECKS PASSED")

    print("\n=== 4. DB MATCHER REGRESSIONS (FROM LIVE DEBUG LOG) ===")
    m = SubtitleMatcher()
    cases = [
        ("Team one have made the drop - c]ocuments securev", "mpHeist"),
        ("Target irs doyvm, Get out of there", "mpHeist"),
        ("T-arget Get ou ofr", None),  # Must NOT false-jump to unrelated mpHeist4 line
        ("Leave the area.", "common_obj"),
        ("Help deliver the weapons to the Mansion.", "common_obj"),
        ("Help deliver the deposition to the planning room.", "common_obj"),
        ("got a problerh - air traffic's redflagged the plane and", "mpHeist"),
    ]
    for q, exp_dlc in cases:
        r = m.match(q, min_score=68.0)
        got = (r.dlc_pack, round(r.score, 1), r.text_tr) if r else None
        print(f"  {q[:52]:52s} => {got}")
        if exp_dlc is None:
            # Either None or matched mpHeist/correct line (not random mpHeist4!)
            assert (r is None) or (r.dlc_pack != "mpHeist4"), f"False jump on short fragment: {got}"
        else:
            assert r is not None and r.text_tr is not None, f"Failed to match translated row for {q!r}"

    print("\n=== 5. UI SMOKE TEST ===")
    app = SubtitleBarApp()
    print(f"  config_v={app.cfg.config_version} exclude_cap={app._exclude_from_capture_ok} tr={app.matcher.translated_count:,}")
    app.root.after(250, app.shutdown)
    app.run()
    print("\n=== ALL V2 UPGRADE TESTS PASSED ===")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
