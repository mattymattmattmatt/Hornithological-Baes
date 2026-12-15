#!/usr/bin/env python3
"""Re-picks bird-call clips with BirdNET listening, so a clip is the bird and
not wind, traffic or a different species.

For each species it gathers recordings from xeno-canto (its species pages, which
list far more than the GBIF mirror build.mjs uses) and iNaturalist, skips
"No Derivatives" licences (trimming is a derivative), has BirdNET score every
3-second window, and keeps the window where BirdNET is surest it hears that
species. Species BirdNET doesn't know get the window where it's surest it hears
*a bird* (not engines, voices or wind).

Needs Python 3.10+, ffmpeg, and:  pip install birdnet ai-edge-litert numpy

  python tools/bird-sounds/birdnet_pick.py --check            # score every clip, list the bad ones
  python tools/bird-sounds/birdnet_pick.py --fix              # re-pick the bad ones and the missing ones
  python tools/bird-sounds/birdnet_pick.py --only "Galah,Emu" # re-pick these

Scientific names come from the silhouette builder's GBIF cache
(/tmp/hb-bird-silhouettes/taxa.json; run tools/bird-silhouettes/build.mjs once).
Picks are pinned in tools/bird-sounds/overrides.json so build.mjs keeps them.
Afterwards run `node tools/bird-sounds/build.mjs --credits-only` to refresh CREDITS.md.
"""
import argparse, html, json, os, re, subprocess, sys, tempfile, time, urllib.parse, urllib.request
import numpy as np

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SOUNDS = os.path.join(ROOT, "sounds")
MANIFEST = os.path.join(SOUNDS, "sounds.json")
OVERRIDES = os.path.join(ROOT, "tools", "bird-sounds", "overrides.json")
TAXA = "/tmp/hb-bird-silhouettes/taxa.json"
WORK = os.path.join(tempfile.gettempdir(), "hb-birdnet-pick")
SR = 48000
WIN, HOP = 3.0, 1.0
CLIP = 3.2
MAX_CANDIDATES = 8
ANALYSE_S = 120
UA = "HornithologicalBaes-birdcalls/1.0 (small private birding app)"

def norm(s): return re.sub(r"[^a-z]", "", (s or "").lower())
def slug(name): return re.sub(r"[^a-z0-9]+", "-", name.lower().replace("'", "")).strip("-")

_last = [0.0]
def get(url, binary=False, tries=3):
    for i in range(tries):
        wait = 1.0 - (time.time() - _last[0])
        if wait > 0: time.sleep(wait)
        _last[0] = time.time()
        try:
            # Some xeno-canto file names have non-ASCII characters (e.g. Swedish bird names).
            url = urllib.parse.quote(url, safe=":/?&=%#+,;@~")
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=60) as r:
                data = r.read()
                return data if binary else data.decode("utf-8", "replace")
        except Exception as e:
            if i == tries - 1: raise
            time.sleep(3 * (i + 1))

# ---------- candidates ----------

def lic_code(url):
    m = re.search(r"creativecommons\.org/(?:licenses|publicdomain)/([a-z-]+)/([0-9.]+)", url or "")
    if not m: return None
    kind, ver = m.groups()
    if kind == "zero": return "cc0"
    if "nd" in kind: return None
    return f"{kind}/{ver}"

def secs(t):
    p = [int(x) for x in re.findall(r"\d+", t or "")]
    return p[0] * 60 + p[1] if len(p) == 2 else (p[0] * 3600 + p[1] * 60 + p[2] if len(p) == 3 else 999)

def xc_candidates(sci):
    out, seen = [], set()
    for pg in range(1, 6):
        url = f"https://xeno-canto.org/species/{sci.replace(' ', '-')}" + (f"?pg={pg}" if pg > 1 else "")
        try: page = get(url)
        except Exception: break
        rows = [r for r in page.split("<tr ") if "xc_audio_" in r]
        new = 0
        for r in rows:
            m = re.search(r"id='xc_audio_(\d+)_\d+' src='([^']+\.mp3)'", r)
            if not m or m.group(1) in seen: continue
            if norm(sci) not in norm(" ".join(re.findall(r"class='sci-name'>([^<]+)<", r)[:1])): continue
            seen.add(m.group(1)); new += 1
            lic = lic_code(" ".join(re.findall(r'href="(https://creativecommons\.org/[^"]+)"', r)))
            if not lic: continue
            tds = re.findall(r"<td[^>]*>(.*?)</td>", r, re.S)
            rating = re.search(r"class='selected'><span>([A-E])</span>", r)
            by = re.search(r"/contributor/[A-Z]+'>([^<]+)<", r)
            out.append({"src": "xc", "xc": int(m.group(1)), "url": m.group(2), "lic": lic,
                        "by": html.unescape(by.group(1)) if by else "xeno-canto recordist",
                        "dur": secs(re.sub("<[^>]+>", "", tds[2]) if len(tds) > 2 else ""),
                        "q": rating.group(1) if rating else "E", "au": "Australia" in r})
        if not new or "pg=%d" % (pg + 1) not in page: break
    return out

