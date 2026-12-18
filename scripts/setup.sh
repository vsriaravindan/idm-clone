#!/usr/bin/env bash
# One-time setup: a private Python venv with yt-dlp (for YouTube and other
# yt-dlp-backed sites). Everything else (Node 24 + ffmpeg) is used as-is.
set -euo pipefail
cd "$(dirname "$0")/.."

PY="${PYTHON:-/usr/bin/python3}"
if [ ! -x "$PY" ]; then PY="$(command -v python3)"; fi

echo "==> creating .venv with $PY"
if [ ! -d .venv ]; then
  "$PY" -m venv .venv
fi

# Install/upgrade with uv when it is on PATH or in the box's tools dir (faster
# and works when the venv's bundled pip is incomplete); otherwise use pip.
UV=""
if command -v uv >/dev/null 2>&1; then UV="$(command -v uv)"; fi
if [ -z "$UV" ]; then
  for cand in "$HOME/.hermes/tools"/uv-*/uv "$HOME/.local/bin/uv" /usr/local/bin/uv; do
    if [ -x "$cand" ]; then UV="$cand"; break; fi
  done
fi

if [ -n "$UV" ]; then
  echo "==> installing/upgrading yt-dlp + curl_cffi with $UV"
  "$UV" pip install --python .venv/bin/python --quiet --upgrade yt-dlp curl_cffi
else
  echo "==> installing/upgrading yt-dlp + curl_cffi with pip"
  .venv/bin/pip install --quiet --upgrade yt-dlp curl_cffi
fi

echo "==> yt-dlp $(.venv/bin/yt-dlp --version)"
if .venv/bin/python -c 'import curl_cffi' 2>/dev/null; then
  echo "==> curl_cffi $(.venv/bin/python -c 'import curl_cffi; print(curl_cffi.__version__)') (TLS impersonation for some sites, e.g. Dailymotion)"
fi

if command -v ffmpeg >/dev/null 2>&1; then
  echo "==> ffmpeg: $(command -v ffmpeg)"
elif [ -x "/home/ubuntu/.hermes/tools/ffmpeg-9.0.1-linux-x64/bin/ffmpeg" ]; then
  echo "==> ffmpeg: /home/ubuntu/.hermes/tools/ffmpeg-9.0.1-linux-x64/bin/ffmpeg (auto-detected)"
else
  echo "==> ffmpeg NOT on PATH — set FFMPEG_PATH when starting the server:"
  echo "    FFMPEG_PATH=/path/to/ffmpeg ./scripts/server.sh start"
fi

echo
echo "Done. Start with: ./scripts/server.sh start   (http://localhost:8770)"
echo "yt-dlp lives at: $(pwd)/.venv/bin/yt-dlp"
