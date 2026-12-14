#!/usr/bin/env node
// Builds the mystery silhouettes the Birbdex shows for species nobody has
// snapped yet.
//
// Silhouettes come from PhyloPic (https://www.phylopic.org). Only public-domain
// images (CC0 or the Public Domain Mark) are used, so none need a credit. Each
// species gets the closest silhouette PhyloPic has: the species itself, else
// one from its genus, family or order, else a generic bird. Species that share
// a silhouette share one file.
//
// Needs Node 18+ and ffmpeg on your PATH. No API key needed.
//
//   node tools/bird-silhouettes/build.mjs          # build everything
//   node tools/bird-silhouettes/build.mjs --fresh  # forget cached lookups first
//
// Writes one sprite sheet, silhouettes/sprite-<hash>.png (every silhouette in a
// square cell, black on transparent), and silhouettes/silhouettes.json, which
// maps each species name to its cell. One file instead of hundreds, so phones
// make a single request rather than a burst the host may refuse.
// Then run from_photos.py to give the species PhyloPic didn't draw a shape of
// their own, cut from an iNaturalist photo.
// Species names that need a different search name reuse the "as" entries in
// tools/bird-sounds/overrides.json. A silhouette that doesn't read well as a
// bird can be skipped in tools/bird-silhouettes/overrides.json.