INAT_LICS = {"cc0": "cc0", "cc-by": "by/4.0", "cc-by-nc": "by-nc/4.0", "cc-by-sa": "by-sa/4.0", "cc-by-nc-sa": "by-nc-sa/4.0"}
def inat_candidates(sci):
    try:
        t = json.loads(get("https://api.inaturalist.org/v1/taxa?" + urllib.parse.urlencode({"q": sci, "taxon_id": 3, "rank": "species", "per_page": 5})))
        taxon = next((x for x in t.get("results", []) if norm(x.get("name")) == norm(sci)), None)
        if not taxon: return []
        j = json.loads(get("https://api.inaturalist.org/v1/observations?" + urllib.parse.urlencode({
            "taxon_id": taxon["id"], "sounds": "true", "quality_grade": "research", "per_page": 30,
            "sound_license": ",".join(INAT_LICS)})))
    except Exception:
        return []
    out = []
    for o in j.get("results", []):
        for s in o.get("sounds") or []:
            lic = INAT_LICS.get((s.get("license_code") or "").lower())
            if lic and s.get("file_url"):
                out.append({"src": "inat", "inat": o["id"], "sid": s["id"], "url": s["file_url"], "lic": lic,
                            "by": (o.get("user") or {}).get("name") or (o.get("user") or {}).get("login") or "iNaturalist user",
                            "dur": 60, "q": "C", "au": (o.get("place_guess") or "").endswith("Australia")})
    return out

def rank(cands):
    qv = {"A": 0, "B": 1, "C": 2, "D": 3, "E": 4}
    return sorted(cands, key=lambda c: (qv.get(c["q"], 4) > 1, not c["au"], c["dur"] > 180, qv.get(c["q"], 4), c["dur"]))

# ---------- audio + BirdNET ----------

def decode(path, start=0.0, dur=None):
    cmd = ["ffmpeg", "-v", "quiet", "-ss", str(start)] + (["-t", str(dur)] if dur else []) + ["-i", path, "-f", "s16le", "-ac", "1", "-ar", str(SR), "-"]
    raw = subprocess.run(cmd, capture_output=True).stdout
    return np.frombuffer(raw, np.int16).astype(np.float32) / 32768

class Ear:
    def __init__(self):
        import birdnet
        self.m = birdnet.load("acoustic", "2.4", "tf", library="litert")
        self.labels = list(self.m.species_list)
        self.by_sci = {norm(l.split("_")[0]): i for i, l in enumerate(self.labels)}
        self.by_com = {norm(l.split("_", 1)[1]): i for i, l in enumerate(self.labels)}
        # Non-bird classes (Engine_Engine, Human vocal_Human vocal, Dog_Dog, ...) have the same name twice.
        self.nonbird = np.array([l.split("_")[0] == l.split("_", 1)[1] for l in self.labels])

    def index(self, name, sci):
        # Common name first: scientific names in our list can be out of date.
        return self.by_com.get(norm(name), self.by_sci.get(norm(sci)))

    def windows(self, audio):
        n, h = int(WIN * SR), int(HOP * SR)
        starts = list(range(0, max(1, len(audio) - n + 1), h)) or [0]
        chunks = [np.pad(audio[s:s + n], (0, max(0, n - len(audio[s:s + n])))) for s in starts]
        r = self.m.predict_arrays([(c, SR) for c in chunks], top_k=None, default_confidence_threshold=0.0, show_stats=None)
        P = np.zeros((len(chunks), len(self.labels)), np.float32)
        probs, ids = np.asarray(r.species_probs), np.asarray(r.species_ids)
        for i in range(len(chunks)):
            p, d = probs[i].reshape(-1, probs.shape[-1]), ids[i].reshape(-1, ids.shape[-1])
            for row in range(p.shape[0]):
                ok = ~np.isnan(p[row])
                np.maximum.at(P[i], d[row][ok].astype(int), p[row][ok])
        return [s / SR for s in starts], P

    def score(self, P, target, others=()):
        """Per-window score: the target species, or (a species BirdNET doesn't know)
        'a bird, but not noise and not one of the other birds on the checklist'."""
        if target is not None:
            return P[:, target]
        bird = np.where(self.nonbird, 0, P).max(axis=1)
        noise = np.where(self.nonbird, P, 0).max(axis=1)
        known = P[:, list(others)].max(axis=1) if len(others) else 0
        return bird - noise - known

