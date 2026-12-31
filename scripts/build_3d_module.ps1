param(
    [string]$ModuleVersion = "1.0.0",
    [string]$BaseUrl = "https://huggingface.co/datasets/Withsay/nexus-launcher-updates/resolve/main",
    [switch]$InstallLocal
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$ProjDir = Join-Path $Root "tools\Nexus3DExporter"
$ProjFile = Join-Path $ProjDir "Nexus3DExporter.csproj"
$PublishDir = Join-Path $ProjDir "publish\win-x64"
$OutDir = Join-Path $Root "release_out"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$DotnetExe = if (Test-Path "C:\Users\Umut\.dotnet10\dotnet.exe") { "C:\Users\Umut\.dotnet10\dotnet.exe" } else { "dotnet" }

Write-Host "[1/3] Nexus3DExporter self-contained win-x64 derleniyor..." -ForegroundColor Cyan
if (Test-Path $PublishDir) {
    Remove-Item -Path $PublishDir -Recurse -Force
}

& $DotnetExe publish $ProjFile `
    -c Release `
    -r win-x64 `
    --self-contained true `
    -p:PublishReadyToRun=false `
    -p:DebugType=none `
    -p:DebugSymbols=false `
    -o $PublishDir

if ($LASTEXITCODE -ne 0) {
    throw "dotnet publish basarisiz oldu (kod $LASTEXITCODE)."
}

# Remove unneeded debug symbols or SpriteDumper artifacts if any slipped through
Get-ChildItem -Path $PublishDir -Include "*.pdb","SpriteDumper.*" -Recurse -Force | Remove-Item -Force -ErrorAction SilentlyContinue

# Remove unnecessary non-English/non-Turkish satellite resource folders to save ~10 MB (preserve audio decoders!)
Get-ChildItem -Path $PublishDir -Directory | Where-Object {
    $_.Name -notin @("tr", "en", "runtimes", "audio")
} | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$ZipName = "Nexus3DModule-${ModuleVersion}.zip"
$ZipPath = Join-Path $OutDir $ZipName
if (Test-Path $ZipPath) {
    Remove-Item -Path $ZipPath -Force
}

Write-Host "[2/3] $ZipName paketleniyor..." -ForegroundColor Cyan
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($PublishDir, $ZipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)

$sha256 = (Get-FileHash -Path $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
$sizeBytes = (Get-Item $ZipPath).Length
$cleanBase = $BaseUrl.TrimEnd("/")

$manifest = [ordered]@{
    version    = $ModuleVersion
    pub_date   = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    url        = "${cleanBase}/${ZipName}"
    sha256     = $sha256
    size_bytes = $sizeBytes
}

$manifestPath = Join-Path $OutDir "viewer3d.json"
[System.IO.File]::WriteAllText($manifestPath, (($manifest | ConvertTo-Json -Depth 4) + "`n"), $Utf8NoBom)

if ($InstallLocal) {
    $localBin = Join-Path $env:APPDATA "NexusLauncher\3d-viewer\bin"
    Write-Host "[Local] Modül yerel klasöre kuruluyor: $localBin" -ForegroundColor Yellow
    Stop-Process -Name "Nexus3DExporter" -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 300
    if (Test-Path $localBin) { Remove-Item -Path $localBin -Recurse -Force }
    New-Item -ItemType Directory -Path $localBin -Force | Out-Null
    Copy-Item -Path (Join-Path $PublishDir "*") -Destination $localBin -Recurse -Force
    [System.IO.File]::WriteAllText((Join-Path $localBin "module_version.txt"), $ModuleVersion, $Utf8NoBom)
}

Write-Host ""
Write-Host "[3/3] 3D Modülü Hazır!" -ForegroundColor Green
Write-Host "  1) $ZipPath ($([Math]::Round($sizeBytes / 1MB, 2)) MB)"
Write-Host "  2) $manifestPath"
Write-Host "  SHA-256: $sha256"
