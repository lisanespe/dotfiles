"""Convert PoB's passive tree art (zstd-compressed DDS texture arrays) into
browser images: one WebP sheet per source file, layers laid out in a grid,
plus art.json mapping every sprite name PoB uses to its rectangle.

Run at image build time:  python3 convert_tree_art.py <TreeData/x_y dir> <out dir>
"""
import json
import math
import re
import struct
import sys
from pathlib import Path

import texture2ddecoder
import zstandard
from PIL import Image

SRC, OUT = Path(sys.argv[1]), Path(sys.argv[2])
OUT.mkdir(parents=True, exist_ok=True)

# Sheets the web tree draws. Others (legion, oils, mastery patterns, the 4k
# background) are left out to keep the image small.
WANTED = ("skills_", "skills-disabled_", "group-background_", "jewel-sockets_", "ascendancy-background_1500")
# Largest edge a layer keeps in the sheet: icons stay sharp, backgrounds shrink.
MAX_EDGE = {"ascendancy-background": 700, "group-background": 512}
DXGI = {71: "BC1", 72: "BC1", 98: "BC7", 99: "BC7", 28: "RGBA", 29: "RGBA", 87: "BGRA"}
FOURCC = {b"DXT1": "BC1"}


def read_dds(raw):
    """Return (format, width, height, layers, mip_count, data offset)."""
    if raw[:4] != b"DDS ":
        raise ValueError("not a DDS file")
    height, width = struct.unpack_from("<II", raw, 12)
    mips = max(1, struct.unpack_from("<I", raw, 28)[0])
    fourcc = raw[84:88]
    if fourcc == b"DX10":
        dxgi, _dim, _flags, layers = struct.unpack_from("<IIII", raw, 128)
        return DXGI.get(dxgi), width, height, max(1, layers), mips, 148
    return FOURCC.get(fourcc, "RGBA"), width, height, 1, mips, 128


def level_size(fmt, w, h):
    if fmt in ("BC1", "BC7"):
        block = 8 if fmt == "BC1" else 16
        return max(1, (w + 3) // 4) * max(1, (h + 3) // 4) * block
    return w * h * 4


def decode(fmt, data, w, h):
    if fmt == "BC1":
        bgra = texture2ddecoder.decode_bc1(data, w, h)
    elif fmt == "BC7":
        bgra = texture2ddecoder.decode_bc7(data, w, h)
    elif fmt == "BGRA":
        bgra = data
    else:  # RGBA
        return Image.frombytes("RGBA", (w, h), data)
    return Image.frombytes("RGBA", (w, h), bgra, "raw", "BGRA")


def layers_of(path):
    raw = zstandard.ZstdDecompressor().decompress(path.read_bytes(), max_output_size=1 << 31)
    fmt, w, h, count, mips, off = read_dds(raw)
    if fmt is None:
        raise ValueError(f"{path.name}: unsupported DXGI format")
    stride = sum(level_size(fmt, max(1, w >> m), max(1, h >> m)) for m in range(mips))
    for i in range(count):
        start = off + i * stride
        yield decode(fmt, raw[start:start + level_size(fmt, w, h)], w, h)


def main():
    tree = json.loads((SRC / "tree.json").read_text())
    art = {}  # sprite name -> {sheet, x, y, w, h}
    for filename, sprites in tree["ddsCoords"].items():
        if not filename.startswith(WANTED):
            continue
        layers = list(layers_of(SRC / filename))
        lw, lh = layers[0].size
        edge = next((v for k, v in MAX_EDGE.items() if filename.startswith(k)), 256)
        scale = min(1.0, edge / max(lw, lh))
        cw, ch = max(1, round(lw * scale)), max(1, round(lh * scale))
        cols = max(1, min(len(layers), 4096 // cw))
        rows = math.ceil(len(layers) / cols)
        sheet = Image.new("RGBA", (cols * cw, rows * ch))
        for i, layer in enumerate(layers):
            if scale < 1:
                layer = layer.resize((cw, ch), Image.LANCZOS)
            sheet.paste(layer, ((i % cols) * cw, (i // cols) * ch))
        name = filename.split(".")[0] + ".webp"
        sheet.save(OUT / name, "WEBP", quality=88, method=4)
        # skills- and skills-disabled- sheets use the same sprite names: keep both apart.
        prefix = "disabled:" if filename.startswith("skills-disabled") else ""
        for sprite, where in sprites.items():
            # Either a bare 1-based layer index, or [x, y, width, height, layer] inside the layer
            # (PoB's applyDDSCoords reads them the same way).
            if isinstance(where, int):
                layer, rect = where, (0, 0, lw, lh)
            else:
                layer, rect = where[4], where[:4]
            i = layer - 1
            if not 0 <= i < len(layers):
                continue
            x0, y0 = (i % cols) * cw, (i // cols) * ch
            art[prefix + sprite] = {
                "sheet": name,
                "x": round(x0 + rect[0] * scale), "y": round(y0 + rect[1] * scale),
                "w": max(1, round(rect[2] * scale)), "h": max(1, round(rect[3] * scale)),
                # Size in the original texture: PoB sizes drawings from this (drawn at 2x, centred).
                "ow": rect[2], "oh": rect[3],
            }
        print(f"{filename}: {len(layers)} layers -> {name} {sheet.size}", flush=True)
    # Link textures: straight connectors and quarter-circle orbit arcs (plain PNGs in
    # the tree folder). Kept at half size; "w"/"h" are the size to draw in tree units.
    lines = {}
    pattern = re.compile(r"^(Character|CharacterAscendancy)(LineConnector|Orbit\d)(Normal|Active)$")
    for key, files in tree.get("assets", {}).items():
        if not pattern.match(key):
            continue
        img = Image.open(SRC / files[0]).convert("RGBA")
        w, h = img.size
        img = img.resize((max(1, w // 2), max(1, h // 2)), Image.LANCZOS)
        name = f"line-{key}.webp"
        img.save(OUT / name, "WEBP", quality=90, method=4)
        lines[key] = {"file": name, "w": w, "h": h}
    art["@lines"] = lines

    # Class and ascendancy portraits for the page (cut from the same pictures the tree uses).
    portraits = {}
    for cls in tree.get("classes", []):
        for entry in [cls] + cls.get("ascendancies", []):
            name = entry.get("name") or entry.get("id")
            image = (entry.get("background") or {}).get("image")
            s = art.get(image)
            if not (name and s):
                continue
            pic = Image.open(OUT / s["sheet"]).crop((s["x"], s["y"], s["x"] + s["w"], s["y"] + s["h"]))
            pic = pic.resize((192, round(192 * pic.height / pic.width)), Image.LANCZOS)
            file = "portrait-" + re.sub(r"[^A-Za-z0-9]+", "", name) + ".webp"
            pic.save(OUT / file, "WEBP", quality=88)
            portraits[name] = file
    art["@portraits"] = portraits

    (OUT / "art.json").write_text(json.dumps(art, separators=(",", ":")))
    print(f"{len(art)} sprites, {len(lines)} line textures, {len(portraits)} portraits", flush=True)


main()
