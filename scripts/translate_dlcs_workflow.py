"""Dynamic run_workflow script: Context-aware GTA Online mission translator -> SQLite DB."""

import json
import re
import sqlite3
import time
from pathlib import Path

DB_PATH = Path(WORKSPACES[0]) / "data" / "gtav_tr.db"

_META_ONLY_RE = re.compile(r"^[0-9A-F\s_\-:]+$")
_HAS_LOWER_WORD_RE = re.compile(r"[a-z]{2,}")
_SPEAKER_CODE_RE = re.compile(r"^[A-Z0-9_]{3,}$")


def is_real_human_text(s: str) -> bool:
    t = s.strip()
    if len(t) < 3:
        return False
    if _META_ONLY_RE.match(t) or _SPEAKER_CODE_RE.match(t):
        return False
    if not _HAS_LOWER_WORD_RE.search(t):
        letters = re.findall(r"[A-Za-z]+", t)
        if not letters or all(len(w) <= 2 for w in letters):
            return False
    if sum(c.isdigit() for c in t) > len(t) * 0.45:
        return False
    return True


DLC_CONTEXT = {
    "mp2026_01": "GTA Online 2026 Guncellemesi (Kortz Center sanat/muze soygunu, Mr. De Angelis, Alec, gizli operasyonlar, luks suc dunyasi)",
    "mp2025_02": "GTA Online 2025 Kis Guncellemesi (yeni Online gorevleri, soygunlar ve arac/isletme operasyonlari)",
    "mp2025_01": "GTA Online 2025 Yaz Guncellemesi (Money Fronts / isletme ve yeni Online gorevleri)",
    "mp2024_02": "GTA Online Agents of Sabotage (FIB Dosyalari, Jodi Marshall, Pavel, Darnell Bros Konfeksiyon Fabrikasi)",
    "mp2024_01": "GTA Online Bottom Dollar Bounties (Maude ve Jenette Eccles, odul avciligi, Vincent Effenburger sevkiyat gorevleri)",
    "mpHeist4": "GTA Online The Cayo Perico Heist (Pavel, Kosatka denizaltisi, El Rubio, Miguel Madrazo, ada soygunu)",
    "mpSecurity": "GTA Online The Contract (Franklin Clinton, Lamar Davis, Imani, Dr. Dre, Ajans gorevleri)",
    "mpheist3": "GTA Online The Diamond Casino Heist (Lester Crest, Georgina Cheng, Jimmy De Santa, kumarhane soygunu)",
    "mpHeist": "GTA Online Klasik Soygunlar (Lester, Agent 14, Trevor, Fleeca, Prison Break, Humane Labs, Series A, Pacific Standard)",
    "mp2023_02": "GTA Online The Chop Shop & Cluckin' Bell Farm Raid (Yusuf Amir, Jamal, Vincent Effenburger, kartel baskini)",
    "mp2023_01": "GTA Online San Andreas Mercenaries (Charlie Reed, Los Santos Angels, Merryweather operasyonu)",
    "mpChristmas2017": "GTA Online The Doomsday Heist (Lester, Avon Hertz, Cliffford yapay zekasi, Bogdan, IAA, Agent 14)",
    "mpTuner": "GTA Online Los Santos Tuners (Sessanta, KDJ/Moodymann, Oto Tamirhane soygun sozlesmeleri)",
    "mpBattle": "GTA Online After Hours (Gay Tony, Lazlow, English Dave, Gece Kulubu operasyonlari)",
    "mpChristmas3": "GTA Online Los Santos Drug Wars (Dax, Fooliganz, Ron, Mutt, First Dose ve Last Dose gorevleri)",
    "mpVinewood": "GTA Online Diamond Casino & Resort (Agatha Baker, Tao Cheng, Thornton Duggan, kumarhane hikaye gorevleri)",
}

