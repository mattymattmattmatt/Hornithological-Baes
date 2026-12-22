"""Make the small badge pictures the app shows in lists: badges/<id>.png -> badges/small/<id>.webp.

Run after finish.sh whenever a badge is added or redrawn:  python3 tools/badges/small.py  (needs Pillow)
"""
from pathlib import Path
from PIL import Image

badges = Path(__file__).resolve().parents[2] / "badges"
(badges / "small").mkdir(exist_ok=True)
for src in sorted(badges.glob("*.png")):
    img = Image.open(src).convert("RGBA")
    img.thumbnail((192, 192), Image.LANCZOS)
    img.save(badges / "small" / f"{src.stem}.webp", quality=84, method=6)
    print(src.stem)
