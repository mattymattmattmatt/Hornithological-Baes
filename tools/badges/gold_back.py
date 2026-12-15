"""Repaint the back face of a Meshy coin GLB as plain polished gold.
Meshy colours the back of a coin from its front, so a "plain gold" back comes out tinted.
This paints every back-facing triangle inside the rim with flat polished gold (base colour,
metal/roughness and a flat normal map); the front and the rim are left as Meshy made them.

usage: python3 tools/badges/gold_back.py raw.glb out.glb   (needs: pip install pygltflib pillow numpy)"""
import sys, io, base64
import numpy as np
from PIL import Image, ImageDraw, ImageFilter
from pygltflib import GLTF2, ImageFormat
src, dst = sys.argv[1:3]
g = GLTF2().load(src)
blob = g.binary_blob()
def acc(i):
    a = g.accessors[i]; bv = g.bufferViews[a.bufferView]
    n = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[a.type]
    dt = {5126: np.float32, 5125: np.uint32, 5123: np.uint16, 5121: np.uint8}[a.componentType]
    off = (bv.byteOffset or 0) + (a.byteOffset or 0)
    return np.frombuffer(blob, dt, a.count * n, off).reshape(a.count, n) if n > 1 else np.frombuffer(blob, dt, a.count, off)
def img(i):
    bv = g.bufferViews[g.images[i].bufferView]
    return Image.open(io.BytesIO(blob[(bv.byteOffset or 0):(bv.byteOffset or 0) + bv.byteLength]))
p = g.meshes[0].primitives[0]
pos, uv, idx = acc(p.attributes.POSITION), acc(p.attributes.TEXCOORD_0), acc(p.indices).reshape(-1, 3)
tri = pos[idx]
nrm = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]); nrm /= np.linalg.norm(nrm, axis=1, keepdims=True) + 1e-12
zmid = (pos[:, 2].min() + pos[:, 2].max()) / 2
back = (nrm[:, 2] < -0.5) & (tri[:, :, 2].mean(1) < zmid)
# Only the back face inside the rim: keep the outer ring (the rim) as Meshy made it.
r = np.linalg.norm(tri[:, :, :2].mean(1), axis=1)
back &= r < 0.86 * np.linalg.norm(pos[:, :2], axis=1).max()
mat = g.materials[p.material]
ti = lambda t: g.textures[t.index].source
bc_i, mr_i, nm_i = ti(mat.pbrMetallicRoughness.baseColorTexture), ti(mat.pbrMetallicRoughness.metallicRoughnessTexture), ti(mat.normalTexture) if mat.normalTexture else None
bc = img(bc_i).convert("RGB"); W, H = bc.size
mask = Image.new("L", (W, H), 0); dr = ImageDraw.Draw(mask)
for t in idx[back]:
    dr.polygon([(float(uv[k][0] * W), float(uv[k][1] * H)) for k in t], fill=255)
mask = mask.filter(ImageFilter.MaxFilter(5))
gold = Image.new("RGB", (W, H), (224, 182, 82))
bc.paste(gold, (0, 0), mask)
mr = img(mr_i).convert("RGB"); mr.paste(Image.new("RGB", mr.size, (255, 70, 255)), (0, 0), mask.resize(mr.size))
out = {bc_i: bc, mr_i: mr}
if nm_i is not None:
    nm = img(nm_i).convert("RGB"); nm.paste(Image.new("RGB", nm.size, (128, 128, 255)), (0, 0), mask.resize(nm.size)); out[nm_i] = nm
for i, im in out.items():
    b = io.BytesIO(); im.save(b, "PNG")
    g.images[i].uri = "data:image/png;base64," + base64.b64encode(b.getvalue()).decode(); g.images[i].mimeType = "image/png"; g.images[i].bufferView = None
g.convert_images(ImageFormat.BUFFERVIEW)
g.save_binary(dst)
print(f"{back.sum()} back faces repainted")
