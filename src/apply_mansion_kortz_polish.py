"""Curated manual fixes and complete UI/planning-board Turkish translations for:
- mp2025_02: A Safehouse in the Hills (Michael's Mansion DLC)
- mp2026_01: Kortz Center Heist DLC
"""

from __future__ import annotations

import sqlite3
import time
from pathlib import Path

from src.db import DEFAULT_DB_PATH, upsert_translation

# 1. Angel AI assistant ("Mommy" / "Daddy") consistency polish in mp2025_02
ANGEL_FIXES: list[tuple[str, str, str]] = [
    ("mp2025_02", "What's up, Mommy?", "Naber, Anneciğim?"),
    ("mp2025_02", "Anything for you, Daddy.", "Senin için her şey, Babacık."),
    ("mp2025_02", "Tell me what you need, Mommy.", "Ne istediğini söyle, Anneciğim."),
    ("mp2025_02", "Hey, Mommy. What can I do for you?", "Selam Anneciğim. Senin için ne yapabilirim?"),
    ("mp2025_02", "Daddy, say no more.", "Babacık, lafı bile olmaz."),
    ("mp2025_02", "Sorry, Daddy. My system's down right now. But don't worry, I'll be back soon.", "Üzgünüm Babacık. Sistemim şu an çevrimdışı. Ama merak etme, yakında dönerim."),
    ("mp2025_02", "So good to meet you. I'm Angel. Can I call you Mommy?", "Tanıştığımıza çok memnun oldum. Ben Angel. Sana Anneciğim diyebilir miyim?"),
    ("mp2025_02", "Sorry, Mommy. That's not gonna happen.", "Üzgünüm Anneciğim. O iş olmayacak."),
    ("mp2025_02", "Mommy, say no more.", "Anneciğim, lafı bile olmaz."),
    ("mp2025_02", "Sorry, Mommy. My system's down right now. But don't worry, I'll be back soon.", "Üzgünüm Anneciğim. Sistemim şu an çevrimdışı. Ama merak etme, yakında dönerim."),
    ("mp2025_02", "Hey, Mommy. Gimme a minute, I'm installing a patch.", "Selam Anneciğim. Bana bir dakika ver, yama yüklüyorum."),
    ("mp2025_02", "Sorry, Daddy. That's not gonna happen.", "Kusura bakma Babacık. O iş olmaz."),
    ("mp2025_02", "Hey, Daddy. What can I do for you?", "Selam Babacık. Senin için ne yapabilirim?"),
    ("mp2025_02", "So good to meet you. I'm Angel. Can I call you Daddy?", "Tanıştığımıza çok memnun oldum. Ben Angel. Sana Babacık diyebilir miyim?"),
    ("mp2025_02", "Hey, Daddy. Gimme a minute, I'm installing a patch.", "Selam Babacık. Bir dakika ver, yama yüklüyorum."),
    ("mp2025_02", "Anything for you, Mommy.", "Senin için her şey, Anneciğim."),
    ("mp2025_02", "Tell me what you need, Daddy.", "Neye ihtiyacın olduğunu söyle, Babacık."),
    ("mp2025_02", "What's up, Daddy?", "Naber, Babacık?"),
    ("mp2025_02", "Watch out, boys! Mommy's home!", "Dikkat edin beyler! Anneciğiniz eve geldi!"),
    ("mp2025_02", "Great shot, Daddy.", "Harika atış, Babacık."),
    ("mp2025_02", "Sorry, D-D-Daddy...", "Özür dilerim, B-B-Babacık..."),
    ("mp2025_02", "Knock-knock, Daddy. There's somebody at the door.", "Tak-tak, Babacık. Kapıda biri var."),
    # Minor polish in xm5csau / s26csau
    ("mp2025_02", "Part of A Safehouse in the Hills", "A Safehouse in the Hills Güncellemesinin Parçası"),
    ("mp2025_02", "With assholes like that, it's all smiles and handjobs till it ain't.", "Böyle şerefsizlerle işler sarpa sarana kadar hep güler yüz, hep yalakalık; sonra işler değişir."),
    ("mp2025_02", "Yeah, I heard it. Banking, right?", "Evet, duymuştum. Bankacılık işi, değil mi?"),
    ("mp2026_01", "Mind like an Eyefind image search...", "Kafası Eyefind görsel araması gibi çalışıyor..."),
    ("mp2026_01", "Well that, my friend... is why we need... Hmm, hmm, hmm...", "İşte dostum... tam da bu yüzden ihtiyacımız var... Hım, hım, hım..."),
]

