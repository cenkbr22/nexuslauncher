"""Extract remaining dlc1/dlc2 and >2GB Online DLC RPFs into gtav_tr.db."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools" / "gtav-enhanced-rpf"))

from rpf_enhanced.keys import GtaKeys  # noqa: E402
from rpf_enhanced.rpf import Archive  # noqa: E402

from src.db import get_connection  # noqa: E402
from src.extract_texts import check_game_not_running, walk_archive_for_gxt2  # noqa: E402
from src.gxt2_parser import classify_entry, parse_gxt2  # noqa: E402

GTA = Path(r"C:\Users\Umut\Epic Games\GTAVEnhanced")


def main() -> int:
    running = check_game_not_running()
    if running:
        print(f"[BLOCKED] Running: {running}", file=sys.stderr)
        return 2

    keys = GtaKeys.from_aes_key((ROOT / "data" / "keys" / "gtav_aes_key.dat").read_bytes())
    conn = get_connection()

    targets = [
        ("mpHeist", "update/x64/dlcpacks/mpHeist/dlc.rpf"),
        ("mpChristmas2018", "update/x64/dlcpacks/mpChristmas2018/dlc.rpf"),
        ("mpBattle", "update/x64/dlcpacks/mpBattle/dlc1.rpf"),
        ("mpHeist4", "update/x64/dlcpacks/mpHeist4/dlc1.rpf"),
        ("mpHeist4", "update/x64/dlcpacks/mpHeist4/dlc2.rpf"),
        ("mpSecurity", "update/x64/dlcpacks/mpSecurity/dlc1.rpf"),
        ("mpTuner", "update/x64/dlcpacks/mpTuner/dlc1.rpf"),
    ]

    # Also check for ANY other dlc1/dlc2/etc. across all dlcpacks
    dlc_root = GTA / "update" / "x64" / "dlcpacks"
    seen = {rel.lower() for _, rel in targets}
    for d in sorted(dlc_root.iterdir()):
        if not d.is_dir():
            continue
        for f in sorted(d.glob("*.rpf")):
            if f.name.lower() == "dlc.rpf":
                continue
            rel = f.relative_to(GTA).as_posix()
            if rel.lower() not in seen:
                targets.append((d.name, rel))
                seen.add(rel.lower())

    total = 0
    try:
        for lbl, rel in targets:
            p = GTA / rel
            if not p.exists():
                continue
            try:
                with Archive(p, keys=keys) as arch:
                    found: list[tuple[str, str, bytes]] = []
                    walk_archive_for_gxt2(arch, lbl, found)
                batch = []
                for sp, gn, rb in found:
                    for e in parse_gxt2(rb):
                        batch.append((
                            lbl, sp, gn, e.hash_hex, e.text_en, e.text_clean, e.text_norm,
                            int(e.has_placeholder), classify_entry(gn, e.text_clean, e.text_en), 1,
                        ))
                if batch:
                    conn.executemany(
                        """
                        INSERT OR REPLACE INTO entries
                        (dlc_pack, rpf_path, gxt_name, hash_hex, text_en, text_clean, text_norm, has_placeholder, category, is_online)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        batch,
                    )
                    conn.commit()
                    total += len(batch)
                print(f"OK {lbl:20s} ({p.name}): {len(found)} gxt2, {len(batch)} rows", flush=True)
            except Exception as exc:
                print(f"ERR {lbl:20s} ({p.name}): {exc}", flush=True)
    finally:
        conn.close()

    print(f"TOTAL_ADDED={total}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
