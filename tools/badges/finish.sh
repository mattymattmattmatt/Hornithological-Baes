#!/usr/bin/env bash
# Shrink each finished Meshy model into badges/<id>.glb and render badges/<id>.png.
# Needs: npx @gltf-transform/cli, Playwright, and model-viewer.min.js (MODEL_VIEWER_JS).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; repo="$here/../.."
work="${BADGE_WORK:-$here/work}"
mkdir -p "$repo/badges"
for d in "$work"/*/; do
  id="$(basename "$d")"
  [ -f "$d/raw.glb" ] || continue
  if [ ! -f "$repo/badges/$id.glb" ] || [ "$d/raw.glb" -nt "$repo/badges/$id.glb" ]; then
    ${GLTF_TRANSFORM:-npx -y @gltf-transform/cli@4} optimize "$d/raw.glb" "$repo/badges/$id.glb" \
      --texture-compress webp --texture-size 1024 --compress draco --simplify false >/dev/null
  fi
  if [ ! -f "$repo/badges/$id.png" ] || [ "$repo/badges/$id.glb" -nt "$repo/badges/$id.png" ]; then
    node "$here/render.mjs" "$repo/badges/$id.glb" "$d/front.png" "0deg 90deg auto" 512
    # The pin is shown at 20-64 px: 256 px is plenty, even on sharp screens.
    python3 -c "from PIL import Image; im=Image.open('$d/front.png'); im=im.crop(im.getchannel('A').point(lambda a: 255 if a > 24 else 0).getbbox()); s=max(im.size); c=Image.new('RGBA',(s,s)); c.paste(im,((s-im.width)//2,(s-im.height)//2)); c.resize((256,256),Image.LANCZOS).save('$repo/badges/$id.png',optimize=True)"
  fi
  echo "$id done"
done
