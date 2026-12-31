"""Fast local GTA Online objective & recurring HUD prompt translator (0.05ms, offline).

Handles dynamic GTA Online instructions like:
  - "Leave the area."
  - "Take out the guards."
  - "Help deliver the deposition to the planning room."
  - "Help deliver the weapons to the Mansion."
  - "Go to the airfield."
  - "Deliver the stolen truck to the Hangar."
"""

from __future__ import annotations

import re

# Direct exact matches (normalized lowercase without trailing punctuation)
EXACT_OBJECTIVES: dict[str, str] = {
    "leave the area": "Bölgeden ayrıl.",
    "leave the zone": "Bölgeden çık.",
    "leave the building": "Binadan çık.",
    "leave the facility": "Tesisten çık.",
    "leave the warehouse": "Depodan çık.",
    "leave the hangar": "Hangardan çık.",
    "leave the yacht": "Yattan ayrıl.",
    "leave the casino": "Kumarhaneden çık.",
    "leave the arcade": "Oyun salonundan çık.",
    "leave the agency": "Ajanstan çık.",
    "leave the mansion": "Malikâneden çık.",
    "lose the cops": "Polisleri atlat.",
    "lose the wanted level": "Aranma seviyesini düşür.",
    "lose the pursuers": "Takipçileri atlat.",
    "take out the guards": "Muhafızları etkisiz hale getir.",
    "take out the enemies": "Düşmanları etkisiz hale getir.",
    "take out the targets": "Hedefleri ortadan kaldır.",
    "take out the target": "Hedefi ortadan kaldır.",
    "take out the convoy": "Konvoyu imha et.",
    "take out the driver": "Sürücüyü indir.",
    "take out the pilot": "Pilotu indir.",
    "take out the sniper": "Keskin nişancıyı indir.",
    "take out the security": "Güvenliği etkisiz hale getir.",
    "take out the merryweather mercenaries": "Merryweather paralı askerlerini indir.",
    "clear the area": "Bölgeyi temizle.",
    "clear out the area": "Bölgeyi temizle.",
    "clear the guards": "Muhafızları temizle.",
    "clear the enemies": "Düşmanları temizle.",
    "go to the airfield": "Havaalanına git.",
    "go to the airport": "Havalimanına git.",
    "go to the docks": "Rıhtıma git.",
    "go to the warehouse": "Depoya git.",
    "go to the hangar": "Hangara git.",
    "go to the bunker": "Sığınağa git.",
    "go to the facility": "Tesise git.",
    "go to the casino": "Kumarhaneye git.",
    "go to the mansion": "Malikâneye git.",
    "go to the planning room": "Planlama odasına git.",
    "go to the computer terminal": "Bilgisayar terminaline git.",
    "go to the terminal": "Terminale git.",
    "go to the drop off": "Teslimat noktasına git.",
    "go to the meeting point": "Buluşma noktasına git.",
    "go to the pickup point": "Alım noktasına git.",
    "go to the extraction point": "Tahliye noktasına git.",
    "go to the helipad": "Helikopter pistine git.",
    "go to the safehouse": "Güvenli eve git.",
    "go to the garage": "Garaja git.",
    "go to the auto shop": "Oto tamirhaneye git.",
    "go to the nightclub": "Gece kulübüne git.",
    "go to the agency": "Ajansa git.",
    "go to the arcade": "Oyun salonuna git.",
    "go to the submarine": "Denizaltıya git.",
    "go to the kosatka": "Kosatka'ya git.",
    "go to the roof": "Çatıya çık.",
    "go to the basement": "Bodruma in.",
    "go to the vault": "Kasaya git.",
    "go to the office": "Ofise git.",
    "go to the pier": "İskeleye git.",
    "go to the beach": "Sahile git.",
    "go to the alley": "Ara sokağa git.",
    "return to the hangar": "Hangara dön.",
    "return to the mansion": "Malikâneye dön.",
    "return to the planning room": "Planlama odasına dön.",
    "return to the facility": "Tesise dön.",
    "return to the bunker": "Sığınağa dön.",
    "return to the nightclub": "Gece kulübüne dön.",
    "return to the arcade": "Oyun salonuna dön.",
    "return to the agency": "Ajansa dön.",
    "return to the kosatka": "Kosatka'ya dön.",
    "return to the auto shop": "Oto tamirhaneye dön.",
    "return to the garage": "Garaja dön.",
    "return to the vehicle": "Araca dön.",
    "wait for your team": "Ekibini bekle.",
    "wait for the others": "Diğerlerini bekle.",
    "wait for the pilot": "Pilotu bekle.",
    "wait for the signal": "Sinyali bekle.",
    "wait for the target": "Hedefi bekle.",
    "wait for instructions": "Talimatları bekle.",
    "wait for backup": "Takviye ekibi bekle.",
    "get back in the vehicle": "Araca geri bin.",
    "get in the vehicle": "Araca bin.",
    "get in the car": "Arabaya bin.",
    "get in the van": "Minibüse bin.",
    "get in the truck": "Kamyona bin.",
    "get in the helicopter": "Helikoptere bin.",
    "get in the chopper": "Helikoptere bin.",
    "get in the plane": "Uçağa bin.",
    "get in the boat": "Tekneye bin.",
    "get on the bike": "Motosiklete bin.",
    "follow the leader": "Lideri takip et.",
    "follow the vehicle": "Aracı takip et.",
    "follow the target": "Hedefi takip et.",
    "hack the terminal": "Terminali hackle.",
    "hack the keypad": "Tuş takımını hackle.",
    "hack the laptop": "Dizüstü bilgisayarı hackle.",
    "hack the computer": "Bilgisayarı hackle.",
    "hack the security system": "Güvenlik sistemini hackle.",
    "destroy the target": "Hedefi imha et.",
    "destroy the vehicles": "Araçları imha et.",
    "destroy the truck": "Kamyonu imha et.",
    "destroy the helicopter": "Helikopteri düşür.",
    "destroy the cameras": "Kameraları imha et.",
    "destroy the generators": "Jeneratörleri imha et.",
    "destroy the supplies": "Malzemeleri imha et.",
    "escape the area": "Bölgeden kaç.",
    "escape the cops": "Polislerden kaç.",
    "escape the island": "Adadan kaç.",
    "escape the building": "Binadan kaç.",
    "protect the target": "Hedefi koru.",
    "protect the vehicle": "Aracı koru.",
    "protect the buyer": "Alıcıyı koru.",
    "protect the pilot": "Pilotu koru.",
    "protect the driver": "Sürücüyü koru.",
    "search the area": "Bölgeyi ara.",
    "search the building": "Binayı ara.",
    "search the guards": "Muhafızların üzerini ara.",
    "take a photo": "Fotoğraf çek.",
    "photograph the target": "Hedefin fotoğrafını çek.",
    "deliver the cargo": "Kargoyu teslim et.",
    "deliver the package": "Paketi teslim et.",
    "deliver the vehicle": "Aracı teslim et.",
    "deliver the supplies": "Malzemeleri teslim et.",
    "deliver the weapons": "Silahları teslim et.",
    "deliver the goods": "Malları teslim et.",
    "deliver the loot": "Ganimeti teslim et.",
    "deliver the evidence": "Kanıtı teslim et.",
    "deliver the deposition": "İfade tutanağını teslim et.",
    "deliver the documents": "Belgeleri teslim et.",
    "deliver the intel": "İstihbaratı teslim et.",
    "deliver the equipment": "Ekipmanı teslim et.",
    "deliver the target": "Hedefi teslim et.",
    "deliver the prisoner": "Mahkûmu teslim et.",
    "deliver the painting": "Tabloyu teslim et.",
    "deliver the art": "Sanat eserini teslim et.",
    "deliver the cash": "Parayı teslim et.",
    "deliver the gold": "Altını teslim et.",
    "deliver the diamonds": "Elmasları teslim et.",
    "deliver the drugs": "Uyuşturucuyu teslim et.",
    "help deliver the weapons to the mansion": "Silahların Malikâne'ye teslim edilmesine yardım et.",
    "help deliver the deposition to the planning room": "İfade tutanağının planlama odasına teslim edilmesine yardım et.",
    "help deliver the supplies to the bunker": "Malzemelerin sığınağa teslim edilmesine yardım et.",
    "help deliver the cargo to the warehouse": "Kargonun depoya teslim edilmesine yardım et.",
    "help deliver the equipment to the facility": "Ekipmanın tesise teslim edilmesine yardım et.",
    "help deliver the weapons to the buyers": "Silahların alıcılara teslim edilmesine yardım et.",
    "help deliver the goods to the drop off": "Malların teslimat noktasına ulaştırılmasına yardım et.",
    "restart at checkpoint": "Kontrol noktasından yeniden başla.",
}

