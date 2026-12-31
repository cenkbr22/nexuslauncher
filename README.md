# Nexus Launcher

Ultra-hızlı, **Rust + Tauri v2 + React** tabanlı çoklu hesap destekli **Epic Games & Fortnite Launcher**.

## Öne Çıkan Özellikler

### 1. Çoklu Hesap & Kalıcı Device Auth Kasası
- **Tarayıcıdan Yetkilendirme (Switch Device Code Flow):** Tarayıcıyı otomatik açar, arka planda onayı takip eder ve iOS istemcisi üzerinden kalıcı `deviceAuth` (`account_id`, `device_id`, `secret`) oluşturur.
- **Alternatif Girişler:** 32 haneli `exchange_code` yapıştırarak veya mevcut `Device Auth` yedeğini içe aktararak hesap ekleme.
- **Windows DPAPI Şifreleme:** Tüm hesap gizli anahtarları (`secret`) ve önbelleğe alınan tokenlar Windows DPAPI (`CryptProtectData`) ile yalnızca aktif Windows kullanıcı oturumu tarafından çözülebilecek şekilde şifreli saklanır.
- **Aktif Skin Avatarı & Profil Senkronizasyonu:** Her hesabın aktif Fortnite kıyafet ikonu, nadirlik rengi ve oturum sağlığı otomatik çekilir.

### 2. Tek Tıkla Exchange Kodu, Web Giriş & Token Araçları
- **Exchange Kodu:** 5 dakikalık geri sayım ile tek tıkla kopyalama ve yenileme.
- **Tek Tıkla Web Giriş:** Şifre/2FA girmeden `epicgames.com/id/exchange?exchangeCode=...` üzerinden tarayıcıda doğrudan seçili hesapla oturum açma.
- **CMD & Geliştirici Araçları:** Tek tıkla Fortnite CMD başlatma komutu üretme + maskeli `Device Auth`, `eg1` ve `Launcher` erişim token görüntüleyici.

### 3. Kütüphane & Doğrudan Fortnite Başlatma
- Epic Games kütüphanesini kapak görselleriyle (`DieselGameBoxTall`) listeler.
- Resmi Epic Games Launcher'ın `LauncherInstalled.dat` dosyasını ve özel klasörleri otomatik algılar.
- Seçili herhangi bir hesapla taze `launcher_exchange_code` zinciri üzerinden `FortniteLauncher.exe`'yi doğrudan başlatır, özel başlatma argümanlarını destekler ve çalışan süreci canlı takip eder.

### 4. Sıfır Disk Şişmeli Chunk-Level Delta İndirme & Güncelleme Motoru (Pure Rust)
- **Seçmeli İndirme (SDL / InstallTags):** İndirmeden/güncellemeden önce High-Resolution Textures (~20+ GB), Pre-downloaded Streamed Assets (~25 GB), Save the World, DX12 Shaders ve ek dil paketleri ayrı ayrı seçilebilir; ağır opsiyonel paketler varsayılan olarak kapalıdır.
- **Gerçek Chunk-Level Delta Patching:** Epic binary manifest (`0x44BEC00C`) ve `.chunk` (`0xB1FE3AA2`) ayrıştırıcısıyla eski kurulum (`.egstore/*.manifest` dahil) ile yeni sürümü karşılaştırır; değişmeyen dosyaları atlar, büyük `.ucas`/`.pak` dosyalarındaki mevcut chunk bloklarını doğrudan diskten yeniden kullanır ve yalnızca yeni/değişen chunk'ları paralel CDN bağlantılarıyla indirir.
- **Sıfır Disk Şişmesi & Otomatik Temizlik:** Dosyalar streaming olarak `.nexus_tmp` dosyasına birleştirilip SHA-1 ile doğrulandıktan sonra atomik olarak değiştirilir. Eski sürümde kalıp yeni sürümde kaldırılan veya seçimi kaldırılan SDL dosyaları ve `.nexus_staging` önbelleği otomatik temizlenir.
- **EGL Uyumluluğu & SHA-1 Onarım:** `.egstore` manifesti ve isteğe bağlı olarak `LauncherInstalled.dat` senkronize edilir; çok çekirdekli (Rayon) SHA-1 dosya doğrulama ve otomatik onarım sunar.

## Geliştirme ve Derleme

```powershell
# Bağımlılıkları kur
npm install

# Geliştirme modunda çalıştır
npm run tauri dev

# Release kurulum paketi (.exe / .msi) üret
npm run tauri build

# Rust birim ve uçtan uca delta güncelleme testlerini çalıştır
cargo test --manifest-path src-tauri/Cargo.toml
```
