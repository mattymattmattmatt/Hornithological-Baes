import { createRequire } from "node:module";
import { execSync } from "node:child_process";
const { chromium } = createRequire(execSync("npm root -g").toString().trim() + "/")("playwright");
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
const [glb, out, orbit = "0deg 90deg auto", size = "512"] = process.argv.slice(2);
const mv = readFileSync(process.env.MODEL_VIEWER_JS);
const srv = http.createServer((req, res) => {
  if (req.url === "/mv.js") { res.setHeader("Content-Type", "text/javascript"); return res.end(mv); }
  if (req.url === "/m.glb") { res.setHeader("Content-Type", "model/gltf-binary"); return res.end(readFileSync(glb)); }
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><html><body style="margin:0;background:transparent">
<script type="module" src="/mv.js"></script>
<model-viewer id="m" src="/m.glb" camera-orbit="${orbit}" field-of-view="20deg" environment-image="neutral" exposure="1.1" shadow-intensity="0" interaction-prompt="none"
 style="width:${size}px;height:${size}px;background:transparent;--poster-color:transparent"><div slot="progress-bar"></div></model-viewer></body></html>`);
}).listen(0);
const port = srv.address().port;
const b = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const p = await b.newPage({ viewport: { width: +size, height: +size } });
if (process.env.DEBUG) { p.on("console", m => console.log("console:", m.text())); p.on("pageerror", e => console.log("err:", e.message)); p.on("requestfailed", r => console.log("fail:", r.url())); }
await p.goto(`http://127.0.0.1:${port}/`);
await p.waitForFunction(() => document.getElementById("m")?.loaded, null, { timeout: 60000 });
await p.waitForTimeout(800);
await p.locator("#m").screenshot({ path: out, omitBackground: true });
await b.close(); srv.close();