# Noun glossary for dynamic templates
_NOUNS: dict[str, str] = {
    "deposition": "ifade tutanağı",
    "weapons": "silahlar",
    "weapon": "silah",
    "equipment": "ekipman",
    "supplies": "malzemeler",
    "cargo": "kargo",
    "package": "paket",
    "packages": "paketler",
    "goods": "mallar",
    "loot": "ganimet",
    "cash": "nakit",
    "money": "para",
    "gold": "altın",
    "diamonds": "elmaslar",
    "documents": "belgeler",
    "intel": "istihbarat",
    "evidence": "kanıt",
    "painting": "tablo",
    "artwork": "sanat eseri",
    "drugs": "uyuşturucu",
    "product": "ürün",
    "vehicle": "araç",
    "vehicles": "araçlar",
    "stolen vehicle": "çalıntı araç",
    "car": "araba",
    "van": "minibüs",
    "truck": "kamyon",
    "trailer": "römork",
    "bus": "otobüs",
    "plane": "uçak",
    "helicopter": "helikopter",
    "chopper": "helikopter",
    "boat": "tekne",
    "bike": "motosiklet",
    "insurgent": "Insurgent",
    "keycard": "giriş kartı",
    "keys": "anahtarlar",
    "hazmat suit": "koruyucu tulum",
    "vinyl": "plak",
    "server": "sunucu",
    "servers": "sunucular",
    "hard drive": "sabit disk",
    "target": "hedef",
    "targets": "hedefler",
    "guard": "muhafız",
    "guards": "muhafızlar",
    "enemies": "düşmanlar",
    "buyer": "alıcı",
    "buyers": "alıcılar",
    "customer": "müşteri",
    "client": "müşteri",
    "prisoner": "mahkûm",
    "witness": "tanık",
    "hostage": "rehine",
    "pilot": "pilot",
    "driver": "sürücü",
    "hacker": "hacker",
}

