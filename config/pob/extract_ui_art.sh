#!/usr/bin/env bash
# Pull Path of Exile 2 UI textures (panel frames, buttons, tabs, inventory art)
# from the local game install, for the PoB web UI's game look.
#
# The art belongs to Grinding Gear Games: it is read from your own install and
# written to ~/.local/share/pob/ui-art (mounted into the container), never into
# the dotfiles repo. Re-run after a game patch. The page works without it.
#
# Usage: extract_ui_art.sh [path to the "Path of Exile 2" Steam folder]
set -euo pipefail

GAME="${1:-$HOME/.local/share/Steam/steamapps/common/Path of Exile 2}"
OUT="${POB_DATA:-$HOME/.local/share/pob}/ui-art"
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/pob-headless"

# poe_data_tools (github.com/adamthedash/poe_data_tools): reads the game's
# bundles and converts .dds to .png. Pinned release and checksum.
TOOL_VER="lib-v4.0.2"
TOOL_SHA256="1afb0aba78a2dc7009f74f4fcb636e8c40fd501de33b26d803bdbb7a65d05efe"
TOOL="$CACHE/poe_data_tools-$TOOL_VER"

[[ -d "$GAME/Bundles2" ]] || { echo "No PoE2 install at: $GAME" >&2; exit 1; }
mkdir -p "$CACHE" "$OUT"

if [[ ! -x "$TOOL" ]]; then
    curl -fsSL -o "$TOOL.part" "https://github.com/adamthedash/poe_data_tools/releases/download/$TOOL_VER/poe_data_tools"
    echo "$TOOL_SHA256  $TOOL.part" | sha256sum -c --quiet -
    chmod +x "$TOOL.part" && mv "$TOOL.part" "$TOOL"
fi

# The binary needs glibc and libssl3: run it in a small container, game folder read-only.
empty="$(mktemp -d)"; work="$(mktemp -d)"
trap 'rm -rf "$empty" "$work"' EXIT
podman build -q -t localhost/poe-data-tools-run -f - "$empty" >/dev/null <<'EOF'
FROM docker.io/library/debian:bookworm-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends libssl3 ca-certificates && rm -rf /var/lib/apt/lists/*
EOF

UI=art/textures/interface/2d/2dart/uiimages
globs=()
for n in background1 ornate windowtitlebar paneltitlebar buttongeneric buttonorange categoryline buttonclose scrollbar goldennumber; do
    globs+=("$UI/common/4k/$n*.dds")
done
for n in inventorypanelupperbackground inventorysquare tabinventory inventorypanelpotion inventorypanelcharm potionsareaframe inventorypanelweaponswap; do
    globs+=("$UI/ingame/inventorypanel/$n*.dds")
done

for n in skillpanelcollapsegem skillpanelsocket skillpanelgem; do
    globs+=("$UI/ingame/skillpanel/$n*.dds")
done

podman run --rm \
    -v "$TOOL:/tool:ro" -v "$GAME:/game:ro" -v "$work:/out:Z" \
    localhost/poe-data-tools-run /tool --patch 2 --steam /game dump-art /out "${globs[@]}" >/dev/null 2>&1

# Loading screen paintings, used behind the empty "pick a build" screen.
LOAD=art/textures/interface/loadingimages
loading=(act1town act2dreadnaught act3sacrifice act4sailing kingsmarch ziggarautencampment trialofsekhemas castleloadingscreen)
lglobs=(); for n in "${loading[@]}"; do lglobs+=("$LOAD/$n.dds"); done
mkdir -p "$work/loading"
podman run --rm \
    -v "$TOOL:/tool:ro" -v "$GAME:/game:ro" -v "$work/loading:/out:Z" \
    localhost/poe-data-tools-run /tool --patch 2 --steam /game dump-art /out "${lglobs[@]}" >/dev/null 2>&1
while IFS= read -r -d '' f; do
    dest="$OUT/loading-$(basename "$f")"
    # Shrink to 1920 px wide as WebP when Pillow is around; else keep the PNG.
    python3 -c 'import sys; from PIL import Image; im = Image.open(sys.argv[1]).convert("RGB"); im.thumbnail((1920, 1920)); im.save(sys.argv[2], "WEBP", quality=82)' \
        "$f" "${dest%.png}.webp" 2>/dev/null && rm -f "$dest" || cp "$f" "$dest"
done < <(find "$work/loading" -name '*.png' -print0)
rm -rf "$work/loading"

# Life and mana globes: PoE2's HUD layers, stacked by compose_globes.py (needs Pillow).
HUD=art/2dart/pbrtextures/hud/new
mkdir -p "$work/hud"
podman run --rm \
    -v "$TOOL:/tool:ro" -v "$GAME:/game:ro" -v "$work/hud:/out:Z" \
    localhost/poe-data-tools-run /tool --patch 2 --steam /game dump-art /out \
    "$HUD/hud_l_back_albedo.dds" "$HUD/hud_l_liquid_albedo.dds" "$HUD/hud_l_front_albedo.dds" \
    "$HUD/hud_r_back_albedo.dds" "$HUD/hud_r_liquid_albedo.dds" "$HUD/hud_r_front_albedo.dds" >/dev/null 2>&1
h="$work/hud/$HUD"
for side in l r; do
    name=$([[ $side == l ]] && echo life || echo mana)
    python3 "$(dirname "$0")/compose_globes.py" "$h/hud_${side}_back_albedo.png" "$h/hud_${side}_liquid_albedo.png" \
        "$h/hud_${side}_front_albedo.png" "$OUT/globe-$name.webp" "$side" 2>/dev/null \
        || echo "globe-$name skipped (python3 with Pillow needed)" >&2
done
rm -rf "$work/hud"

count=0
while IFS= read -r -d '' f; do
    cp "$f" "$OUT/"; count=$((count + 1))
done < <(find "$work" -name '*.png' -print0)
[[ $count -gt 0 ]] || { echo "No textures extracted (game patch changed paths?)" >&2; exit 1; }
echo "$count textures in $OUT"
