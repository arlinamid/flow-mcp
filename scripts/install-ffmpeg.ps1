<#
.SYNOPSIS
  Installs the latest ffmpeg (with ffprobe) for flow-mcp on Windows and points flow-mcp at it.

.DESCRIPTION
  1. Shows which ffmpeg is on the PATH now and its version.
  2. Installs the current release build:
       - with winget (package Gyan.FFmpeg) when winget is available, or
       - from gyan.dev's "release essentials" ZIP, checked against its published SHA-256,
         unpacked to %LOCALAPPDATA%\Programs\ffmpeg.
  3. Sets the user variables FLOW_MCP_FFMPEG and FLOW_MCP_FFPROBE to the new binaries. flow-mcp reads them
     first, so an older ffmpeg earlier on the PATH (ImageMagick ships ffmpeg 4.2 on the system PATH, which
     Windows searches before the user PATH) can no longer win.
  4. Checks the new build has every filter flow-mcp uses.

  Nothing runs as administrator; everything is per user. Restart the AI app (and Flow Studio) afterwards so
  they pick up the new variables.

.PARAMETER Method
  auto (default: winget if present, else ZIP), winget, or zip.

.PARAMETER Force
  Reinstall even if a recent ffmpeg is already set up.

.PARAMETER Check
  Install nothing: only show which ffmpeg flow-mcp would use, its version, and whether it has every filter flow-mcp
  needs.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-ffmpeg.ps1
#>
[CmdletBinding()]
param(
  [ValidateSet("auto", "winget", "zip")] [string] $Method = "auto",
  [switch] $Force,
  [switch] $Check
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"   # Invoke-WebRequest is many times slower with the progress bar on.

function Write-Step($text) { Write-Host "`n==> $text" -ForegroundColor Cyan }
function Get-FfmpegVersion($exe) {
  try {
    $line = (& $exe -hide_banner -version 2>$null | Select-Object -First 1)
    if ($line -match "ffmpeg version (\S+)") { return $Matches[1] }
  } catch { }
  return $null
}
$Needed = "loudnorm", "ebur128", "silencedetect", "blackdetect", "freezedetect", "signalstats", "removelogo", "gblur", "colorbalance", "curves", "lutyuv", "drawbox", "tile", "acrossfade", "sidechaincompress", "alimiter", "atempo", "zoompan"
function Test-Filters($exe) {
  $filters = (& $exe -hide_banner -filters 2>$null) -join "`n"
  $missing = $Needed | Where-Object { $filters -notmatch "\s$_\s" }
  if ($missing) { Write-Host "  Missing filters: $($missing -join ', ')" -ForegroundColor Yellow; return $false }
  Write-Host "  All $($Needed.Count) filters flow-mcp uses are present." -ForegroundColor Green
  return $true
}
function Get-Major($version) {
  if ($version -match "^n?(\d+)\.") { return [int]$Matches[1] }
  if ($version -match "^(\d{4})-") { return 99 }   # dated git builds are newer than any release
  return 0
}

# ---- 1. what is there now --------------------------------------------------------------------------------------
Write-Step "Current ffmpeg"
$current = Get-Command ffmpeg -ErrorAction SilentlyContinue
if ($current) {
  $v = Get-FfmpegVersion $current.Source
  Write-Host "  On the PATH: $($current.Source)  (version $v)"
} else {
  Write-Host "  No ffmpeg on the PATH."
}
$configured = [Environment]::GetEnvironmentVariable("FLOW_MCP_FFMPEG", "User")
if ($Check) {
  # flow-mcp's own order: FLOW_MCP_FFMPEG first, else the first ffmpeg on the PATH.
  $exe = if ($configured -and (Test-Path $configured)) { $configured } elseif ($current) { $current.Source } else { $null }
  if (-not $exe) { Write-Host "  flow-mcp would find no ffmpeg. Run this script without -Check to install one." -ForegroundColor Yellow; exit 1 }
  $cv = Get-FfmpegVersion $exe
  Write-Host "  flow-mcp uses: $exe  (version $cv$(if ($configured) { ', from FLOW_MCP_FFMPEG' } else { ', from the PATH' }))"
  $probe = Join-Path (Split-Path $exe) "ffprobe.exe"
  if (-not (Test-Path $probe) -and -not (Get-Command ffprobe -ErrorAction SilentlyContinue)) { Write-Host "  No ffprobe next to it or on the PATH." -ForegroundColor Yellow }
  $ok = Test-Filters $exe
  if ((Get-Major $cv) -lt 6) { Write-Host "  This is an old build; run without -Check to install a current one." -ForegroundColor Yellow; $ok = $false }
  if ($ok) { exit 0 } else { exit 1 }
}
if ($configured -and (Test-Path $configured) -and -not $Force) {
  $cv = Get-FfmpegVersion $configured
  if ((Get-Major $cv) -ge 6) {
    Write-Host "  flow-mcp already uses $configured (version $cv). Run with -Force to reinstall."
    exit 0
  }
}

# ---- 2. install ------------------------------------------------------------------------------------------------
$ffmpegExe = $null
$useWinget = ($Method -eq "winget") -or ($Method -eq "auto" -and (Get-Command winget -ErrorAction SilentlyContinue))

if ($useWinget) {
  Write-Step "Installing Gyan.FFmpeg with winget"
  & winget install --id Gyan.FFmpeg --exact --source winget --scope user --accept-source-agreements --accept-package-agreements --silent
  if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne -1978335189) {   # -1978335189 = already installed, no upgrade
    & winget upgrade --id Gyan.FFmpeg --exact --source winget --accept-source-agreements --accept-package-agreements --silent
  }
  # winget unpacks portable packages under %LOCALAPPDATA%\Microsoft\WinGet\Packages\Gyan.FFmpeg_*\ffmpeg-*\bin
  $found = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Recurse -Filter ffmpeg.exe -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match "Gyan\.FFmpeg" } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($found) { $ffmpegExe = $found.FullName }
  elseif ($Method -eq "winget") { throw "winget finished but ffmpeg.exe was not found under $env:LOCALAPPDATA\Microsoft\WinGet\Packages." }
  else { Write-Host "  winget did not leave an ffmpeg.exe where expected; falling back to the ZIP." -ForegroundColor Yellow }
}

