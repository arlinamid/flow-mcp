<#
.SYNOPSIS
  Installs whisper.cpp (whisper-cli) for flow-mcp's captions and transcripts on Windows, and points flow-mcp at it.

.DESCRIPTION
  1. Looks up the latest release of ggml-org/whisper.cpp on GitHub and its Windows x64 CPU build (whisper-bin-x64.zip).
  2. Downloads it and unpacks it to %LOCALAPPDATA%\Programs\whisper.cpp.
  3. Sets the user variables FLOW_MCP_WHISPER (whisper-cli.exe) and, when the build has it,
     FLOW_MCP_WHISPER_VAD (whisper-vad-speech-segments.exe). flow-mcp reads them before the PATH.
  4. Runs whisper-cli --help to check it starts.

  Nothing runs as administrator. The speech models (148 MB for English) still download by themselves the first time
  a video is captioned. Restart the AI app (and Flow Studio) afterwards so they pick up the variables.

.PARAMETER Force
  Reinstall even if whisper-cli is already set up.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-whisper.ps1
#>
[CmdletBinding()]
param([switch] $Force)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
function Write-Step($text) { Write-Host "`n==> $text" -ForegroundColor Cyan }

$dest = Join-Path $env:LOCALAPPDATA "Programs\whisper.cpp"
$current = [Environment]::GetEnvironmentVariable("FLOW_MCP_WHISPER", "User")
if (-not $Force -and $current -and (Test-Path $current)) {
  Write-Host "whisper-cli is already set up: $current (use -Force to reinstall)."
  exit 0
}

Write-Step "Finding the newest whisper.cpp Windows build"
# The tagged versions (v1.9.x) carry no files; the binaries sit on the build releases (bNNNN) published beside them,
# so take the newest release of any kind that holds the Windows x64 CPU build. Seen 2026-12-01: v1.9.6 had 0 assets.
$releases = Invoke-RestMethod -Uri "https://api.github.com/repos/ggml-org/whisper.cpp/releases?per_page=30" -Headers @{ "User-Agent" = "flow-mcp-installer" }
$release = $null; $asset = $null
foreach ($r in $releases) {
  $a = $r.assets | Where-Object { $_.name -eq "whisper-bin-x64.zip" } | Select-Object -First 1
  if ($a) { $release = $r; $asset = $a; break }
}
if (-not $asset) { throw "None of the last 30 whisper.cpp releases has whisper-bin-x64.zip. Download a Windows build by hand from https://github.com/ggml-org/whisper.cpp/releases and set FLOW_MCP_WHISPER to its whisper-cli.exe." }
Write-Host "$($release.tag_name): $($asset.name), $([math]::Round($asset.size / 1MB, 1)) MB"

Write-Step "Downloading and unpacking"
$zip = Join-Path $env:TEMP "flow-mcp-whisper-bin-x64.zip"
Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zip
if ($asset.digest -and $asset.digest -like "sha256:*") {
  $want = $asset.digest.Substring(7).ToLower()
  $got = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
  if ($want -ne $got) { Remove-Item $zip; throw "Checksum mismatch: expected $want, got $got. Nothing was installed." }
  Write-Host "SHA-256 checked."
}
if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
Expand-Archive -Path $zip -DestinationPath $dest
Remove-Item $zip

$cli = Get-ChildItem -Path $dest -Recurse -Filter "whisper-cli.exe" | Select-Object -First 1
if (-not $cli) { throw "The archive holds no whisper-cli.exe; see $dest." }
$vad = Get-ChildItem -Path $dest -Recurse -Filter "whisper-vad-speech-segments.exe" | Select-Object -First 1

Write-Step "Pointing flow-mcp at it"
[Environment]::SetEnvironmentVariable("FLOW_MCP_WHISPER", $cli.FullName, "User")
Write-Host "FLOW_MCP_WHISPER = $($cli.FullName)"
if ($vad) {
  [Environment]::SetEnvironmentVariable("FLOW_MCP_WHISPER_VAD", $vad.FullName, "User")
  Write-Host "FLOW_MCP_WHISPER_VAD = $($vad.FullName)"
} else {
  Write-Host "This build has no whisper-vad-speech-segments.exe: dialogue captions use the plain timing path." -ForegroundColor Yellow
}

Write-Step "Checking it starts"
# whisper-cli prints its help on stderr, which Windows PowerShell 5.1 turns into a terminating NativeCommandError
# under ErrorActionPreference Stop; judge it by the exit code alone.
$ErrorActionPreference = "Continue"
& $cli.FullName --help 2>&1 | Out-Null
$ErrorActionPreference = "Stop"
if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne 1) { throw "whisper-cli.exe did not start (exit $LASTEXITCODE). It may need the Microsoft Visual C++ Redistributable." }
Write-Host "Done. Restart the AI app and Flow Studio so they see FLOW_MCP_WHISPER." -ForegroundColor Green
