"""Deep-inspect nested RPFs in mpHeist4, mpSecurity, mpBattle, mpHeist, mpChristmas2018, update.rpf."""

from __future__ import annotations

import struct
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools" / "gtav-enhanced-rpf"))

from rpf_enhanced.keys import GtaKeys
from rpf_enhanced.rpf import Archive, BinaryFileEntry

GTA = Path(r"C:\Users\Umut\Epic Games\GTAVEnhanced")
KEYS = GtaKeys.from_aes_key((ROOT / "data" / "keys" / "gtav_aes_key.dat").read_bytes())

for rel in [
    "update/x64/dlcpacks/mpHeist4/dlc.rpf",
    "update/x64/dlcpacks/mpSecurity/dlc.rpf",
    "update/x64/dlcpacks/mpBattle/dlc.rpf",
    "update/x64/dlcpacks/mpHeist/dlc.rpf",
    "update/x64/dlcpacks/mpChristmas2018/dlc.rpf",
]:
    p = GTA / rel
    print(f"\n=== {rel} (size={p.stat().st_size}) ===")
    with open(p, "rb") as f:
        hdr = struct.unpack("<IIII", f.read(16))
        print(f"  raw header: ver={hdr[0]:#x} count={hdr[1]} names_len={hdr[2]} enc={hdr[3]:#x}")
    try:
        with Archive(p, keys=KEYS) as arch:
            rpfs = [f.path for f in arch.list_files() if f.name.lower().endswith(".rpf")]
            print(f"  nested rpfs ({len(rpfs)}):", rpfs[:15])
            # Also check dlctext.meta
            for f in arch.list_files():
                if f.name.lower() == "dlctext.meta":
                    print("  dlctext.meta:\n", arch.extract(f).decode("utf-8", errors="replace")[:500])
    except Exception as exc:
        print("  ERROR:", repr(exc))

print("\n=== update/update.rpf -> american_rel.rpf ===")
with Archive(GTA / "update/update.rpf", keys=KEYS) as arch:
    for f in arch.list_files():
        if "american" in f.path.lower():
            print("  found:", f.path, type(f).__name__, "size=", f.file_size, "off=", f.file_offset, "enc=", f.is_encrypted)
            if isinstance(f, BinaryFileEntry):
                try:
                    raw = arch.extract(f)
                    print("   extracted bytes:", len(raw), "magic:", raw[:4])
                    nested = arch.extract_nested(f)
                    print("   nested:", nested, "files:", len(nested.list_files()) if nested else 0)
                except Exception as exc:
                    print("   extract err:", repr(exc))
