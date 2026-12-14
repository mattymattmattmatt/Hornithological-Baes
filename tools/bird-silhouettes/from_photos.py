#!/usr/bin/env python3
"""Gives every species its own silhouette.

PhyloPic (build.mjs) only has drawings for about a hundred of our species; the
rest borrowed a relative's shape. This cuts each remaining species out of an
openly licensed iNaturalist photo (CC0 / BY / BY-NC / BY-SA / BY-NC-SA, never
"No Derivatives"), fills it in as a silhouette and rebuilds the sprite sheet
with one cell per species.

Needs Python 3.10+ and:  pip install "rembg[cpu]" pillow scipy numpy
Run build.mjs first (it caches the scientific names this script reads), then:

  python tools/bird-silhouettes/from_photos.py            # fill in every species
  python tools/bird-silhouettes/from_photos.py --redo "Galah,Emu"

A photo that cut out badly can be skipped in tools/bird-silhouettes/overrides.json
under "photoSkip": {"Species": [photo ids]}. Credits go to silhouettes/CREDITS.md.
"""
import argparse, io, json, os, re, tempfile, time, urllib.parse, urllib.request, hashlib
import numpy as np
from PIL import Image
from scipy import ndimage

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
OUT = os.path.join(ROOT, "silhouettes")
OVERRIDES = os.path.join(ROOT, "tools", "bird-silhouettes", "overrides.json")
PICKS = os.path.join(ROOT, "tools", "bird-silhouettes", "photo-picks.json")
TAXA = "/tmp/hb-bird-silhouettes/taxa.json"
PHYLOPIC_TILES = "/tmp/hb-bird-silhouettes/tiles"
WORK = os.path.join(tempfile.gettempdir(), "hb-photo-silhouettes")
CELL, COLS = 96, 32
OK = {"cc0": "CC0", "cc-by": "CC BY", "cc-by-nc": "CC BY-NC", "cc-by-sa": "CC BY-SA", "cc-by-nc-sa": "CC BY-NC-SA"}
UA = "HornithologicalBaes-silhouettes/1.0 (small private birding app)"

_last = [0.0]
def get(url, binary=False):
    for i in range(3):
        wait = 1.1 - (time.time() - _last[0])
        if wait > 0: time.sleep(wait)
        _last[0] = time.time()
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=60) as r:
                d = r.read()
                return d if binary else json.loads(d)
        except Exception:
            if i == 2: raise
            time.sleep(4 * (i + 1))

def norm(s): return re.sub(r"[^a-z]", "", (s or "").lower())

def taxon_photos(name, sci):
    # The English name first (matched against iNaturalist's main name only): some scientific names
    # in our list are out of date and now mean another bird (e.g. Trichoglossus haematodus).
    for q, fields in [(name, ("preferred_common_name",)), (sci, ("name", "matched_term")), (name, ("matched_term",))]:
        if not q: continue
        j = get("https://api.inaturalist.org/v1/taxa?" + urllib.parse.urlencode({"q": q, "taxon_id": 3, "per_page": 10}))
        t = next((r for r in j.get("results", []) if r.get("rank") in ("species", "subspecies")
                  and any(norm(r.get(f)) == norm(q) for f in fields)), None)
        if t:
            full = get(f"https://api.inaturalist.org/v1/taxa/{t['id']}")["results"][0]
            photos = [p["photo"] for p in full.get("taxon_photos", []) if (p["photo"].get("license_code") or "") in OK]
            # Then ordinary research-grade sightings, for birds with few curated photos.
            obs = get("https://api.inaturalist.org/v1/observations?" + urllib.parse.urlencode({
                "taxon_id": t["id"], "quality_grade": "research", "photo_license": ",".join(OK),
                "order_by": "votes", "per_page": 20}))
            seen = {p["id"] for p in photos}
            for o in obs.get("results", []):
                for p in (o.get("photos") or [])[:1]:
                    if (p.get("license_code") or "") in OK and p["id"] not in seen:
                        seen.add(p["id"]); photos.append(p)
            return photos
    return []

def cut(session, img):
    from rembg import remove
    m = np.array(remove(img, session=session, only_mask=True)) > 128
    lab, n = ndimage.label(m)
    if not n: return None, "nothing found"
    sizes = ndimage.sum(m, lab, range(1, n + 1))
    big = int(np.argmax(sizes)) + 1
    main = lab == big
    share = sizes[big - 1] / m.sum()
    area = main.mean()
    h, w = main.shape
    edge = np.concatenate([main[0], main[-1], main[:, 0], main[:, -1]]).mean()
    second = sorted(sizes)[-2] / sizes[big - 1] if n > 1 else 0
    if area < 0.03: return None, f"too small ({area:.2f})"
    if area > 0.6: return None, f"too big ({area:.2f})"
    if edge > 0.04: return None, f"cut off at the edge ({edge:.2f})"
    if second > 0.25: return None, f"two things ({second:.2f})"
    if share < 0.85: return None, f"scattered ({share:.2f})"
    main = ndimage.binary_fill_holes(ndimage.binary_opening(main, iterations=1))
    ys, xs = np.where(main)
    main = main[ys.min():ys.max() + 1, xs.min():xs.max() + 1]
    return main, "ok"