def encode(src, start, out, species, rec):
    seg = decode(src, start, CLIP)
    peak = float(np.max(np.abs(seg))) if seg.size else 0
    gain = min(24.0, -1.0 - 20 * np.log10(max(peak, 1e-4)))
    fo = 0.3
    label = f"xeno-canto XC{rec['xc']}" if rec["src"] == "xc" else f"iNaturalist observation {rec['inat']}"
    lic = "CC0" if rec["lic"] == "cc0" else "CC " + rec["lic"].upper()
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", f"{start:.3f}", "-t", str(CLIP), "-i", src,
                    "-af", f"highpass=f=100,volume={gain:.2f}dB,afade=t=in:st=0:d=0.04,afade=t=out:st={CLIP - fo:.3f}:d={fo}",
                    "-ac", "1", "-ar", "32000", "-c:a", "libmp3lame", "-b:a", "48k",
                    "-map_metadata", "-1", "-id3v2_version", "3",
                    "-metadata", f"title={species}", "-metadata", f"artist={rec['by']}",
                    "-metadata", f"comment={label}, {lic}, trimmed", out], check=True)

# ---------- main ----------

def check(ear, clips, taxa):
    res = {}
    for name, c in clips.items():
        audio = decode(os.path.join(SOUNDS, c["f"]))
        _, P = ear.windows(audio[: int(CLIP * SR)])
        t = ear.index(name, (taxa.get(name) or {}).get("species"))
        bird = float(np.where(ear.nonbird, 0, P).max())
        res[name] = {"own": float(P[:, t].max()) if t is not None else None, "bird": bird,
                     "top": ear.labels[int(P.max(axis=0).argmax())]}
    return res

def bad(r):
    if r["own"] is not None:
        return r["own"] < 0.15 or (r["own"] < 0.05 and r["bird"] >= 0.5)
    return r["bird"] < 0.15

def current_names(name, sci):
    """The scientific name(s) to search under. iNaturalist's match for the common name wins:
    birds get moved and split (Rainbow Lorikeet was Trichoglossus haematodus, which now means
    the Coconut Lorikeet; Yellow-tailed Black-Cockatoo is now Zanda funerea)."""
    def lookup(q, fields):
        try:
            j = json.loads(get("https://api.inaturalist.org/v1/taxa?" + urllib.parse.urlencode(
                {"q": q, "taxon_id": 3, "rank": "species", "per_page": 10})))
        except Exception:
            return None
        for r in j.get("results", []):
            if norm(q) in (norm(r.get(f)) for f in fields):
                return r["name"]
    # Only the bird's main English name counts: old or foreign alternative names can point
    # elsewhere (iNaturalist lists "Brown Treecreeper" as another name for the American Brown Creeper).
    by_name = lookup(name, ("preferred_common_name",))
    if by_name: return [by_name]
    names = [sci]
    alt = lookup(sci, ("matched_term", "name"))
    if alt and alt != sci: names.append(alt)
    return names

def pick(ear, name, sci, current_score, others=()):
    alts = current_names(name, sci)
    target = ear.index(name, alts[0])
    cands, seen = [], set()
    for alt in alts:
        if target is None: target = ear.index(name, alt)
        for c in xc_candidates(alt) + inat_candidates(alt):
            key = (c["src"], c.get("xc") or c.get("sid"))
            if key not in seen: seen.add(key); cands.append(c)
    cands = rank(cands)[:MAX_CANDIDATES]
    best = None
    os.makedirs(WORK, exist_ok=True)
    for rec in cands:
        f = os.path.join(WORK, f"{rec['src']}{rec.get('xc') or rec.get('sid')}.audio")
        try:
            open(f, "wb").write(get(rec["url"], binary=True))
            audio = decode(f, 0, ANALYSE_S)
            if len(audio) < SR: continue
            starts, P = ear.windows(audio)
            s = ear.score(P, target, others)
            i = int(np.argmax(s))
            cand = {"rec": rec, "start": max(0.0, starts[i] - 0.1), "score": float(s[i]), "file": f,
                    "hears": ear.labels[int(np.where(ear.nonbird, 0, P[i]).argmax())].split("_")[-1]}
            if not best or cand["score"] > best["score"]:
                if best and os.path.exists(best["file"]): os.remove(best["file"])
                best = cand
            elif os.path.exists(f): os.remove(f)
            if best["score"] >= 0.85: break
        except Exception as e:
            print(f"  {name}: {rec['src']} {rec.get('xc') or rec.get('inat')} failed ({str(e)[:80]})", flush=True)
    need = 0.3 if target is not None else 0.25
    if not best or best["score"] < need or best["score"] <= (current_score or 0) + 0.1:
        return None, target, len(cands), best and best["score"]
    return best, target, len(cands), best["score"]

