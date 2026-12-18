#!/usr/bin/env bash
# One-time setup: a private Python venv with yt-dlp (for YouTube and other
# yt-dlp-backed sites). Everything else (Node 24 + ffmpeg) is used as-is.
set -euo pipefail
cd "$(dirname "$0")/.."

PY="${PYTHON:-/usr/bin/python3}"
if [ ! -x "$PY" ]; then PY="$(command -v python3)"; fi

echo "==> creating .venv with $PY"
"$PY" -m venv .venv

echo "==> installing/upgrading yt-dlp"
.venv/bin/pip install --quiet --upgrade yt-dlp

echo "==> yt-dlp $(.venv/bin/yt-dlp --version)"

if command -v ffmpeg >/dev/null 2>&1; then
  echo "==> ffmpeg: $(command -v ffmpeg)"
else
  echo "==> ffmpeg NOT on PATH — set FFMPEG_PATH when starting the server:"
  echo "    FFMPEG_PATH=/path/to/ffmpeg ./scripts/server.sh start"
fi

echo
echo "Done. Start with: ./scripts/server.sh start   (http://localhost:8770)"
echo "yt-dlp lives at: $(pwd)/.venv/bin/yt-dlp"