_PLACES: dict[str, str] = {
    "planning room": "planlama odasına",
    "mansion": "Malikâne'ye",
    "your mansion": "Malikânene",
    "hangar": "Hangara",
    "warehouse": "Depoya",
    "bunker": "Sığınağa",
    "facility": "Tesise",
    "auto shop": "Oto Tamirhane'ye",
    "nightclub": "Gece Kulübü'ne",
    "nightclub garage": "Gece Kulübü Garajına",
    "agency": "Ajans'a",
    "arcade": "Oyun Salonu'na",
    "casino": "Kumarhane'ye",
    "drop off": "teslimat noktasına",
    "drop-off": "teslimat noktasına",
    "drop offs": "teslimat noktalarına",
    "drop-offs": "teslimat noktalarına",
    "buyers": "alıcılara",
    "buyer": "alıcıya",
    "customer": "müşteriye",
    "client": "müşteriye",
    "airfield": "havaalanına",
    "airport": "havalimanına",
    "docks": "rıhtıma",
    "pier": "iskeleye",
    "garage": "garaja",
    "office": "ofise",
    "vault": "kasaya",
    "safehouse": "güvenli eve",
    "meeting point": "buluşma noktasına",
    "extraction point": "tahliye noktasına",
    "pickup point": "alım noktasına",
    "helipad": "helikopter pistine",
    "kosatka": "Kosatka'ya",
    "submarine": "denizaltıya",
    "final drop off": "son teslimat noktasına",
    "final drop-off": "son teslimat noktasına",
    "kortz center": "Kortz Center'a",
    "art studio": "Sanat Atölyesi'ne",
    "computer terminal": "bilgisayar terminaline",
    "terminal": "terminale",
}

