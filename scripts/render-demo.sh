#!/usr/bin/env bash
# Rebuilds docs/demo.gif from docs/demo/demo.html.
#
#   ./scripts/render-demo.sh
#
# Needs Google Chrome (or set CHROME=/path/to/chrome) and ffmpeg.
# Chrome runs headless in dark mode; each step (#1 ... #6) becomes one frame.
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
PAGE="$HERE/docs/demo/demo.html"
OUT="$HERE/docs/demo.gif"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
STEPS=6
HOLD=3.2      # seconds per frame
LAST_HOLD=4.5 # seconds on the last frame

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

for i in $(seq 1 "$STEPS"); do
  "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-dark-mode \
    --blink-settings=preferredColorScheme=0 --force-device-scale-factor=2 \
    --window-size=960,600 --user-data-dir="$tmp/profile" \
    --screenshot="$tmp/frame$i.png" "file://$PAGE#$i" >/dev/null 2>&1
  [[ -s "$tmp/frame$i.png" ]] || { echo "Chrome did not render step $i" >&2; exit 1; }
done

# One input per frame, each held for HOLD seconds (longer on the last one).
list="$tmp/frames.txt"
for i in $(seq 1 "$STEPS"); do
  echo "file '$tmp/frame$i.png'" >> "$list"
  if [[ "$i" == "$STEPS" ]]; then echo "duration $LAST_HOLD" >> "$list"; else echo "duration $HOLD" >> "$list"; fi
done
echo "file '$tmp/frame$STEPS.png'" >> "$list"

ffmpeg -loglevel error -y -f concat -safe 0 -i "$list" \
  -vf "fps=10,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];[b][p]paletteuse=dither=sierra2_4a" \
  -loop 0 "$OUT"

echo "Wrote $OUT ($(du -h "$OUT" | cut -f1))"
