"""Read-only GTA V Enhanced (.rpf -> .gxt2) English text extractor.

SAFETY GUARANTEE:
- Strictly READ-ONLY: never writes, modifies, or deletes anything inside the GTA V folder.
- Refuses to execute if GTA5_Enhanced.exe or BattlEye (BEService) is running.
"""

from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

import psutil

ROOT = Path(__file__).resolve().parent.parent
RPF_TOOL_DIR = ROOT / "tools" / "gtav-enhanced-rpf"
if str(RPF_TOOL_DIR) not in sys.path:
    sys.path.insert(0, str(RPF_TOOL_DIR))

from rpf_enhanced.keys import GtaKeys  # noqa: E402
from rpf_enhanced.rpf import Archive, BinaryFileEntry  # noqa: E402

from src.db import DEFAULT_DB_PATH, get_connection  # noqa: E402
from src.gxt2_parser import classify_entry, parse_gxt2  # noqa: E402

BLOCKED_PROCESSES = {
    "gta5_enhanced.exe",
    "gta5_enhanced_be.exe",
    "gta5.exe",
    "playgtav.exe",
    "beservice.exe",
    "beservice_x64.exe",
}

DEFAULT_GTA_DIR = Path(r"C:\Users\Umut\Epic Games\GTAVEnhanced")
KEYS_DIR = ROOT / "data" / "keys"


def check_game_not_running() -> list[str]:
    running: list[str] = []
    for proc in psutil.process_iter(["name"]):
        try:
            name = (proc.info.get("name") or "").lower()
            if name in BLOCKED_PROCESSES:
                running.append(proc.info["name"])
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    return sorted(set(running))


def load_or_extract_keys(gta_dir: Path) -> GtaKeys:
    aes_file = KEYS_DIR / "gtav_aes_key.dat"
    if aes_file.exists() and aes_file.stat().st_size == 32:
        print(f"[KEYS] Yerel AES anahtari yukleniyor: {aes_file}")
        return GtaKeys.from_aes_key(aes_file.read_bytes())

    exe_path = gta_dir / "GTA5_Enhanced.exe"
    if not exe_path.exists():
        raise FileNotFoundError(f"GTA5_Enhanced.exe bulunamadi: {exe_path}")

    print(f"[KEYS] GTA5_Enhanced.exe salt-okunur taraniyor (tek seferlik)...")
    t0 = time.time()
    keys = GtaKeys.from_enhanced_exe(exe_path)
    keys.save(KEYS_DIR)
    print(f"[KEYS] Anahtar cikarildi ve kaydedildi ({time.time() - t0:.1f}s)")
    return keys


def walk_archive_for_gxt2(
    arch: Archive,
    rpf_label: str,
    found: list[tuple[str, str, bytes]],
    depth: int = 0,
) -> None:
    """Recursively find American English .gxt2 files inside an RPF7 archive."""
    if depth > 4:
        return
    for entry in arch.list_files():
        if not isinstance(entry, BinaryFileEntry):
            continue
        p = entry.path.lower()
        name = entry.name.lower()

        if name.endswith(".gxt2"):
            # Keep only English (american) or language-neutral gxt2 files
            if any(
                other in p
                for other in (
                    "french",
                    "german",
                    "italian",
                    "japanese",
                    "korean",
                    "mexican",
                    "polish",
                    "portuguese",
                    "russian",
                    "spanish",
                    "chinese",
                    "chinesesimp",
                )
            ):
                continue
            raw = arch.extract(entry)
            found.append((f"{rpf_label}::{entry.path}", entry.name, raw))
        elif name.endswith(".rpf"):
            # Only descend into language RPFs or nested dlc/lang archives to stay fast
            if any(
                tok in p
                for tok in ("lang", "american", "dlc", "text", "update")
            ) and not any(
                other in name
                for other in (
                    "french",
                    "german",
                    "italian",
                    "japanese",
                    "korean",
                    "mexican",
                    "polish",
                    "portuguese",
                    "russian",
                    "spanish",
                    "chinese",
                )
            ):
                nested = arch.extract_nested(entry)
                if nested is not None:
                    walk_archive_for_gxt2(nested, f"{rpf_label}/{entry.name}", found, depth + 1)