def tile(mask):
    """A mask (or an RGBA image) fitted into a transparent CELL x CELL square, black silhouette."""
    if isinstance(mask, np.ndarray):
        a = Image.fromarray((mask * 255).astype(np.uint8), "L")
    else:
        a = mask.getchannel("A")
    a.thumbnail((CELL - 6, CELL - 6), Image.LANCZOS)
    cell = Image.new("LA", (CELL, CELL), (0, 0))
    cell.paste(Image.new("LA", a.size, (0, 255)), ((CELL - a.width) // 2, (CELL - a.height) // 2), a)
    return cell

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--redo", default="")
    a = ap.parse_args()
    from rembg import new_session
    session = new_session("isnet-general-use")
    os.makedirs(WORK, exist_ok=True)
    taxa = json.load(open(TAXA))
    manifest = json.load(open(os.path.join(OUT, "silhouettes.json")))
    overrides = json.load(open(OVERRIDES))
    skip = {k: set(map(int, v)) for k, v in (overrides.get("photoSkip") or {}).items()}
    picks = json.load(open(PICKS)) if os.path.exists(PICKS) else {}
    redo = {s.strip() for s in a.redo.split(",") if s.strip()}
    exact = set(manifest.get("exact", []))   # species PhyloPic drew themselves

    # Old sprite cells (PhyloPic), by species.
    old = Image.open(os.path.join(OUT, manifest["sprite"])).convert("LA")
    oc = old.width // manifest["cols"]
    def old_cell(n):
        x, y = (n % manifest["cols"]) * oc, (n // manifest["cols"]) * oc
        return old.crop((x, y, x + oc, y + oc)).resize((CELL, CELL), Image.LANCZOS)

    species = list(manifest["files"])
    for k, name in enumerate(species, 1):
        if name in exact and name not in redo: continue
        if name in picks and name not in redo and os.path.exists(os.path.join(WORK, f"{picks[name]['photo']}.png")): continue
        sci = (taxa.get(name) or {}).get("species")
        try:
            photos = taxon_photos(name, sci)
        except Exception as e:
            print(f"[{k}/{len(species)}] {name}: lookup failed ({e})", flush=True); continue
        why = []
        for p in photos[:16]:
            if p["id"] in skip.get(name, set()): continue
            try:
                img = Image.open(io.BytesIO(get(p["url"].replace("square", "medium"), binary=True))).convert("RGB")
            except Exception as e:
                why.append("download failed"); continue
            mask, reason = cut(session, img)
            if mask is None: why.append(reason); continue
            Image.fromarray((mask * 255).astype(np.uint8), "L").save(os.path.join(WORK, f"{p['id']}.png"))
            picks[name] = {"photo": p["id"], "by": p.get("attribution") or "", "lic": OK[p["license_code"]]}
            print(f"[{k}/{len(species)}] {name}: photo {p['id']} ({OK[p['license_code']]})", flush=True)
            break
        else:
            if name in redo and name in picks:
                # The old cut-out was rejected and nothing better turned up: use the generic bird.
                picks.pop(name); manifest["files"][name] = manifest["generic"]
            print(f"[{k}/{len(species)}] {name}: kept the shared shape ({len(photos)} photos; {', '.join(why[:4]) or 'none usable'})", flush=True)
        json.dump(dict(sorted(picks.items())), open(PICKS, "w"), indent=1, ensure_ascii=False)

    # Rebuild the sprite: generic first, then one cell per distinct silhouette.
    cells, index, files = [old_cell(manifest["generic"])], {"generic": 0}, {}
    for name in species:
        p = picks.get(name)
        path = p and os.path.join(WORK, f"{p['photo']}.png")
        if name not in exact and path and os.path.exists(path):
            key = f"photo:{p['photo']}"
            if key not in index:
                index[key] = len(cells); cells.append(tile(np.array(Image.open(path)) > 0))
        else:
            key = f"old:{manifest['files'][name]}"
            if key not in index:
                index[key] = len(cells); cells.append(old_cell(manifest["files"][name]))
        files[name] = index[key]
    rows = -(-len(cells) // COLS)
    sheet = Image.new("LA", (COLS * CELL, rows * CELL), (0, 0))
    for i, c in enumerate(cells):
        sheet.paste(c, ((i % COLS) * CELL, (i // COLS) * CELL))
    buf = io.BytesIO(); sheet.save(buf, "PNG", optimize=True)
    name = f"sprite-{hashlib.sha1(buf.getvalue()).hexdigest()[:8]}.png"
    for f in os.listdir(OUT):
        if f.startswith("sprite-") and f != name: os.remove(os.path.join(OUT, f))
    open(os.path.join(OUT, name), "wb").write(buf.getvalue())
    manifest.update({"sprite": name, "cols": COLS, "rows": rows, "generic": 0, "files": files})
    manifest["about"] = ("Mystery silhouettes for the Birbdex: PhyloPic drawings (public domain) and shapes cut from "
                         "iNaturalist photos (see CREDITS.md). Built by tools/bird-silhouettes/build.mjs and from_photos.py.")
    open(os.path.join(OUT, "silhouettes.json"), "w").write(json.dumps(manifest))
    lines = ["# Silhouette credits", "",
             "Most silhouettes are traced from photos shared on [iNaturalist](https://www.inaturalist.org); the rest are public-domain drawings from [PhyloPic](https://www.phylopic.org).", "",
             "| Species | Photo | Licence |", "| --- | --- | --- |"]
    for n in sorted(picks):
        if n in exact or n not in files: continue
        p = picks[n]
        lines.append(f"| {n} | [{p['by'].replace('|', '/')}](https://www.inaturalist.org/photos/{p['photo']}) | {p['lic']} |")
    open(os.path.join(OUT, "CREDITS.md"), "w").write("\n".join(lines) + "\n")
    own = sum(1 for n in species if files[n] != 0 and (n in exact or (n in picks)))
    print(f"\nSprite {name}: {len(cells)} silhouettes, {sheet.width}x{sheet.height}, {len(buf.getvalue()) // 1024} KB. "
          f"{own} of {len(species)} species have their own shape.", flush=True)

if __name__ == "__main__":
    main()
