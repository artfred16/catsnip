#!/usr/bin/env bash
#
# Fallback icon renderer (no LogoLoom needed): rasterize the SVG sources with headless Chrome,
# then downscale with macOS `sips` to the exact sizes manifest.json references.
#   icons/icon.svg     -> icon32.png, icon48.png, icon128.png   (full mark)
#   icons/icon-16.svg  -> icon16.png                             (toolbar variant: cat head only)
# The preferred path is the LogoLoom brand kit — see .claude/skills/regenerate-icons/SKILL.md.
#
set -euo pipefail
cd "$(dirname "$0")"

CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

render() {   # render <svg> <px> <out.png>
  local svg="$1" px="$2" out="$3" profile="$TMP/profile-$RANDOM"
  cp "$svg" "$TMP/src.svg"
  printf '<html><body style="margin:0;background:transparent"><img src="src.svg" width="%s" height="%s" style="display:block"></body></html>' "$px" "$px" > "$TMP/r.html"
  rm -f "$out"
  "$CHROME" --headless=new --disable-gpu --no-first-run --user-data-dir="$profile" --hide-scrollbars \
    --default-background-color=00000000 --force-device-scale-factor=1 --window-size="$px,$px" \
    --screenshot="$out" "file://$TMP/r.html" >/dev/null 2>&1 &
  local pid=$!
  for _ in $(seq 1 50); do [ -s "$out" ] && { sleep 0.3; break; }; sleep 0.2; done
  kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true
  [ -s "$out" ] || { echo "FAILED to render $svg" >&2; exit 1; }
}

render icon.svg 1024 "$TMP/full.png"
render icon-16.svg 512 "$TMP/small.png"
for n in 32 48 128; do sips -s format png -z "$n" "$n" "$TMP/full.png" --out "icon$n.png" >/dev/null; echo "wrote icon$n.png"; done
sips -s format png -z 16 16 "$TMP/small.png" --out icon16.png >/dev/null; echo "wrote icon16.png"