if (-not $ffmpegExe) {
  Write-Step "Downloading the latest release build from gyan.dev"
  $zipUrl = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
  $shaUrl = "$zipUrl.sha256"
  $work = Join-Path $env:TEMP ("ffmpeg-install-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
  New-Item -ItemType Directory -Force $work | Out-Null
  $zip = Join-Path $work "ffmpeg.zip"
  Invoke-WebRequest -Uri $zipUrl -OutFile $zip -UseBasicParsing
  $expected = ((Invoke-WebRequest -Uri $shaUrl -UseBasicParsing).Content -split "\s+")[0].Trim().ToLower()
  $actual = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
  if ($expected -ne $actual) { throw "Checksum mismatch: expected $expected, got $actual. Nothing was installed." }
  Write-Host "  SHA-256 verified."

  $dest = Join-Path $env:LOCALAPPDATA "Programs\ffmpeg"
  Expand-Archive -Path $zip -DestinationPath $work -Force
  $bin = Get-ChildItem $work -Recurse -Filter ffmpeg.exe | Select-Object -First 1
  if (-not $bin) { throw "The ZIP did not contain ffmpeg.exe." }
  if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
  New-Item -ItemType Directory -Force $dest | Out-Null
  Copy-Item (Join-Path $bin.Directory.FullName "*") $dest -Recurse -Force
  Remove-Item $work -Recurse -Force
  $ffmpegExe = Join-Path $dest "ffmpeg.exe"

  # Also put it on the user PATH (front), for other tools; flow-mcp itself uses the variables below.
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (($userPath -split ";") -notcontains $dest) {
    [Environment]::SetEnvironmentVariable("Path", "$dest;$userPath", "User")
  }
}

$ffprobeExe = Join-Path (Split-Path $ffmpegExe) "ffprobe.exe"
if (-not (Test-Path $ffprobeExe)) { throw "ffprobe.exe is missing next to $ffmpegExe." }

# ---- 3. point flow-mcp at it -------------------------------------------------------------------------------------
Write-Step "Pointing flow-mcp at the new ffmpeg"
[Environment]::SetEnvironmentVariable("FLOW_MCP_FFMPEG", $ffmpegExe, "User")
[Environment]::SetEnvironmentVariable("FLOW_MCP_FFPROBE", $ffprobeExe, "User")
$env:FLOW_MCP_FFMPEG = $ffmpegExe
$env:FLOW_MCP_FFPROBE = $ffprobeExe
Write-Host "  FLOW_MCP_FFMPEG  = $ffmpegExe"
Write-Host "  FLOW_MCP_FFPROBE = $ffprobeExe"

# ---- 4. check -------------------------------------------------------------------------------------------------------
Write-Step "Checking the build"
$version = Get-FfmpegVersion $ffmpegExe
Write-Host "  ffmpeg $version"
[void](Test-Filters $ffmpegExe)
if ((Get-Major $version) -lt 6) { Write-Host "  This is an old build; flow-mcp works best with ffmpeg 6 or newer." -ForegroundColor Yellow }

Write-Host "`nDone. Restart the AI app (and Flow Studio) so they pick up FLOW_MCP_FFMPEG." -ForegroundColor Green