import { readFile, writeFile, mkdir, rm, readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OUT_DIR = path.join(ROOT, "silhouettes");
const SPECIES_FILE = path.join(ROOT, "species-au.json");
const SOUND_OVERRIDES = path.join(ROOT, "tools/bird-sounds/overrides.json");
const OVERRIDES = path.join(ROOT, "tools/bird-silhouettes/overrides.json");
const WORK = path.join(os.tmpdir(), "hb-bird-silhouettes");
const FRESH = process.argv.includes("--fresh");

const GBIF = "https://api.gbif.org/v1";
const GBIF_BACKBONE = "d7dddbf4-2cf0-4f39-9b2a-bb099caae36c";
const PHYLOPIC = "https://api.phylopic.org";
const UA = "HornithologicalBaes-bird-silhouettes/1.0 (non-commercial hobby app)";
const SIZE = 192;

const log = (...m) => console.log(...m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normName(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[‘’ʼ`']/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\bgray\b/g, "grey")
    .trim();
}

async function getJson(url, tries = 4) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (i >= tries) throw new Error(`${url}: ${err.message}`);
      await sleep(1000 * 2 ** i);
    }
  }
}

async function pool(items, n, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; await fn(items[i], i); }
  }));
}

async function cached(file, make) {
  const p = path.join(WORK, file);
  if (!FRESH && existsSync(p)) return JSON.parse(await readFile(p, "utf8"));
  const v = await make();
  await writeFile(p, JSON.stringify(v));
  return v;
}

// ---------- species -> taxonomy (GBIF) ----------

async function taxonomyFor(name) {
  const q = encodeURIComponent(name);
  const j = await getJson(`${GBIF}/species/search?q=${q}&qField=VERNACULAR&datasetKey=${GBIF_BACKBONE}&highertaxonKey=212&limit=20`);
  const want = normName(name);
  const hits = (j?.results || []).filter((r) =>
    (r.vernacularNames || []).some((v) => normName(v.vernacularName) === want));
  const pick = hits.find((r) => r.taxonomicStatus === "ACCEPTED" && r.rank === "SPECIES")
    || hits.find((r) => r.rank === "SPECIES" || r.rank === "SUBSPECIES");
  if (!pick) return null;
  let rec = pick;
  const accepted = pick.acceptedKey && pick.acceptedKey !== pick.key ? await getJson(`${GBIF}/species/${pick.acceptedKey}`) : null;
  if (accepted) rec = accepted;
  return { species: rec.species || rec.canonicalName || null, genus: rec.genus || null, family: rec.family || null, order: rec.order || null };
}

// ---------- taxon name -> public-domain silhouette (PhyloPic) ----------

let build = null;
async function phylopicJson(pathAndQuery) {
  await sleep(150);
  const sep = pathAndQuery.includes("?") ? "&" : "?";
  return getJson(`${PHYLOPIC}${pathAndQuery}${sep}build=${build}`);
}

async function silhouetteForTaxon(name) {
  const nodes = await phylopicJson(`/nodes?filter_name=${encodeURIComponent(name.toLowerCase())}&embed_items=true&page=0`);
  // Each name is a list of parts, e.g. [{ class: "scientific", text: "Aves" }, { class: "citation", … }].
  const node = (nodes?._embedded?.items || []).find((n) => (n.names || []).some((parts) =>
    [].concat(parts).some((x) => x.class === "scientific" && normName(x.text) === normName(name))));
  if (!node) return null;
  const nodeId = node._links.self.href.split("/")[2].split("?")[0];
  const imgs = await phylopicJson(`/images?filter_clade=${nodeId}&filter_license_by=false&filter_license_nc=false&filter_license_sa=false&embed_items=true&page=0`);
  const items = imgs?._embedded?.items || [];
  // Candidates in order: silhouettes of this exact taxon, then any within it.
  const exact = (it) => normName(it._links.specificNode?.title) === normName(name);
  const ordered = [...items.filter(exact), ...items.filter((it) => !exact(it))];
  const out = [];
  for (const it of ordered.slice(0, 12)) {
    const rasters = (it._links.rasterFiles || [])
      .map((f) => ({ href: f.href, max: Math.max(...String(f.sizes).split("x").map(Number)) }))
      .sort((a, b) => a.max - b.max);
    const raster = rasters.find((r) => r.max >= SIZE * 2) || rasters[rasters.length - 1];
    if (!raster) continue;
    out.push({
      id: it._links.self.href.split("/")[2].split("?")[0],
      of: it._links.specificNode?.title || name,
      license: it._links.license?.href || "",
      url: raster.href
    });
  }
  return out.length ? out : null;
}

const CELL = 128;   // px per sprite cell
async function toPng(url, dest) {
  const src = path.join(WORK, `${path.basename(dest)}.src.png`);
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  await writeFile(src, Buffer.from(await res.arrayBuffer()));
  // Fit inside SIZE x SIZE, keep only the shape (grey + alpha) to stay tiny.
  await run("ffmpeg", ["-y", "-loglevel", "error", "-i", src,
    "-vf", `scale=w=${CELL - 8}:h=${CELL - 8}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=${CELL}:${CELL}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
    "-frames:v", "1", dest]);
}

// ---------- main ----------

async function main() {
  await mkdir(WORK, { recursive: true });
  await mkdir(OUT_DIR, { recursive: true });
  build = (await getJson(`${PHYLOPIC}/`)).build;
  log(`PhyloPic build ${build}`);

  const species = JSON.parse(await readFile(SPECIES_FILE, "utf8")).species.map((s) => s.name.trim());
  const aliases = existsSync(SOUND_OVERRIDES) ? JSON.parse(await readFile(SOUND_OVERRIDES, "utf8")) : {};
  const overrides = existsSync(OVERRIDES) ? JSON.parse(await readFile(OVERRIDES, "utf8")) : {};
  const skip = (overrides.skip || []).map((x) => String(x).split(" ")[0]);
  const usable = (c) => c && !skip.some((p) => c.id.startsWith(p));

  log(`Looking up ${species.length} species on GBIF…`);
  const taxa = await cached("taxa.json", async () => {
    const out = {};
    let done = 0;
    await pool(species, 6, async (name) => {
      const search = aliases[name]?.as || name;
      try { out[name] = await taxonomyFor(search); } catch (err) { log(`  ${name}: ${err.message}`); out[name] = null; }
      if (++done % 100 === 0) log(`  ${done} / ${species.length}`);
    });
    return out;
  });
  const missingTaxa = species.filter((n) => !taxa[n]);
  if (missingTaxa.length) log(`  No taxonomy for ${missingTaxa.length}: ${missingTaxa.join(", ")}`);

  // Each distinct taxon name is looked up once.
  const names = new Set(["Aves"]);
  for (const t of Object.values(taxa)) if (t) for (const k of ["species", "genus", "family", "order"]) if (t[k]) names.add(t[k]);
  log(`Finding silhouettes for ${names.size} taxa on PhyloPic…`);
  const found = await cached("phylopic-v2.json", async () => {
    const out = {};
    let done = 0;
    await pool([...names], 3, async (n) => {
      try { out[n] = await silhouetteForTaxon(n); } catch (err) { log(`  ${n}: ${err.message}`); out[n] = null; }
      if (++done % 100 === 0) log(`  ${done} / ${names.size}`);
    });
    return out;
  });
  const firstUsable = (taxon) => (found[taxon] || []).find(usable) || null;
  const everything = Object.values(found).flat().filter(Boolean);
  const generic = (overrides.generic && everything.find((c) => c.id.startsWith(overrides.generic))) || firstUsable("Aves");
  if (!generic) throw new Error("PhyloPic has no public-domain bird silhouette; can't continue.");

  const files = {};
  const exact = [];   // species PhyloPic drew themselves
  const levels = { species: 0, genus: 0, family: 0, order: 0, generic: 0 };
  const used = new Map();   // image id -> file name
  for (const name of species) {
    const t = taxa[name] || {};
    let pick = null, level = "generic";
    for (const k of ["species", "genus", "family", "order"]) {
      const c = t[k] && firstUsable(t[k]);
      if (c) { pick = c; level = k; break; }
    }
    pick = pick || generic;
    levels[level]++;
    if (level === "species") exact.push(name);
    if (!used.has(pick.id)) used.set(pick.id, { file: `${pick.id.slice(0, 8)}.png`, ...pick });
    files[name] = used.get(pick.id).file;
  }

  // Every silhouette goes in one sprite sheet, generic first.
  const cells = [generic, ...[...used.values()].filter((u) => u.id !== generic.id)];
  const index = new Map(cells.map((c, i) => [c.id, i]));
  const tiles = path.join(WORK, "tiles");
  await rm(tiles, { recursive: true, force: true });
  await mkdir(tiles, { recursive: true });
  log(`Drawing ${cells.length} silhouettes…`);
  await pool(cells.map((c, i) => ({ c, i })), 4, ({ c, i }) => toPng(c.url, path.join(tiles, `t${String(i).padStart(4, "0")}.png`)));
  const cols = 16, rows = Math.ceil(cells.length / cols);
  const sheet = path.join(WORK, "sprite.png");
  await run("ffmpeg", ["-y", "-loglevel", "error", "-framerate", "1", "-i", path.join(tiles, "t%04d.png"),
    "-vf", `tile=${cols}x${rows}:color=0x00000000,format=ya8`, "-frames:v", "1", sheet]);
  const buf = await readFile(sheet);
  const spriteName = `sprite-${createHash("sha1").update(buf).digest("hex").slice(0, 8)}.png`;

  // Rebuild the folder from scratch so retired files don't linger.
  for (const f of await readdir(OUT_DIR)) if (f.endsWith(".png")) await rm(path.join(OUT_DIR, f));
  await writeFile(path.join(OUT_DIR, spriteName), buf);
  const cellOf = {};
  for (const [name, file] of Object.entries(files)) {
    const u = [...used.values()].find((x) => x.file === file);
    cellOf[name] = index.get(u.id);
  }
  await writeFile(path.join(OUT_DIR, "silhouettes.json"), JSON.stringify({
    about: "Mystery silhouettes for the Birbdex, from PhyloPic (public domain). Built by tools/bird-silhouettes/build.mjs.",
    sprite: spriteName, cols, rows, generic: 0, exact,
    files: cellOf
  }));
  let bytes = 0;
  for (const f of await readdir(OUT_DIR)) bytes += (await stat(path.join(OUT_DIR, f))).size;
  log(`Done. Matched by species ${levels.species}, genus ${levels.genus}, family ${levels.family}, order ${levels.order}, generic ${levels.generic}. ${(bytes / 1024).toFixed(0)} KB in silhouettes/.`);
}

main().catch((err) => { console.error(err); process.exit(1); });
