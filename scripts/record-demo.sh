#!/usr/bin/env bash
# Record one real unattended run of CI Medic from the screen.
#
# Why this script exists: the agent session that prepared the submission runs
# without macOS Screen Recording permission, so `screencapture` and
# `ffmpeg -f avfoundation` both fail there. Run this from a Terminal that has
# the permission (System Settings -> Privacy & Security -> Screen Recording),
# or record manually with Cmd-Shift-5 while the demo runs.
#
# Usage:  ./scripts/record-demo.sh [seconds]   (default 25)
# Output: traces/recording-<utc>.mp4
set -uo pipefail

DUR="${1:-25}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

if [ ! -f .env ]; then
  echo "no .env in $ROOT — run 'npm run setup' first" >&2
  exit 1
fi

set -a; . ./.env; set +a
export CIMEDIC_LLM_PROVIDER="${CIMEDIC_DEMO_PROVIDER:-scripted}"

if ! curl -s -m 2 -o /dev/null http://127.0.0.1:8787/healthz; then
  echo "starting host (provider=$CIMEDIC_LLM_PROVIDER)…"
  nohup node --experimental-strip-types src/main.ts > /tmp/cimedic-host-record.log 2>&1 &
  for _ in $(seq 1 30); do
    curl -s -m 2 -o /dev/null http://127.0.0.1:8787/healthz && break
    sleep 1
  done
fi
curl -s -m 2 -o /dev/null -w "host health: %{http_code}\n" http://127.0.0.1:8787/healthz

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="traces/recording-$STAMP.mp4"
TMP="/tmp/cimedic-rec-$STAMP.mov"

echo "recording the screen for ${DUR}s → $OUT"
ffmpeg -hide_banner -loglevel error \
  -f avfoundation -capture_cursor 1 -pix_fmt uyvy422 -framerate 15 \
  -i "Capture screen 0:none" -t "$DUR" \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -y "$TMP" &
REC=$!
sleep 2

echo "── running the demo ─────────────────────────────────────────"
npm run cli -- demo
echo "─────────────────────────────────────────────────────────────"

wait "$REC"
ffmpeg -hide_banner -loglevel error -i "$TMP" -c:v libx264 -preset medium \
  -crf 26 -pix_fmt yuv420p -movflags +faststart -y "$OUT"

if [ -s "$OUT" ]; then
  echo "wrote $OUT ($(du -h "$OUT" | cut -f1))"
  echo "play it: open '$ROOT/$OUT'"
  echo "then commit it and repoint the demo page:"
  echo "  git add traces/$OUT && git commit -m 'docs(traces): real screen recording of one run' && git push"
else
  echo "no video produced — Screen Recording permission is probably still denied" >&2
  exit 1
fi