def commit(name, entry=None, ov_change=None, remove=False):
    """Write one species' result into sounds.json and overrides.json. Re-reads both under a lock,
    so several pickers can run side by side on different birds (--only) without losing results."""
    import fcntl
    with open(MANIFEST + ".lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        manifest = json.load(open(MANIFEST))
        clips = manifest["clips"]
        if remove: clips.pop(name, None)
        if entry: clips[name] = entry
        manifest["clips"] = dict(sorted(clips.items()))
        open(MANIFEST, "w").write(json.dumps(manifest, separators=(",", ":")).replace('},"', '},\n"') + "\n")
        if ov_change:
            overrides = json.load(open(OVERRIDES))
            ov_change(overrides.setdefault(name, {}))
            open(OVERRIDES, "w").write(json.dumps(overrides, indent=2, ensure_ascii=False) + "\n")

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--fix", action="store_true")
    ap.add_argument("--only", default="")
    ap.add_argument("--report", default=os.path.join(WORK, "check.json"))
    a = ap.parse_args()
    manifest = json.load(open(MANIFEST))
    clips = manifest["clips"]
    taxa = json.load(open(TAXA))
    sp = json.load(open(os.path.join(ROOT, "species-au.json")))
    species = [s["name"].strip() for s in (sp["species"] if isinstance(sp, dict) else sp)]
    ear = Ear()
    os.makedirs(WORK, exist_ok=True)

    report = {}
    if a.check or a.fix:
        only = {n.strip() for n in a.only.split(",") if n.strip()}
        # With --only, just check those birds' clips: a full check takes a long time.
        report = check(ear, {n: c for n, c in clips.items() if n in only} if only else clips, taxa)
        if not only: json.dump(report, open(a.report, "w"), indent=0)
        flagged = [n for n, r in report.items() if bad(r)]
        print(f"{len(flagged)} of {len(clips)} clips don't clearly have their bird in them.", flush=True)
        if a.check:
            for n in flagged: print(f"  {n}: own {report[n]['own']}, bird {report[n]['bird']:.2f}, top {report[n]['top']}")
            return
    todo = [s for s in a.only.split(",") if s.strip()] if a.only else \
        [n for n, r in report.items() if bad(r)] + [s for s in species if s not in clips]
    overrides = json.load(open(OVERRIDES))
    changed = 0
    for k, name in enumerate(todo, 1):
        name = name.strip()
        sci = (taxa.get(name) or {}).get("species")
        if not sci: print(f"[{k}/{len(todo)}] {name}: no scientific name", flush=True); continue
        if (overrides.get(name) or {}).get("skip"): continue
        cur = report.get(name, {})
        cur_score = cur.get("own") if cur.get("own") is not None else (cur.get("bird") if cur else None)
        others = {ear.index(o, (taxa.get(o) or {}).get("species")) for o in species if o != name} - {None}
        best, target, n, sc = pick(ear, name, sci, cur_score, others)
        if not best:
            if cur.get("own") is not None and cur["own"] < 0.05 and cur.get("bird", 0) >= 0.8 and name in clips:
                # Confidently a different bird and nothing better: silence beats the wrong bird.
                old = clips.pop(name)
                os.remove(os.path.join(SOUNDS, old["f"]))
                other = cur.get("top", "").split("_")[-1]
                def avoid(ov):
                    ov["avoid"] = ov.get("avoid", []) + [f"XC{old['xc']} sounds like a {other}"]
                    ov.pop("xc", None); ov.pop("start", None)
                commit(name, remove=True, ov_change=avoid if old.get("xc") else None)
                print(f"[{k}/{len(todo)}] {name}: removed (it was a {cur.get('top', '').split('_')[-1]}; nothing better found)", flush=True)
                continue
            print(f"[{k}/{len(todo)}] {name}: kept as is ({n} candidates, best {sc if sc is None else round(sc, 2)})", flush=True)
            continue
        rec = best["rec"]
        out = f"{slug(name)}.mp3"
        encode(best["file"], best["start"], os.path.join(SOUNDS, out), name, rec)
        entry = {"f": out, **({"xc": rec["xc"]} if rec["src"] == "xc" else {"inat": rec["inat"]}), "by": rec["by"], "lic": rec["lic"], "d": CLIP}
        clips[name] = entry
        pin = (lambda ov: ov.update({"xc": rec["xc"], "start": round(best["start"], 2)})) if rec["src"] == "xc" else None
        commit(name, entry, pin)
        changed += 1
        print(f"[{k}/{len(todo)}] {name}: {'XC' + str(rec['xc']) if rec['src'] == 'xc' else 'iNat ' + str(rec['inat'])} @{best['start']:.1f}s, "
              f"BirdNET {best['score']:.2f}" + ("" if target is not None else f" (doesn't know it; closest: {best['hears']})"), flush=True)
        os.remove(best["file"])
    print(f"\nRe-picked {changed} clips. Now run: node tools/bird-sounds/build.mjs --credits-only", flush=True)

if __name__ == "__main__":
    main()
