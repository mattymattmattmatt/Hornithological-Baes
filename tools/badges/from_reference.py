#!/usr/bin/env python3
"""Turn finished badge designs (flat images) into double-sided 3D medals with the Meshy API.

For each <id>.png in a folder of reference designs:
  1. image-to-image: a crisp high-resolution redraw of that exact design   -> <work>/<id>/hero.png
  2. multi-image-to-3D with the redraw as both the front and the back view  -> <work>/<id>/raw.glb
     (so the medal shows its design on both faces)
Then: BADGE_WORK=<work> BADGE_OUT=tools/badges/v2-gpt bash tools/badges/finish.sh

  python3 tools/badges/from_reference.py <folder of id.png> <work dir> [id,id,...]
In a cloud session the network proxy adds the Meshy key; elsewhere set MESHY_KEY.
Steps already done are skipped, so it can be re-run after a failure.
About 36 credits a badge (6 for the redraw, 30 for the model).
"""
import base64, glob, json, os, sys, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
KEY=os.environ.get("MESHY_KEY", "proxy-injected")
API="https://api.meshy.ai/openapi"
def call(method, path, body=None):
    req=urllib.request.Request(API+path, method=method, data=json.dumps(body).encode() if body is not None else None,
        headers={"Authorization":f"Bearer {KEY}","Content-Type":"application/json"})
    for i in range(5):
        try:
            with urllib.request.urlopen(req, timeout=180) as r: return json.loads(r.read())
        except urllib.error.HTTPError as e:
            msg=e.read().decode(errors="replace")
            if e.code==429 or e.code>=500: time.sleep(10*(i+1)); continue
            raise RuntimeError(f"{method} {path}: HTTP {e.code} {msg}")
        except Exception: time.sleep(10*(i+1))
    raise RuntimeError("gave up")
def wait(path):
    while True:
        t=call("GET",path)
        if t.get("status")=="SUCCEEDED": return t
        if t.get("status") in ("FAILED","CANCELED","EXPIRED"): raise RuntimeError(f"{path}: {t.get('status')} {t.get('task_error')}")
        time.sleep(8)
def datauri(p): return "data:image/png;base64,"+base64.b64encode(open(p,"rb").read()).decode()
def download(url, path):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent":"badge-maker"}), timeout=300) as r: open(path,"wb").write(r.read())
REF, WORK = sys.argv[1], sys.argv[2]
P=("Recreate this exact medal as a crisp high-resolution 3D product render: a thick round gold coin medallion seen straight-on from the front, "
   "with exactly the same design, symbols, colours and composition as the reference, raised embossed detail, polished gold rim. "
   "Centered, filling the frame, plain white background, no text, no shadow.")
COMMON={"ai_model":"latest","should_texture":True,"enable_pbr":True,"texture_resolution":"2k","should_remesh":True,"topology":"triangle","target_polycount":30000,"target_formats":["glb"],"origin_at":"center"}
def one(i):
    d=os.path.join(WORK,i); os.makedirs(d,exist_ok=True)
    sp=os.path.join(d,"state.json"); st=json.load(open(sp)) if os.path.exists(sp) else {}
    save=lambda: json.dump(st,open(sp,"w"))
    try:
        if "img" not in st: st["img"]=call("POST","/v1/image-to-image",{"ai_model":"nano-banana-2","prompt":P,"reference_image_urls":[datauri(os.path.join(REF,i+".png"))],"aspect_ratio":"1:1"})["result"]; save()
        hero=os.path.join(d,"hero.png")
        if not os.path.exists(hero): t=wait(f"/v1/image-to-image/{st['img']}"); download(t["image_urls"][0],hero)
        if "model" not in st: h=datauri(hero); st["model"]=call("POST","/v1/multi-image-to-3d",dict(COMMON,image_urls=[h,h]))["result"]; save()
        raw=os.path.join(d,"raw.glb")
        if not os.path.exists(raw): t=wait(f"/v1/multi-image-to-3d/{st['model']}"); download(t["model_urls"]["glb"],raw)
        print(i,"done",flush=True)
    except Exception as e:
        print(i,"FAILED",e,flush=True); st.clear(); save()
ids=[os.path.basename(p)[:-4] for p in sorted(glob.glob(os.path.join(REF,"*.png")))]
only=[s for s in (sys.argv[3] if len(sys.argv)>3 else "").split(",") if s]
if only: ids=[i for i in ids if i in only]
with ThreadPoolExecutor(6) as ex: list(ex.map(one,ids))
print("balance",call("GET","/v1/balance").get("balance"))