_TEMPLATES: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"^help deliver (?:the |a |an )?(stolen )?(.+?) to (?:the |your )?(.+?)\.?$", re.I), "help_deliver"),
    (re.compile(r"^deliver (?:the |a |an )?(stolen )?(.+?) to (?:the |your )?(.+?)\.?$", re.I), "deliver_to"),
    (re.compile(r"^steal (?:the |a |an )?(.+?)\.?$", re.I), "steal"),
    (re.compile(r"^go to (?:the |your )?(.+?)\.?$", re.I), "go_to"),
    (re.compile(r"^head to (?:the |your )?(.+?)\.?$", re.I), "go_to"),
    (re.compile(r"^return to (?:the |your )?(.+?)\.?$", re.I), "return_to"),
    (re.compile(r"^take out (?:the |all )?(.+?)\.?$", re.I), "take_out"),
    (re.compile(r"^eliminate (?:the |all )?(.+?)\.?$", re.I), "eliminate"),
    (re.compile(r"^destroy (?:the |all )?(.+?)\.?$", re.I), "destroy"),
    (re.compile(r"^protect (?:the |your )?(.+?)\.?$", re.I), "protect"),
    (re.compile(r"^collect (?:the |all )?(.+?)\.?$", re.I), "collect"),
    (re.compile(r"^pick up (?:the )?(.+?)\.?$", re.I), "pickup"),
    (re.compile(r"^retrieve (?:the )?(.+?)\.?$", re.I), "retrieve"),
]


def _acc(word: str) -> str:
    """Apply Turkish accusative suffix (-(y)ı/i/u/ü) for natural dynamic objectives."""
    low = word.lower()
    if low.endswith(("lar", "ler")):
        return word + ("ı" if low.endswith("lar") else "i")
    # Common already-known irregular/proper forms
    overrides = {
        "kargo": "kargoyu",
        "tablo": "tabloyu",
        "uyuşturucu": "uyuşturucuyu",
        "araba": "arabayı",
        "alıcı": "alıcıyı",
        "sürücü": "sürücüyü",
        "müşteri": "müşteriyi",
        "tanık": "tanığı",
        "uçak": "uçağı",
        "araç": "aracı",
        "ekipman": "ekipmanı",
        "ganimet": "ganimeti",
        "kanıt": "kanıtı",
        "paket": "paketi",
        "nakit": "nakiti",
        "para": "parayı",
        "altın": "altını",
        "kamyon": "kamyonu",
        "otobüs": "otobüsü",
        "minibüs": "minibüsü",
        "tekne": "tekneyi",
        "motosiklet": "motosikleti",
        "helikopter": "helikopteri",
        "hedef": "hedefi",
        "muhafız": "muhafızı",
        "mahkûm": "mahkûmu",
        "rehine": "rehineyi",
        "pilot": "pilotu",
        "hacker": "hackerı",
        "sunucu": "sunucuyu",
        "römork": "römorku",
        "plak": "plağı",
        "ürün": "ürünü",
        "silah": "silahı",
        "ifade tutanağı": "ifade tutanağını",
        "giriş kartı": "giriş kartını",
        "sanat eseri": "sanat eserini",
        "koruyucu tulum": "koruyucu tulumu",
        "sabit disk": "sabit diski",
        "istihbarat": "istihbaratı",
        "insurgent": "Insurgent'ı",
    }
    if low in overrides:
        res = overrides[low]
        return res[:1].upper() + res[1:] if word[:1].isupper() else res
    for suffix, rep in overrides.items():
        if low.endswith(" " + suffix):
            return word[: len(word) - len(suffix)] + rep
    # Simple vowel harmony fallback
    vowels = [c for c in low if c in "aıeiouöü"]
    last_v = vowels[-1] if vowels else "i"
    if last_v in "aı":
        suf = "yı" if low[-1] in "aıeiouöü" else "ı"
    elif last_v in "ei":
        suf = "yi" if low[-1] in "aıeiouöü" else "i"
    elif last_v in "ou":
        suf = "yu" if low[-1] in "aıeiouöü" else "u"
    else:
        suf = "yü" if low[-1] in "aıeiouöü" else "ü"
    return word + suf


