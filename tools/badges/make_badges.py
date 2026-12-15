#!/usr/bin/env python3
"""Make badge art with the Meshy API.

For each badge in badges.json:
  1. text-to-image: a hero render of the medallion   -> work/<id>/hero.png
  2. image-to-3D from that image (textured, PBR)      -> work/<id>/raw.glb
Then compress.mjs shrinks the models into badges/<id>.glb and render.mjs draws badges/<id>.png.

  MESHY_KEY=... python3 tools/badges/make_badges.py [--only id,id] [--redo]
(In a cloud session the network proxy adds the key; MESHY_KEY may then be any placeholder.)
Steps already done are skipped, so the script can be re-run after a failure.
"""
import argparse, json, os, sys, time, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.environ.get("BADGE_WORK", os.path.join(HERE, "work"))
API = "https://api.meshy.ai/openapi"
KEY = os.environ.get("MESHY_KEY", "proxy-injected")

def call(method, path, body=None):
    req = urllib.request.Request(API + path, method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": f"Bearer {KEY}", "Content-Type": "application/json"})
    for i in range(5):
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            msg = e.read().decode(errors="replace")
            if e.code == 429 or e.code >= 500:
                time.sleep(10 * (i + 1)); continue
            raise SystemExit(f"{method} {path}: HTTP {e.code} {msg}")
        except Exception:
            time.sleep(10 * (i + 1))
    raise SystemExit(f"{method} {path}: gave up")

def wait(path, what):
    while True:
        t = call("GET", path)
        st = t.get("status")
        if st == "SUCCEEDED": return t
        if st in ("FAILED", "CANCELED", "EXPIRED"):
            raise RuntimeError(f"{what}: {st} {t.get('task_error')}")
        time.sleep(8)

def download(url, path):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "badge-maker"}), timeout=300) as r:
        data = r.read()
    open(path, "wb").write(data)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="")
    ap.add_argument("--redo", action="store_true", help="make new art even if some exists")
    ap.add_argument("--image-model", default="nano-banana-2")
    a = ap.parse_args()
    cfg = json.load(open(os.path.join(HERE, "badges.json")))
    only = {s for s in a.only.split(",") if s}
    for b in cfg["badges"]:
        if only and b["id"] not in only: continue
        d = os.path.join(WORK, b["id"]); os.makedirs(d, exist_ok=True)
        state_path = os.path.join(d, "state.json")
        if a.redo:
            for f in ("state.json", "hero.png", "raw.glb"):
                if os.path.exists(os.path.join(d, f)): os.remove(os.path.join(d, f))
        state = json.load(open(state_path)) if os.path.exists(state_path) else {}
        save = lambda: json.dump(state, open(state_path, "w"), indent=1)
        try:
            if "image_task" not in state:
                prompt = cfg["template"].replace("{RIM}", b.get("rim", cfg["rim"])) \
                    .replace("{SUBJECT}", b["subject"]).replace("{COLOURS}", b["colours"])
                state["image_task"] = call("POST", "/v1/text-to-image",
                                           {"ai_model": a.image_model, "prompt": prompt, "aspect_ratio": "1:1"})["result"]
                save()
            if not os.path.exists(os.path.join(d, "hero.png")):
                t = wait(f"/v1/text-to-image/{state['image_task']}", b["id"] + " image")
                download(t["image_urls"][0], os.path.join(d, "hero.png"))
                print(f"{b['id']}: hero image ({t.get('consumed_credits')} credits)", flush=True)
            if "model_task" not in state:
                state["model_task"] = call("POST", "/v1/image-to-3d", {
                    "input_task_id": state["image_task"], "ai_model": "latest",
                    "should_texture": True, "enable_pbr": True, "texture_resolution": "2k",
                    "should_remesh": True, "topology": "triangle", "target_polycount": 30000,
                    "target_formats": ["glb"], "origin_at": "center"})["result"]
                save()
            if not os.path.exists(os.path.join(d, "raw.glb")):
                t = wait(f"/v1/image-to-3d/{state['model_task']}", b["id"] + " model")
                download(t["model_urls"]["glb"], os.path.join(d, "raw.glb"))
                print(f"{b['id']}: 3D model ({t.get('consumed_credits')} credits)", flush=True)
        except RuntimeError as e:
            print(f"{b['id']}: FAILED {e}", flush=True)
            state.clear(); save()
    print("balance:", call("GET", "/v1/balance").get("balance"))

if __name__ == "__main__":
    main()