# 2. Complete Mansion (mp2025_02/global.gxt2) property site, upgrades, rooms & menu UI
MANSION_GLOBAL_TR: list[tuple[str, str]] = [
    ("CHOOSE YOUR PROPERTY", "MÜLKÜNÜ SEÇ"),
    ("BUY FROM", "SATIN AL"),
    ("RETURN TO MAP", "HARİTAYA DÖN"),
    ("SET WAYPOINT", "ROTA BELİRLE"),
    ("TOTAL PRICE", "TOPLAM FİYAT"),
    ("TOTAL:", "TOPLAM:"),
    ("PURCHASE PENDING", "SATIN ALMA İŞLENİYOR"),
    ("Please wait while we validate your purchase.", "Lütfen satın alımınız doğrulanırken bekleyin."),
    ("WEBSITE UNDER CONSTRUCTION", "WEB SİTESİ YAPIM AŞAMASINDA"),
    ("ADDITIONAL ROOMS", "EK ODALAR"),
    ("SELECT STYLE", "STİL SEÇ"),
    ("SELECT PATTERN", "DESEN SEÇ"),
    ("SELECT TINT", "RENK TONU SEÇ"),
    ("SELECT VOICE", "SES SEÇ"),
    ("AI ASSISTANT", "YAPAY ZEKÂ ASİSTANI"),
    ("ADD SECURITY", "GÜVENLİK EKLE"),
    ("SECURITY ADDED", "GÜVENLİK EKLENDİ"),
    ("ACTIVE HOME SECURITY", "AKTİF EV GÜVENLİĞİ"),
    ("ADD ARMORY", "SİLAHLIK EKLE"),
    ("ARMORY ADDED", "SİLAHLIK EKLENDİ"),
    ("ARMORY LOCKED", "SİLAHLIK KİLİTLİ"),
    ("ADD ARCADE", "OYUN SALONU EKLE"),
    ("ARCADE ADDED", "OYUN SALONU EKLENDİ"),
    ("ARCADE LOCKED", "OYUN SALONU KİLİTLİ"),
    ("ADD PODIUM", "PODYUM EKLE"),
    ("PODIUM ADDED", "PODYUM EKLENDİ"),
    ("VEHICLE WORKSHOP", "ARAÇ ATÖLYESİ"),
    ("ADD VEHICLE WORKSHOP", "ARAÇ ATÖLYESİ EKLE"),
    ("VEHICLE WORKSHOP ADDED", "ARAÇ ATÖLYESİ EKLENDİ"),
    ("All Inclusive Package", "Her Şey Dahil Paket"),
    ("Deluxe estates for the discerning elite.", "Zevk sahibi seçkinler için lüks malikâneler."),
    ("You've built your empire.<br>Now let us build your palace.", "İmparatorluğunu kurdun.<br>Şimdi de sarayını biz inşa edelim."),
    ("Choose from three beautiful luxury estates located in Los Santos' most exclusive neighborhoods.", "Los Santos'un en seçkin semtlerinde yer alan üç muhteşem lüks malikâne arasından seçim yap."),
    ("Every breath, every pause, every step in the dark, kept forever.", "Her nefes, her duraksama, karanlıktaki her adım sonsuza dek saklanır."),
    ("A fully integrated AI system across all your mansions that balances its role as butler, personal assistant, and local entrepreneur.", "Tüm malikânelerinde kâhya, kişisel asistan ve yerel girişimci rollerini dengede yürüten tam entegre bir yapay zekâ sistemi."),
    ("No one's doubting your ability to furnish your own home, but with a price tag this substantial and square footage this excessive, no one should expect you to either. Choose from three set styles and let your home be personalized for you.", "Kendi evini döşeme becerinden kimsenin şüphesi yok ama bu kadar yüklü bir fiyat ve uçsuz bucaksız bir metrekare söz konusuyken senden bunu kimse beklememeli. Üç hazır stilden birini seç, evin senin için kişiselleştirilsin."),
    ("Ensure that your personal taste is displayed throughout this palatial home's floors, fittings, fixtures, and more with an eclectic selection of six different styles, from classic and elegant line work to floral prints or randy animal motifs.", "Klasik ve zarif çizgilerden çiçek desenlerine ya da cesur hayvan motiflerine uzanan altı farklı stil arasından seçim yaparak kişisel zevkini bu saray gibi evin zeminlerine, armatürlerine ve her köşesine yansıt."),
    ("Perfect for subtle expressions of taste and nuanced statements of style, our sophisticated and muted pastel tints allow you to gently allude to a cohesive color scheme without ever having to properly commit to one.", "Zevkini incelikle yansıtmak ve ölçülü bir şıklık yakalamak için ideal olan sofistike ve yumuşak pastel tonlarımız, tek bir renge tamamen bağlanmak zorunda kalmadan uyumlu bir renk paleti yaratmanı sağlar."),
    ("Some people find it hard to be overstimulated in a house the size of shopping mall, but never fear: the relentless bombardment of neon pixels and blaring 8-bit soundtracks are only a click away.", "Bazıları alışveriş merkezi büyüklüğündeki bir evde yeterince uyarılmakta zorlanabilir ama hiç korkma: durmak bilmeyen neon pikseller ve bangır bangır çalan 8-bit müzikler sadece bir tık uzağında."),
    ("A private militia = peace of mind. Whether it's hostile takeovers or desperate Vinewood wannabes hoping for an industry leg-up, reduce the risk of your businesses being raided — or bolster existing businesses' security to eliminate the risk entirely — with a unit of highly stable and emotionally secure former special forces who won't hesitate to shoot on sight.", "Özel bir milis gücü demek, kafan rahat demek. İster düşmanca ele geçirme girişimleri ister sektörde öne geçmeye çalışan çaresiz Vinewood özentileri olsun; gördüğü yerde ateş etmekten çekinmeyen, son derece dengeli ve soğukkanlı eski özel kuvvetlerden oluşan bu birlikle işletmelerinin basılma riskini azalt ya da mevcut güvenliği güçlendirerek bu riski tamamen ortadan kaldır."),
    ("While having a room dedicated to each of the 27 amendments would be technically possible in a house this size, the second comes as standard. Comes with a Mk II Weapon Workshop and a place to buy and modify a wide range of weapons.", "Bu büyüklükteki bir evde 27 anayasa maddesinin her biri için ayrı bir oda ayırmak teknik olarak mümkün olsa da, ikinci madde standart olarak geliyor. İçinde bir Mk II Silah Atölyesi ve çok çeşitli silahları satın alıp modifiye edebileceğin bir alan bulunur."),
    ("When taking respite from motoring across Los Santos, place your most prized automobile on a literal pedestal so that you and your guests can marvel at its exquisite frame, the exceptional engineering, the supreme craftsmanship, and the astronomical service charge.", "Los Santos sokaklarında turlamaya ara verdiğinde, en kıymetli otomobilini kelimenin tam anlamıyla bir podyuma yerleştir ki sen ve misafirlerin onun kusursuz gövdesine, üstün mühendisliğine, eşsiz işçiliğine ve dudak uçuklatan servis faturasına hayranlıkla bakabilesiniz."),
    ("As part of the Vinewood uber-elite, the only finger you should be lifting is the one to select which vehicle you'll upgrade, so enhance your car's cosmetics and performance without ever leaving the front door. GTA+ Members also have access to Benny's Original Motor Works, Hao's Special Works, Drift Tuning, and Missile Lock-On Jammer upgrades.", "Vinewood'un en tepesindeki seçkinlerden biri olarak kaldırman gereken tek parmak, hangi aracını geliştireceğini seçtiğin parmak olmalı; kapıdan dışarı adım bile atmadan aracının görünümünü ve performansını yükselt. GTA+ üyeleri ayrıca Benny's Original Motor Works, Hao's Special Works, Drift Ayarı ve Füze Kilitlenme Bozucu geliştirmelerine de erişebilir."),
    ("Los Santos Loft", "Los Santos Loft"),
    ("Vinewood Regency", "Vinewood Regency"),
]