SYSTEM_RULES = """Sen profesyonel bir GTA Online Turkce yerellestirme (localization) editorusun.
GOREV: Asagida verilen ayni GTA Online gorevine/bolumune ait Ingilizce altyazi ve gorev satirlarini DOGRU ANLAM, CUMLE BUTUNLUGU, HIKAYE BUTUNLUGU ve KARAKTER TONU ile dogal Turkceye cevir.

KESIN KURALLAR:
1. HICBIR TOOL CAGIRMA (dosya okuma, komut calistirma vb. YASAK). Tum metin bu promptun icinde; dogrudan cevirip kontrol et ve `finish` aracini cagir.
2. Robotik/kelimesi kelimesine ceviri YASAK. GTA dunyasina yakisan akici, dogal, sokak/suc atmosferine uygun Turkce kullan (or. "smash and grab" -> "kirip dokup kacma isi", "lose the cops" -> "polisleri atlat", "wipe the CCTV" -> "guvenlik kameralarini temizle", "head honcho" -> "buyuk patron", "grade-A" -> "birinci sinif").
3. Yer, kurum, arac ve ozel isimleri Turkceye zorla cevirme, orijinal/bilinen haliyle koru: Los Santos, Blaine County, Vinewood, Kortz Center, LSPD, FIB, IAA, NOOSE, Merryweather, Eyefind, Lifeinvader, Maze Bank, Kosatka, Cayo Perico, Diamond Casino, Cluckin' Bell, Pavel, Lester, Franklin, Lamar, Dr. Dre, El Rubio, Vincent, Jodi, Dax, Trevor, Agent 14, Mr. De Angelis vb.
4. Metinde gecen `{...}` (dinamik isim/sayi yer tutucusu) ve `[KEY]` (tus simgesi) ifadelerini BIREBIR koru, silme veya degistirme!
5. Bir cumle yarim basliyor veya virgul/uc nokta ile devam ediyorsa (or. "...ve bunun icin sana ihtiyacimiz var,"), altyazi devamliligini korumak icin ayni kesinti/akisi Turkcede de dogal tut.
6. Her satirin `id` degerini eksiksiz ve birebir ayni sayida dondur.
7. `finish` cagirmadan once tum cevirilerini hizlica gozden gecir: anlam kaymasi, bozuk Turkce veya eksik yer tutucu kalmasin."""

RESULT_SCHEMA = {
    "type": "object",
    "properties": {
        "translations": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "integer"},
                    "tr": {"type": "string"},
                },
                "required": ["id", "tr"],
            },
        },
        "qc_summary": {"type": "string"},
    },
    "required": ["translations", "qc_summary"],
}


def load_pending_batches(dlcs: list[str], batch_size: int, include_global_obj: bool) -> list[dict]:
    conn = sqlite3.connect(str(DB_PATH), timeout=30)
    try:
        already = {
            r[0] for r in conn.execute("SELECT text_norm FROM translations")
        }
        placeholders = ",".join("?" for _ in dlcs)
        rows = conn.execute(
            f"""
            SELECT dlc_pack, gxt_name, category, text_clean, text_norm
            FROM entries
            WHERE dlc_pack IN ({placeholders})
            ORDER BY dlc_pack, gxt_name, id
            """,
            dlcs,
        ).fetchall()
    finally:
        conn.close()

    # Deduplicate by text_norm while keeping DLC+gxt_name grouping
    grouped: dict[tuple[str, str], list[tuple[str, str]]] = {}
    seen: set[str] = set(already)
    for dlc, gn, cat, clean, norm in rows:
        if not norm or norm in seen:
            continue
        if not is_real_human_text(clean):
            continue
        is_global = gn.lower() == "global.gxt2"
        if is_global and not (include_global_obj and cat == "objective"):
            continue
        seen.add(norm)
        grouped.setdefault((dlc, gn), []).append((norm, clean))

    batches: list[dict] = []
    for (dlc, gn), items in grouped.items():
        total_parts = (len(items) + batch_size - 1) // batch_size
        for part_idx in range(total_parts):
            chunk = items[part_idx * batch_size : (part_idx + 1) * batch_size]
            batches.append({
                "dlc": dlc,
                "gxt": gn,
                "part": part_idx + 1,
                "total_parts": total_parts,
                "items": chunk,  # list[(norm, clean)]
            })
    return batches


def save_translations(dlc: str, mapping: list[tuple[str, str, str]]) -> int:
    if not mapping:
        return 0
    now = time.time()
    conn = sqlite3.connect(str(DB_PATH), timeout=60)
    try:
        conn.execute("PRAGMA busy_timeout=60000;")
        conn.executemany(
            """
            INSERT INTO translations (text_norm, text_clean, text_tr, source, dlc_hint, updated_at)
            VALUES (?, ?, ?, 'ai_reviewed', ?, ?)
            ON CONFLICT(text_norm) DO UPDATE SET
                text_tr = excluded.text_tr,
                source = 'ai_reviewed',
                dlc_hint = COALESCE(excluded.dlc_hint, translations.dlc_hint),
                updated_at = excluded.updated_at
            """,
            [(norm, clean, tr, dlc, now) for norm, clean, tr in mapping],
        )
        conn.executemany(
            """
            UPDATE entries
            SET text_tr = ?, tr_source = 'ai_reviewed', updated_at = ?
            WHERE text_norm = ?
            """,
            [(tr, now, norm) for norm, _, tr in mapping],
        )
        conn.commit()
    finally:
        conn.close()
    return len(mapping)


