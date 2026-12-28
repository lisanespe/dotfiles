"""Compose a HUD globe from PoE2's own HUD layers (glass back, liquid, bronze front
with its statue) into one picture for the web UI. The game builds these with a PBR
shader at run time; here they are stacked once by extract_ui_art.sh.

Usage: compose_globes.py back.png liquid.png front.png out.png l|r   (l = life, r = mana)"""
import sys
from PIL import Image, ImageChops, ImageDraw, ImageFilter

def globe(back_p, liquid_p, front_p, out_p, side):
    back = Image.open(back_p).convert("RGBA")
    liquid = Image.open(liquid_p).convert("RGBA")
    front = Image.open(front_p).convert("RGBA")
    W, H = front.size
    cx = 375 if side == "l" else W - 375
    cy, r = 292, 204                       # globe opening in the front frame
    bb = liquid.getchannel("A").point(lambda a: 255 if a > 128 else 0).getbbox()
    lr = (bb[2] - bb[0]) / 2               # liquid disc radius in its own texture
    s = r / lr
    canvas = Image.new("RGBA", front.size)
    for layer in (back, liquid):
        lay = layer.resize((round(layer.width * s), round(layer.height * s)), Image.LANCZOS)
        lcx = (bb[0] + bb[2]) / 2 * s; lcy = (bb[1] + bb[3]) / 2 * s
        canvas.alpha_composite(lay, (round(cx - lcx), round(cy - lcy)))
    # The front's glass dome is a dark, half-opaque layer meant for the game's lighting;
    # thin it out inside the opening so the liquid reads as in game.
    hole = Image.new("L", front.size, 0)
    ImageDraw.Draw(hole).ellipse((cx - r + 6, cy - r + 6, cx + r - 6, cy + r - 6), fill=255)
    hole = hole.filter(ImageFilter.GaussianBlur(5))
    # Only the glass (half-opaque) thins; opaque sculpture in front of the globe stays.
    a = front.getchannel("A")
    glass = a.point(lambda v: 255 if v < 200 else 0)
    cut = ImageChops.multiply(hole, glass).point(lambda v: 255 - int(v * 0.8))
    front.putalpha(ImageChops.multiply(a, cut))
    canvas.alpha_composite(front)
    # Keep the globe and its statue, not the flask bar.
    box = (0, 0, 600, H) if side == "l" else (W - 600, 0, W, H)
    out = canvas.crop(box)
    out.save(out_p, "WEBP", quality=88) if out_p.endswith(".webp") else out.save(out_p)

if __name__ == "__main__":
    globe(*sys.argv[1:6])