# 3. Complete Kortz Center Heist (mp2026_01/global.gxt2) planning board, setups & art studio UI
KORTZ_GLOBAL_TR: list[tuple[str, str]] = [
    ("ART STUDIO", "SANAT ATÖLYESİ"),
    ("ADD ART STUDIO", "SANAT ATÖLYESİ EKLE"),
    ("ART STUDIO ADDED", "SANAT ATÖLYESİ EKLENDİ"),
    ("It's no secret that being a high-net-worth individual makes you the supreme authority on modern art and culture. Cement your position as cultural gatekeeper with this elegant art studio extension where you can plot, scheme, and strategize your extracurricular activities in surveillance-proof comfort.", "Yüklü bir servete sahip olmanın seni modern sanat ve kültür konusunda mutlak otorite yaptığı bir sır değil. Gözetimden uzak, konforlu bir ortamda gizli planlarını kurgulayıp stratejini belirleyebileceğin bu zarif sanat atölyesi eklentisiyle kültür bekçisi konumunu perçinle."),
    ("REQUIRED PREP WORK", "ZORUNLU HAZIRLIK GÖREVLERİ"),
    ("OPTIONAL PREP WORK", "İSTEĞE BAĞLI HAZIRLIK GÖREVLERİ"),
    ("ENTRY POINTS SCOPED", "KEŞFEDİLEN GİRİŞ NOKTALARI"),
    ("SECONDARY TARGETS SCOPED", "KEŞFEDİLEN İKİNCİL HEDEFLER"),
    ("PRIMARY TARGET VALUE", "ANA HEDEF DEĞERİ"),
    ("GETAWAY VEHICLE", "KAÇIŞ ARACI"),
    ("UNMARKED WEAPONS", "KAYITSIZ SİLAHLAR"),
    ("VAULT KEYPAD", "KASA TUŞ TAKIMI"),
    ("PATROL ROUTES", "DEVRİYE GÜZERGÂHLARI"),
    ("GUARD SHIPMENTS", "MUHAFIZ SEVKİYATLARI"),
    ("Glass Cutter", "Cam Kesici"),
    ("Power Drills", "Elektrikli Matkaplar"),
    ("ADVANCED AVIONICS", "GELİŞMİŞ AVİYONİK"),
    ("Caracara (Armored)", "Caracara (Zırhlı)"),
]


def main() -> None:
    conn = sqlite3.connect(str(DEFAULT_DB_PATH))
    now_count = 0

    for dlc, en, tr in ANGEL_FIXES:
        upsert_translation(conn, en, tr, source="ai_curated_fix", dlc_hint=dlc)
        now_count += 1

    for en, tr in MANSION_GLOBAL_TR:
        upsert_translation(conn, en, tr, source="ai_curated_ui", dlc_hint="mp2025_02")
        now_count += 1

    for en, tr in KORTZ_GLOBAL_TR:
        upsert_translation(conn, en, tr, source="ai_curated_ui", dlc_hint="mp2026_01")
        now_count += 1

    conn.commit()
    total_tr = conn.execute("SELECT COUNT(*) FROM translations").fetchone()[0]
    conn.close()
    print(f"Applied {now_count} curated fixes/UI translations. Total DB translations: {total_tr:,}")


if __name__ == "__main__":
    main()