dlcs = args.get("dlcs", ["mp2026_01", "mp2025_02", "mp2025_01"])
batch_size = int(args.get("batch_size", 85))
concurrency = int(args.get("concurrency", 8))
model_tier = args.get("model", "flash")
include_global_obj = bool(args.get("include_global_obj", True))

phase("Prepare Batches")
batches = load_pending_batches(dlcs, batch_size, include_global_obj)
total_lines = sum(len(b["items"]) for b in batches)
log(f"DLCs={dlcs} -> {len(batches)} batches, {total_lines} unique lines pending (model={model_tier})")


async def translate_one_batch(b: dict) -> dict:
    dlc = b["dlc"]
    gxt = b["gxt"]
    items = b["items"]
    ctx = DLC_CONTEXT.get(dlc, f"GTA Online DLC paketi: {dlc}")
    lines_payload = [{"id": i, "en": clean} for i, (_, clean) in enumerate(items)]

    prompt = (
        f"Translate {dlc}/{gxt} ({b['part']}/{b['total_parts']})\n\n"
        f"{SYSTEM_RULES}\n\n"
        f"BAGLAM: {ctx}\n"
        f"DOSYA: {dlc} / {gxt} (Parca {b['part']}/{b['total_parts']}, {len(items)} satir)\n\n"
        f"CEVRILECEK SATIRLAR (JSON):\n"
        f"{json.dumps(lines_payload, ensure_ascii=False)}\n"
    )

    last_err = None
    for attempt in range(2):
        try:
            res = await agent(
                prompt=prompt,
                schema=RESULT_SCHEMA,
                role=f"TR {dlc}/{gxt} {b['part']}/{b['total_parts']}",
                model=model_tier,
            )
            tr_by_id = {}
            for row in res.get("translations", []):
                idx = row.get("id")
                tr_txt = (row.get("tr") or "").strip()
                if isinstance(idx, int) and 0 <= idx < len(items) and tr_txt:
                    tr_by_id[idx] = tr_txt

            to_save = []
            for i, (norm, clean) in enumerate(items):
                tr_txt = tr_by_id.get(i)
                if tr_txt:
                    to_save.append((norm, clean, tr_txt))

            saved = save_translations(dlc, to_save)
            return {
                "dlc": dlc,
                "gxt": gxt,
                "part": b["part"],
                "expected": len(items),
                "saved": saved,
                "qc": res.get("qc_summary", ""),
                "ok": True,
            }
        except Exception as exc:
            last_err = str(exc)

    return {
        "dlc": dlc,
        "gxt": gxt,
        "part": b["part"],
        "expected": len(items),
        "saved": 0,
        "qc": f"FAILED: {last_err}",
        "ok": False,
    }


phase("Translate Waves")
saved_total = 0
failed_batches = []
quota_hit = False
for wave_idx in range(0, len(batches), concurrency):
    wave = batches[wave_idx : wave_idx + concurrency]
    wave_num = (wave_idx // concurrency) + 1
    total_waves = (len(batches) + concurrency - 1) // concurrency
    log(f"Wave {wave_num}/{total_waves}: starting {len(wave)} batches...")
    results = await parallel(wave, translate_one_batch)
    wave_quota_errors = 0
    for r in results:
        saved_total += r["saved"]
        if not r["ok"] or r["saved"] < r["expected"]:
            failed_batches.append(r)
        if "ResourceExhausted" in r["qc"] or "RESOURCE_EXHAUSTED" in r["qc"] or "429" in r["qc"]:
            wave_quota_errors += 1
    log(f"Wave {wave_num}/{total_waves} done. Cumulative saved={saved_total}/{total_lines}")
    if wave_quota_errors >= max(1, len(wave) // 2):
        log(f"STOPPING EARLY: detected {wave_quota_errors}/{len(wave)} quota/429 errors in wave {wave_num}.")
        quota_hit = True
        break

log(f"FINISHED! Saved {saved_total}/{total_lines} lines. Partial/Failed batches: {len(failed_batches)}, quota_hit={quota_hit}")
if failed_batches:
    for fb in failed_batches[:15]:
        log(f"  WARN: {fb['dlc']}/{fb['gxt']} p{fb['part']} saved={fb['saved']}/{fb['expected']} ({fb['qc'][:140]})")
print(json.dumps({"saved": saved_total, "total": total_lines, "failed_count": len(failed_batches), "quota_hit": quota_hit}))
