param(
    [Parameter(Mandatory = $true)]
    [string]$Version,

    [string]$BaseUrl = "https://huggingface.co/datasets/Withsay/nexus-launcher-updates/resolve/main",

    [string]$Notes = "Yeni iyilestirmeler ve hata duzeltmeleri."
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$env:PATH = [Environment]::GetEnvironmentVariable("Path", "User") + ";" + [Environment]::GetEnvironmentVariable("Path", "Machine")
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Utf8NoBom([string]$Path, [string]$Text) {
    [System.IO.File]::WriteAllText($Path, $Text, $Utf8NoBom)
}

# 1. Sync version across package.json, tauri.conf.json, and Cargo.toml (UTF-8 without BOM)
$pkgPath = Join-Path $Root "package.json"
$pkg = [System.IO.File]::ReadAllText($pkgPath, $Utf8NoBom).TrimStart([char]0xFEFF)
$pkg = [regex]::Replace($pkg, '("version"\s*:\s*")[^"]+(")', "`${1}$Version`${2}", 1)
Write-Utf8NoBom $pkgPath $pkg

$confPath = Join-Path $Root "src-tauri\tauri.conf.json"
$conf = [System.IO.File]::ReadAllText($confPath, $Utf8NoBom).TrimStart([char]0xFEFF)
$conf = [regex]::Replace($conf, '("version"\s*:\s*")[^"]+(")', "`${1}$Version`${2}", 1)
Write-Utf8NoBom $confPath $conf

$cargoPath = Join-Path $Root "src-tauri\Cargo.toml"
$cargo = [System.IO.File]::ReadAllText($cargoPath, $Utf8NoBom).TrimStart([char]0xFEFF)
$cargo = [regex]::Replace($cargo, '(?m)^version\s*=\s*"[^"]+"', "version = `"$Version`"", 1)
Write-Utf8NoBom $cargoPath $cargo

Write-Host "[1/3] Surum v$Version olarak guncellendi." -ForegroundColor Cyan

# 2. Build NSIS Setup installer
Stop-Process -Name "nexus-launcher" -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 400
Push-Location $Root
try {
    & npx tauri build --bundles nsis
    if ($LASTEXITCODE -ne 0) {
        throw "Tauri NSIS derlemesi basarisiz oldu (kod $LASTEXITCODE)."
    }
} finally {
    Pop-Location
}

$nsisFile = Join-Path $Root "src-tauri\target\release\bundle\nsis\Nexus Launcher_${Version}_x64-setup.exe"
if (-not (Test-Path $nsisFile)) {
    throw "Kurulum dosyasi bulunamadi: $nsisFile"
}

# 3. Copy clean URL-safe filename & generate BOM-free latest.json with SHA-256
$outDir = Join-Path $Root "release_out"
New-Item -ItemType Directory -Path $outDir -Force | Out-Null
$cleanExeName = "NexusLauncher-${Version}-setup.exe"
$destExe = Join-Path $outDir $cleanExeName
Copy-Item -Path $nsisFile -Destination $destExe -Force

$sha256 = (Get-FileHash -Path $destExe -Algorithm SHA256).Hash.ToLowerInvariant()
$sizeBytes = (Get-Item $destExe).Length
$cleanBase = $BaseUrl.TrimEnd("/")

$manifest = [ordered]@{
    version    = $Version
    pub_date   = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    notes      = $Notes
    url        = "${cleanBase}/${cleanExeName}"
    sha256     = $sha256
    size_bytes = $sizeBytes
}

$latestPath = Join-Path $outDir "latest.json"
Write-Utf8NoBom $latestPath (($manifest | ConvertTo-Json -Depth 4) + "`n")

Write-Host ""
Write-Host "[3/3] Hazir! Asagidaki 2 dosyayi Hugging Face datasetine yukle:" -ForegroundColor Green
Write-Host "  1) $destExe ($([Math]::Round($sizeBytes / 1MB, 2)) MB)"
Write-Host "  2) $latestPath"
Write-Host "  SHA-256: $sha256"
