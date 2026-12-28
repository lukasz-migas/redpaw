#!/usr/bin/env bash
# Build every app icon from the SVG sources in assets/icon/.
#
#   assets/icon/redpaw.svg          dark icon, the main one
#   assets/icon/redpaw-light.svg    light icon
#   assets/icon/redpaw-favicon.svg  head only, for small sizes (browser tabs)
#   assets/icon/redpaw-favicon-changed.svg  the same with a dot, for changes not looked at yet
#   assets/icon/redpaw-tray.svg     monochrome glyph for the macOS menu bar
#
# Web (public/, copied into dist/ by Vite):
#   favicon.svg, favicon-light.svg   full logos used inside the app, picked by color scheme
#   favicon-tab.svg                  tab icon, outlined so it reads on light and dark tabs
#   favicon-tab-changed.svg          tab icon while the board has changes not looked at yet
#   favicon.ico                      16/32/48 fallback for older browsers
#   apple-touch-icon.png             180px, square: iOS rounds the corners itself
#   icon-192.png, icon-512.png       web app manifest icons
#   icon-maskable-512.png            square, for Android launchers that apply their own mask
#
# Desktop (assets/icon/generated/), for both variants:
#   redpaw[-light].icns              macOS, drawn on Apple's icon grid (824px art on a 1024px canvas)
#   redpaw[-light].ico               Windows, 16 to 256px
#   png/redpaw[-light]-<size>.png    16 to 1024px, for Linux or app packagers
#   redpaw-tray.png                  44px (22pt @2x) macOS menu bar template image
#
# Needs rsvg-convert (brew install librsvg). The .icns needs macOS iconutil and the .ico files
# need ImageMagick (brew install imagemagick); each is skipped with a warning when missing.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/assets/icon"
WEB="$ROOT/public"
OUT="$SRC/generated"

if ! command -v rsvg-convert >/dev/null; then
  echo "error: rsvg-convert not found (brew install librsvg)" >&2
  exit 1
fi
HAS_ICONUTIL=$(command -v iconutil >/dev/null && echo 1 || echo 0)
HAS_MAGICK=$(command -v magick >/dev/null && echo 1 || echo 0)
[[ $HAS_ICONUTIL == 1 ]] || echo "warning: iconutil not found (macOS only), skipping .icns" >&2
[[ $HAS_MAGICK == 1 ]] || echo "warning: magick not found (brew install imagemagick), skipping .ico" >&2

TMP="$(mktemp -d "${TMPDIR:-/tmp}/redpaw-icons.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# render <svg> <size> <png>
render() { rsvg-convert --width "$2" --height "$2" "$1" --output "$3"; }

# ico <svg> <out.ico> <sizes...>
ico() {
  local svg=$1 out=$2 size pngs=()
  shift 2
  for size in "$@"; do
    render "$svg" "$size" "$TMP/ico-$size.png"
    pngs+=("$TMP/ico-$size.png")
  done
  magick "${pngs[@]}" "$out"
}

# square <svg> <out.svg>: drop the rounded corners, for platforms that mask the icon themselves
square() {
  sed 's| rx="54"/></clipPath>|/></clipPath>|' "$1" >"$2"
  if cmp -s "$1" "$2"; then
    echo "error: could not remove the rounded corners from $1 (clip rect changed?)" >&2
    exit 1
  fi
}

# macgrid <svg> <out.svg>: add the margin of Apple's icon grid (art is 824 of 1024px)
macgrid() {
  sed 's|viewBox="0 0 240 240"|viewBox="-29.125 -29.125 298.25 298.25"|' "$1" >"$2"
  if cmp -s "$1" "$2"; then
    echo "error: could not add the macOS margin to $1 (viewBox changed?)" >&2
    exit 1
  fi
}

mkdir -p "$WEB" "$OUT/png"

# --- web ---
square "$SRC/redpaw.svg" "$TMP/square.svg"
cp "$SRC/redpaw.svg" "$WEB/favicon.svg"
cp "$SRC/redpaw-light.svg" "$WEB/favicon-light.svg"
cp "$SRC/redpaw-favicon.svg" "$WEB/favicon-tab.svg"
cp "$SRC/redpaw-favicon-changed.svg" "$WEB/favicon-tab-changed.svg"
render "$TMP/square.svg" 180 "$WEB/apple-touch-icon.png"
render "$SRC/redpaw.svg" 192 "$WEB/icon-192.png"
render "$SRC/redpaw.svg" 512 "$WEB/icon-512.png"
render "$TMP/square.svg" 512 "$WEB/icon-maskable-512.png"
[[ $HAS_MAGICK == 0 ]] || ico "$SRC/redpaw-favicon.svg" "$WEB/favicon.ico" 16 32 48

# --- desktop ---
render "$SRC/redpaw-tray.svg" 44 "$OUT/redpaw-tray.png"

for variant in "" "-light"; do
  svg="$SRC/redpaw$variant.svg"
  name="redpaw$variant"

  for size in 16 32 64 128 256 512 1024; do
    render "$svg" "$size" "$OUT/png/$name-$size.png"
  done

  [[ $HAS_MAGICK == 0 ]] || ico "$svg" "$OUT/$name.ico" 16 24 32 48 64 128 256

  if [[ $HAS_ICONUTIL == 1 ]]; then
    macgrid "$svg" "$TMP/mac.svg"
    set_dir="$TMP/$name.iconset"
    mkdir -p "$set_dir"
    for size in 16 32 128 256 512; do
      render "$TMP/mac.svg" "$size" "$set_dir/icon_${size}x${size}.png"
      render "$TMP/mac.svg" $((size * 2)) "$set_dir/icon_${size}x${size}@2x.png"
    done
    iconutil --convert icns "$set_dir" --output "$OUT/$name.icns"
  fi
done

echo "icons written to ${WEB#"$ROOT"/}/ and ${OUT#"$ROOT"/}/"
