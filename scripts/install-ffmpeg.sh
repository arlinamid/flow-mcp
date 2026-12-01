#!/usr/bin/env bash
# Installs the latest ffmpeg (with ffprobe) for flow-mcp on macOS or Linux and checks it has every filter
# flow-mcp uses.
#   macOS: Homebrew (brew install / upgrade ffmpeg).
#   Linux: the distribution's package when it is version 6 or newer; otherwise John Van Sickle's static
#          release build (checked against its published MD5), unpacked to ~/.local/opt/ffmpeg with links in
#          ~/.local/bin.
# Nothing needs root except the distribution package step, which uses sudo.
# Usage: bash scripts/install-ffmpeg.sh [--static | --check]
#   --static skips the distribution package on Linux; --check installs nothing and only reports which ffmpeg
#   flow-mcp would use (FLOW_MCP_FFMPEG, else the PATH) and whether it has every filter flow-mcp needs.
set -euo pipefail

say() { printf '\n\033[36m==> %s\033[0m\n' "$*"; }
version_of() { "$1" -hide_banner -version 2>/dev/null | head -1 | sed -n 's/^ffmpeg version \([^ ]*\).*/\1/p'; }
major_of() { case "$1" in n[0-9]*|[0-9]*.*) echo "$1" | sed 's/^n//; s/\..*//' ;; [0-9][0-9][0-9][0-9]-*) echo 99 ;; *) echo 0 ;; esac; }

FORCE_STATIC=0
CHECK=0
[ "${1:-}" = "--static" ] && FORCE_STATIC=1
[ "${1:-}" = "--check" ] && CHECK=1
FILTERS="loudnorm ebur128 silencedetect blackdetect freezedetect signalstats removelogo gblur colorbalance curves lutyuv drawbox tile acrossfade sidechaincompress alimiter atempo zoompan"
missing_filters() {
  local filters missing=""
  filters="$("$1" -hide_banner -filters 2>/dev/null)"
  # A here-string, not `echo | grep -q`: under pipefail grep -q quits at the first match, echo dies of SIGPIPE, and
  # the filter was reported missing (alimiter and atempo on Ubuntu's ffmpeg 6.1, 2026-12-01).
  for f in $FILTERS; do grep -qE "[[:space:]]$f[[:space:]]" <<<"$filters" || missing="$missing $f"; done
  echo "$missing"
}

say "Current ffmpeg"
if command -v ffmpeg >/dev/null 2>&1; then
  echo "  $(command -v ffmpeg) (version $(version_of ffmpeg))"
else
  echo "  No ffmpeg on the PATH."
fi

if [ "$CHECK" = 1 ]; then
  FFMPEG="${FLOW_MCP_FFMPEG:-$(command -v ffmpeg || true)}"
  [ -n "$FFMPEG" ] || { echo "  flow-mcp would find no ffmpeg. Run this script without --check to install one."; exit 1; }
  ver="$(version_of "$FFMPEG")"
  if [ -n "${FLOW_MCP_FFMPEG:-}" ]; then from="FLOW_MCP_FFMPEG"; else from="the PATH"; fi
  echo "  flow-mcp uses: $FFMPEG (version $ver, from $from)"
  command -v "${FLOW_MCP_FFPROBE:-ffprobe}" >/dev/null 2>&1 || echo "  No ffprobe found."
  missing="$(missing_filters "$FFMPEG")"
  ok=1
  if [ -n "$missing" ]; then echo "  Missing filters:$missing"; ok=0; else echo "  All filters flow-mcp uses are present."; fi
  [ "$(major_of "$ver")" -ge 6 ] || { echo "  This is an old build; run without --check to install a current one."; ok=0; }
  if [ "$ok" = 1 ]; then exit 0; fi
  exit 1
fi

OS="$(uname -s)"
if [ "$OS" = "Darwin" ]; then
  command -v brew >/dev/null 2>&1 || { echo "Homebrew is needed: https://brew.sh"; exit 1; }
  say "Installing ffmpeg with Homebrew"
  if brew list ffmpeg >/dev/null 2>&1; then brew upgrade ffmpeg || true; else brew install ffmpeg; fi
  FFMPEG="$(brew --prefix)/bin/ffmpeg"
elif [ "$OS" = "Linux" ]; then
  FFMPEG=""
  if [ "$FORCE_STATIC" = 0 ] && command -v apt-get >/dev/null 2>&1; then
    candidate="$(apt-cache policy ffmpeg 2>/dev/null | sed -n 's/^ *Candidate: *\([0-9:]*\)\([0-9]\+\)\..*/\2/p' | head -1)"
    if [ -n "$candidate" ] && [ "$candidate" -ge 6 ] 2>/dev/null; then
      say "Installing ffmpeg $candidate from the distribution"
      sudo apt-get update -qq && sudo apt-get install -y ffmpeg
      FFMPEG="$(command -v ffmpeg)"
    fi
  fi
  if [ -z "$FFMPEG" ]; then
    case "$(uname -m)" in
      x86_64) arch=amd64 ;; aarch64|arm64) arch=arm64 ;; i686|i386) arch=i686 ;; *) echo "No static build for $(uname -m)."; exit 1 ;;
    esac
    say "Downloading the latest static release ($arch) from johnvansickle.com"
    url="https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-${arch}-static.tar.xz"
    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT
    curl -fsSL "$url" -o "$work/ffmpeg.tar.xz"
    curl -fsSL "$url.md5" -o "$work/ffmpeg.tar.xz.md5"
    (cd "$work" && sed 's/ .*/  ffmpeg.tar.xz/' ffmpeg.tar.xz.md5 | md5sum -c --status) || { echo "Checksum mismatch: nothing was installed."; exit 1; }
    echo "  MD5 verified."
    tar -xJf "$work/ffmpeg.tar.xz" -C "$work"
    dest="$HOME/.local/opt/ffmpeg"
    rm -rf "$dest" && mkdir -p "$dest" "$HOME/.local/bin"
    cp "$work"/ffmpeg-*-static/ffmpeg "$work"/ffmpeg-*-static/ffprobe "$dest/"
    ln -sf "$dest/ffmpeg" "$HOME/.local/bin/ffmpeg"
    ln -sf "$dest/ffprobe" "$HOME/.local/bin/ffprobe"
    FFMPEG="$dest/ffmpeg"
    case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "  Add ~/.local/bin to your PATH (or set FLOW_MCP_FFMPEG=$dest/ffmpeg and FLOW_MCP_FFPROBE=$dest/ffprobe)." ;; esac
  fi
else
  echo "Unsupported system $OS. On Windows use scripts/install-ffmpeg.ps1."
  exit 1
fi

say "Checking the build"
ver="$(version_of "$FFMPEG")"
echo "  $FFMPEG: ffmpeg $ver"
missing="$(missing_filters "$FFMPEG")"
if [ -n "$missing" ]; then echo "  Missing filters:$missing"; else echo "  All filters flow-mcp uses are present."; fi
[ "$(major_of "$ver")" -ge 6 ] || echo "  This is an old build; flow-mcp works best with ffmpeg 6 or newer."
echo
echo "Done. If an older ffmpeg comes first on your PATH, set FLOW_MCP_FFMPEG and FLOW_MCP_FFPROBE to these binaries."