def _clean_key(s: str) -> str:
    s = s.lower().strip()
    s = s.replace("-", " ").replace(".", "").replace("!", "").replace("?", "")
    s = re.sub(r"\s+", " ", s)
    return s


def _tr_noun(raw: str) -> str | None:
    k = _clean_key(raw)
    if k in _NOUNS:
        return _NOUNS[k]
    if k.startswith("stolen ") and k[7:] in _NOUNS:
        return f"çalıntı {_NOUNS[k[7:]]}"
    return None


def _tr_place(raw: str) -> str | None:
    k = _clean_key(raw)
    if k in _PLACES:
        return _PLACES[k]
    return None


def translate_objective_local(text_en: str) -> str | None:
    """Return instant natural Turkish for common GTA Online objectives, else None."""
    key = _clean_key(text_en)
    if not key:
        return None

    direct = EXACT_OBJECTIVES.get(key)
    if direct:
        return direct

    for pat, kind in _TEMPLATES:
        m = pat.match(text_en.strip())
        if not m:
            continue
        if kind == "help_deliver":
            stolen, obj_raw, dst_raw = bool(m.group(1)), m.group(2), m.group(3)
            obj = _tr_noun(obj_raw)
            dst = _tr_place(dst_raw)
            if obj and dst:
                prefix = "Çalıntı " if stolen else ""
                body = f"{prefix}{obj}".strip()
                body = body[:1].upper() + body[1:]
                return f"{body} teslimatının {dst} ulaştırılmasına yardım et."
            if dst and not obj_raw.strip():
                return f"Teslimatın {dst} ulaştırılmasına yardım et."
        elif kind == "deliver_to":
            stolen, obj_raw, dst_raw = bool(m.group(1)), m.group(2), m.group(3)
            obj = _tr_noun(obj_raw)
            dst = _tr_place(dst_raw)
            if obj and dst:
                body = f"çalıntı {obj}" if stolen else obj
                acc = _acc(body)
                acc = acc[:1].upper() + acc[1:]
                return f"{acc} {dst} teslim et."
        elif kind == "go_to":
            dst = _tr_place(m.group(1))
            if dst:
                return f"{dst.capitalize()} git."
        elif kind == "return_to":
            dst = _tr_place(m.group(1))
            if dst:
                return f"{dst.capitalize()} dön."
        elif kind == "steal":
            obj = _tr_noun(m.group(1))
            if obj:
                acc = _acc(obj)
                return f"{acc[:1].upper() + acc[1:]} çal."
        elif kind == "take_out":
            obj = _tr_noun(m.group(1))
            if obj:
                acc = _acc(obj)
                return f"{acc[:1].upper() + acc[1:]} etkisiz hale getir."
        elif kind == "eliminate":
            obj = _tr_noun(m.group(1))
            if obj:
                acc = _acc(obj)
                return f"{acc[:1].upper() + acc[1:]} ortadan kaldır."
        elif kind == "destroy":
            obj = _tr_noun(m.group(1))
            if obj:
                acc = _acc(obj)
                return f"{acc[:1].upper() + acc[1:]} imha et."
        elif kind == "protect":
            obj = _tr_noun(m.group(1))
            if obj:
                acc = _acc(obj)
                return f"{acc[:1].upper() + acc[1:]} koru."
        elif kind == "collect":
            obj = _tr_noun(m.group(1))
            if obj:
                acc = _acc(obj)
                return f"{acc[:1].upper() + acc[1:]} topla."
        elif kind == "pickup":
            obj = _tr_noun(m.group(1))
            if obj:
                acc = _acc(obj)
                return f"{acc[:1].upper() + acc[1:]} al."
        elif kind == "retrieve":
            obj = _tr_noun(m.group(1))
            if obj:
                acc = _acc(obj)
                return f"{acc[:1].upper() + acc[1:]} geri al."
    return None