def is_online_dlc(dlc_name: str, gxt_name: str) -> bool:
    d = dlc_name.lower()
    g = gxt_name.lower()
    if d.startswith("mp") or d.startswith("patch202") or "g9ec" in d:
        return True
    if g.startswith("mp") or "online" in g or "heist" in g or "fm_" in g:
        return True
    return False


def discover_target_rpfs(gta_dir: Path) -> list[tuple[str, Path]]:
    targets: list[tuple[str, Path]] = []

    # Base game language archive is inside x64b.rpf (data/lang/american_rel.rpf)
    for rel, label in [
        ("x64b.rpf", "base_x64b"),
        ("update/update.rpf", "update"),
        ("update/update2.rpf", "update2"),
    ]:
        p = gta_dir / rel
        if p.exists():
            targets.append((label, p))

    dlc_root = gta_dir / "update" / "x64" / "dlcpacks"
    if dlc_root.exists():
        for dlc_dir in sorted(dlc_root.iterdir()):
            if not dlc_dir.is_dir():
                continue
            for rpf_file in sorted(dlc_dir.glob("*.rpf")):
                label = dlc_dir.name if rpf_file.name.lower() == "dlc.rpf" else f"{dlc_dir.name}/{rpf_file.stem}"
                targets.append((label, rpf_file))
    return targets


def main() -> int:
    parser = argparse.ArgumentParser(description="Read-only GTA V Enhanced text extractor")
    parser.add_argument("--gta-dir", type=Path, default=DEFAULT_GTA_DIR)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB_PATH)
    parser.add_argument("--online-only", action="store_true", help="Only scan Online DLC packs + update2")
    args = parser.parse_args()

    running = check_game_not_running()
    if running:
        print(
            f"[GUVENLIK ENGELI] Su surecler calisiyor: {', '.join(running)}\n"
            "BattlEye / GTA V Enhanced acikken oyun dosyalarina erisilmez.\n"
            "Lutfen oyunu tamamen kapatip tekrar calistirin.",
            file=sys.stderr,
        )
        return 2

    if not args.gta_dir.exists():
        print(f"[HATA] GTA klasoru bulunamadi: {args.gta_dir}", file=sys.stderr)
        return 1

    keys = load_or_extract_keys(args.gta_dir)
    targets = discover_target_rpfs(args.gta_dir)
    if args.online_only:
        targets = [(lbl, p) for lbl, p in targets if lbl in ("update", "update2") or lbl.lower().startswith(("mp", "patch202"))]

    print(f"[TARAMA] {len(targets)} RPF arsivi salt-okunur taranacak...")
    conn = get_connection(args.db)

    total_gxt = 0
    total_rows = 0
    t_start = time.time()

    try:
        for idx, (dlc_label, rpf_path) in enumerate(targets, 1):
            try:
                with Archive(rpf_path, keys=keys) as arch:
                    found: list[tuple[str, str, bytes]] = []
                    walk_archive_for_gxt2(arch, dlc_label, found)
            except Exception as exc:
                print(f"  [{idx}/{len(targets)}] {dlc_label}: acilamadi ({exc})")
                continue

            if not found:
                continue

            batch: list[tuple] = []
            for rpf_subpath, gxt_name, raw_bytes in found:
                entries = parse_gxt2(raw_bytes)
                if not entries:
                    continue
                total_gxt += 1
                online_flag = 1 if is_online_dlc(dlc_label, gxt_name) else 0
                for e in entries:
                    cat = classify_entry(gxt_name, e.text_clean, e.text_en)
                    batch.append(
                        (
                            dlc_label,
                            rpf_subpath,
                            gxt_name,
                            e.hash_hex,
                            e.text_en,
                            e.text_clean,
                            e.text_norm,
                            1 if e.has_placeholder else 0,
                            cat,
                            online_flag,
                        )
                    )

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
                total_rows += len(batch)
                print(f"  [{idx}/{len(targets)}] {dlc_label}: {len(found)} gxt2, {len(batch)} metin")
    finally:
        conn.close()

    print(
        f"\n[TAMAM] {total_gxt} .gxt2 dosyasindan toplam {total_rows} metin cikarildi "
        f"({time.time() - t_start:.1f}s) -> {args.db}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
