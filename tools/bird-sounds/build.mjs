#!/usr/bin/env node
// Builds a short, quiet-ish bird-call clip for every species in species-au.json.
//
// Recordings come from xeno-canto (https://xeno-canto.org), found through GBIF,
// which mirrors xeno-canto with each recording's own Creative Commons licence,
// with iNaturalist as a backup. Recordings marked "No Derivatives" are skipped,
// because trimming a clip is a derivative. Every clip keeps its recordist and
// licence in sounds/sounds.json and sounds/CREDITS.md. The script picks the
// loudest few seconds of each recording and skips species whose recordings are
// mostly background noise.
//
// Needs Node 18+ and ffmpeg on your PATH. No API key needed.
//
//   node tools/bird-sounds/build.mjs                   # add clips that are missing
//   node tools/bird-sounds/build.mjs --only "Galah"    # rebuild one or more species (comma-separated)
//   node tools/bird-sounds/build.mjs --force           # rebuild every clip
//   node tools/bird-sounds/build.mjs --credits-only    # just rewrite CREDITS.md
//
// tools/bird-sounds/birdnet_pick.py re-picks clips with BirdNET listening, so
// each one really is its bird; run it after this script.
//
// Don't like a clip? Edit tools/bird-sounds/overrides.json, e.g.
//   "Galah":                  { "xc": 123456, "start": 2.5 }   pin a xeno-canto recording
//                                                              ("start" in seconds is optional)
//   "Australian Magpie-Lark": { "as": "Magpie-lark" }          search under another name
//   "Some Bird":              { "skip": true }                 no call for this species
//   "House Sparrow":          { "avoid": ["XC508461 voice"] }   never use these recordings
//                                                              (e.g. ones with someone talking)
// then run the script with --only "Galah".

import { spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SOUNDS_DIR = path.join(ROOT, "sounds");
const MANIFEST = path.join(SOUNDS_DIR, "sounds.json");
const CREDITS = path.join(SOUNDS_DIR, "CREDITS.md");
const OVERRIDES = path.join(ROOT, "tools/bird-sounds/overrides.json");

const XC_DATASET = "b1047888-ae52-4179-9dd5-5448ea342a24";   // xeno-canto on GBIF
const GBIF_BACKBONE = "d7dddbf4-2cf0-4f39-9b2a-bb099caae36c";
const GBIF = "https://api.gbif.org/v1";
const UA = "HornithologicalBaes-bird-sounds/1.0 (non-commercial hobby app)";

const CLIP_MAX = 3.2;        // seconds
const CLIP_MIN = 0.9;
const GOOD_ENOUGH_DB = 25;   // stop trying candidates once a clip is this clear
const CLEAR_DB = 18;         // clarity that's always fine
const MIN_CLARITY_DB = 13;   // below this a clip is mostly background, so leave the species silent
const ANALYSE_SECONDS = 150; // only scan the start of very long recordings

const args = parseArgs(process.argv.slice(2));
const WORK = path.resolve(args.work || path.join(os.tmpdir(), "hb-bird-sounds"));
const CONCURRENCY = Number(args.concurrency || 3);
const MAX_CANDIDATES = Number(args["max-candidates"] || 4);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

const log = (...m) => console.log(...m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- names ----------

export function normName(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[‘’ʼ`']/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\bgray\b/g, "grey")
    .trim();
}

export function slugFor(name) {
  return normName(name).replace(/ /g, "-");
}

// ---------- network ----------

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

async function download(url, dest, tries = 4) {
  if (existsSync(dest) && (await stat(dest)).size > 0) return dest;
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA } });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(dest + ".part"));
      await rm(dest, { force: true });
      await (await import("node:fs/promises")).rename(dest + ".part", dest);
      return dest;
    } catch (err) {
      await rm(dest + ".part", { force: true });
      if (i >= tries) throw new Error(`${url}: ${err.message}`);
      await sleep(1500 * 2 ** i);
    }
  }
}

async function pool(items, n, fn) {
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
}

// ---------- recordings ----------

function parseDuration(desc) {
  // GBIF gives "13 s" (older crawls used "1:05")
  const s = String(desc || "");
  let m = s.match(/^(\d+(?:\.\d+)?)\s*s$/);
  if (m) return Number(m[1]);
  m = s.match(/^(\d+):(\d{2})$/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  return null;
}

export function licenceCode(url) {
  const u = String(url || "").toLowerCase();
  if (u.includes("publicdomain/zero")) return "cc0";
  const m = u.match(/licenses\/([a-z-]+)\/(\d\.\d)/);
  return m ? `${m[1]}/${m[2]}` : null;
}

export function usableLicence(code) {
  return Boolean(code) && !code.includes("nd");
}

export function slimRecord(r) {
  const sound = (r.media || []).find((m) => m.type === "Sound" && m.identifier);
  if (!sound) return null;
  const xc = Number(String(r.catalogNumber || sound.identifier).match(/XC(\d+)/i)?.[1] || 0);
  if (!xc) return null;
  const bg = String(r.associatedTaxa || "").replace(/^has background sounds:\s*/i, "");
  return {
    xc,
    key: r.speciesKey || r.acceptedTaxonKey || r.taxonKey || null,
    vern: r.vernacularName || "",
    sci: r.species || r.scientificName || "",
    behavior: String(r.behavior || "").toLowerCase(),
    life: String(r.lifeStage || "").toLowerCase(),
    year: r.year || 0,
    country: r.countryCode || "",
    url: sound.identifier,
    format: sound.format || "",
    lic: licenceCode(sound.license || r.license),
    by: sound.creator || sound.rightsHolder || r.recordedBy || "Unknown recordist",
    dur: parseDuration(sound.description),
    bg: bg ? bg.split("|").filter(Boolean).length : 0,
  };
}

async function loadAustralianRecordings() {
  const cache = path.join(WORK, "gbif-xc-au.json");
  try {
    const st = await stat(cache);
    if (Date.now() - st.mtimeMs < 14 * 86400e3) return JSON.parse(await readFile(cache, "utf8"));
  } catch {}
  log("Fetching the list of Australian xeno-canto recordings from GBIF…");
  // GBIF gets very slow past ~10,000 results deep, so page through the
  // recordings a few years at a time to keep every offset small.
  const thisYear = new Date().getFullYear();
  const spans = ["1900,2012", "2013,2016", "2017,2019", "2020,2021", "2022,2023", `2024,${thisYear + 1}`];
  const requests = [];
  for (const span of spans) {
    const base = `${GBIF}/occurrence/search?datasetKey=${XC_DATASET}&country=AU&mediaType=Sound&year=${span}&limit=300`;
    const first = await getJson(`${base}&offset=0`);
    requests.push({ page: first });
    for (let o = 300; o < first.count; o += 300) requests.push({ url: `${base}&offset=${o}` });
  }
  const pages = [];
  let fetched = 0;
  await pool(requests, 4, async (req) => {
    pages.push(req.page || await getJson(req.url));
    if (++fetched % 10 === 0) log(`  ${fetched} / ${requests.length} pages`);
  });
  const seen = new Set();
  const out = [];
  for (const p of pages) for (const r of p?.results || []) {
    const s = slimRecord(r);
    if (s && !seen.has(s.xc)) { seen.add(s.xc); out.push(s); }
  }
  await writeFile(cache, JSON.stringify(out));
  log(`  ${out.length} recordings`);
  return out;
}

async function resolveSpeciesKey(name) {
  const q = encodeURIComponent(name);
  const j = await getJson(`${GBIF}/species/search?q=${q}&qField=VERNACULAR&datasetKey=${GBIF_BACKBONE}&highertaxonKey=212&limit=20`);
  const want = normName(name);
  const hits = (j?.results || []).filter((r) =>
    (r.vernacularNames || []).some((v) => normName(v.vernacularName) === want));
  const pick = hits.find((r) => r.taxonomicStatus === "ACCEPTED" && r.rank === "SPECIES")
    || hits.find((r) => r.rank === "SPECIES" || r.rank === "SUBSPECIES");
  if (!pick) return null;
  if (pick.rank === "SUBSPECIES") return pick.speciesKey || pick.acceptedKey || pick.key;
  return pick.acceptedKey || pick.key;
}

async function recordingsForKey(key) {
  const j = await getJson(`${GBIF}/occurrence/search?datasetKey=${XC_DATASET}&taxonKey=${key}&mediaType=Sound&limit=150`);
  return (j?.results || []).map(slimRecord).filter(Boolean);
}

// iNaturalist: a backup for species whose xeno-canto recordings are all
// "No Derivatives". Its API asks for about one request a second.
const INAT = "https://api.inaturalist.org/v1";
const INAT_LICENCES = "cc-by,cc-by-nc,cc-by-sa,cc-by-nc-sa,cc0";
let inatNext = 0;
async function inatJson(url) {
  const wait = Math.max(0, inatNext - Date.now());
  inatNext = Math.max(Date.now(), inatNext) + 1100;
  await sleep(wait);
  return getJson(url);
}

async function inatTaxon(name) {
  const want = normName(name);
  const j = await inatJson(`${INAT}/taxa?q=${encodeURIComponent(name)}&taxon_id=3&rank=species,subspecies&per_page=10`);
  const t = (j?.results || []).find((r) =>
    [r.matched_term, r.preferred_common_name, r.english_common_name].some((n) => n && normName(n) === want));
  if (!t) return null;
  if (t.rank === "subspecies" && Array.isArray(t.ancestor_ids)) {
    return { id: t.ancestor_ids[t.ancestor_ids.length - 2] || t.id, sci: t.name.split(" ").slice(0, 2).join(" ") };
  }
  return { id: t.id, sci: t.name };
}

async function gbifKeyForScientific(sci) {
  const j = await getJson(`${GBIF}/species/match?name=${encodeURIComponent(sci)}&class=Aves&strict=true`);
  if (!j || j.matchType === "NONE") return null;
  return j.acceptedUsageKey || j.speciesKey || j.usageKey || null;
}

export function inatLicence(code) {
  const c = String(code || "").toLowerCase();
  if (c === "cc0") return "cc0";
  return /^cc-by(-nc)?(-sa)?$/.test(c) ? `${c.slice(3)}/4.0` : null;
}

async function inatRecordings(taxonId) {
  const out = [];
  for (const place of ["&place_id=6744", ""]) {   // Australia first, then anywhere
    const j = await inatJson(`${INAT}/observations?taxon_id=${taxonId}&sounds=true&sound_license=${INAT_LICENCES}&quality_grade=research&per_page=30${place}`);
    for (const o of j?.results || []) {
      for (const s of o.sounds || []) {
        const lic = inatLicence(s.license_code);
        if (!s.file_url || !lic) continue;
        out.push({
          src: "inat", inat: o.id, sid: s.id, url: s.file_url, format: s.file_content_type || "",
          lic, by: (o.user && (o.user.name || o.user.login)) || "iNaturalist user",
          behavior: "", life: "", year: o.observed_on_details?.year || 0,
          country: place ? "AU" : "", dur: null, bg: 0,
        });
      }
    }
    if (out.length) break;
  }
  return out;
}

async function recordingByXc(xc) {
  const j = await getJson(`${GBIF}/occurrence/search?datasetKey=${XC_DATASET}&catalogNumber=XC${xc}&limit=1`);
  const r = j?.results?.[0];
  return r ? slimRecord(r) : null;
}

export const recId = (r) => (r.src === "inat" ? `INAT${r.sid}` : `XC${r.xc}`);
const sourceLabel = (r) => (r.src === "inat" ? `iNaturalist observation ${r.inat}` : `xeno-canto XC${r.xc}`);

const NOISY = /(wind|traffic|people|voices|talking|rain|engine|aircraft|plane|machinery|gear|handling|cicada|insect|frog|dog|music|construction)/;
const ODD = /(uncertain|begging|nestling|hatchling|distress|imitation|mimicry|subsong|wing|drumming|feeding|bill)/;

export function preScore(r) {
  let s = 0;
  const b = r.behavior;
  if (/\bsong\b/.test(b)) s += 2;
  else if (/\bcall\b/.test(b)) s += 1.6;
  if (/duet/.test(b)) s += 0.3;
  if (ODD.test(b)) s -= 2.5;
  if (NOISY.test(b)) s -= 1.5;
  if (/juvenile|nestling|immature/.test(r.life)) s -= 1;
  s -= Math.min(r.bg, 6) * 0.35;            // other birds calling in the background
  if (r.dur != null) {
    if (r.dur >= 4 && r.dur <= 45) s += 1;
    else if (r.dur > 120) s -= 1;           // long files: slow to fetch, often ambient
    if (r.dur < 1.5) s -= 1;
  }
  if (r.year >= 2015) s += 0.4;
  if (r.country === "AU") s += 0.5;
  if (/wav/.test(r.format)) s -= 0.8;       // WAV files are big downloads
  return s;
}

// ---------- audio ----------

function run(cmd, argv, { capture = false } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, argv, { stdio: ["ignore", capture ? "pipe" : "ignore", "pipe"] });
    const chunks = [];
    let err = "";
    if (capture) p.stdout.on("data", (c) => chunks.push(c));
    p.stderr.on("data", (c) => { err += c; });
    p.on("error", reject);
    p.on("close", (code) => code === 0
      ? resolve(capture ? Buffer.concat(chunks) : null)
      : reject(new Error(`${cmd} exited ${code}: ${err.slice(-400)}`)));
  });
}

const SR = 22050;
const HOP = 512; // ~23 ms frames, also the FFT size

// ---- "salience": how much each frame stands out from the recording's steady
// background, measured per frequency so that constant surf, wind or hum doesn't
// drown out a clear call, and a burst of broadband noise doesn't count as one.
const HANN = Float32Array.from({ length: HOP }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (HOP - 1)));
const REV = new Uint16Array(HOP);
for (let i = 0, bits = Math.log2(HOP); i < HOP; i++) {
  let x = i, y = 0;
  for (let b = 0; b < bits; b++) { y = (y << 1) | (x & 1); x >>= 1; }
  REV[i] = y;
}
const COS = Float64Array.from({ length: HOP / 2 }, (_, k) => Math.cos((2 * Math.PI * k) / HOP));
const SIN = Float64Array.from({ length: HOP / 2 }, (_, k) => -Math.sin((2 * Math.PI * k) / HOP));
const BIN_LO = Math.round(150 / (SR / HOP)), BIN_HI = Math.round(10000 / (SR / HOP));

function salience(samples) {
  const frames = Math.floor(samples.length / HOP);
  const nb = BIN_HI - BIN_LO;
  const power = new Float32Array(frames * nb);
  const re = new Float64Array(HOP), im = new Float64Array(HOP);
  for (let f = 0; f < frames; f++) {
    const off = f * HOP;
    for (let i = 0; i < HOP; i++) { re[REV[i]] = samples[off + i] * HANN[i]; im[REV[i]] = 0; }
    for (let size = 2; size <= HOP; size <<= 1) {
      const half = size >> 1, step = HOP / size;
      for (let i = 0; i < HOP; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = i + j, b = a + half;
          const tr = re[b] * COS[k] - im[b] * SIN[k], ti = re[b] * SIN[k] + im[b] * COS[k];
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    }
    for (let b = 0; b < nb; b++) {
      const r = re[BIN_LO + b], m = im[BIN_LO + b];
      power[f * nb + b] = r * r + m * m;
    }
  }
  // Background level of each frequency = its 30th percentile over time.
  const floor = new Float64Array(nb);
  const col = new Float32Array(frames);
  let floorTotal = 0;
  for (let b = 0; b < nb; b++) {
    for (let f = 0; f < frames; f++) col[f] = power[f * nb + b];
    col.sort();
    floor[b] = col[Math.floor(frames * 0.3)] + 1e-12;
    floorTotal += floor[b];
  }
  const sal = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let s = 0;
    for (let b = 0; b < nb; b++) {
      const x = power[f * nb + b] - 4 * floor[b];   // ~6 dB above that frequency's background
      if (x > 0) s += x;
    }
    sal[f] = s / floorTotal;
  }
  return sal;
}

// Picks the few seconds that stand out most, trims quiet lead-in and tail,
// rates how clear they are, and works out the gain to apply.
export function analysePcm(samples, forcedStart = null) {
  const frames = Math.floor(samples.length / HOP);
  if (frames < 8) return null;
  const sal = salience(samples);
  const win = Math.min(frames, Math.round((CLIP_MAX * SR) / HOP));

  let best = 0;
  if (forcedStart != null) {
    best = Math.min(Math.max(0, Math.round((forcedStart * SR) / HOP)), frames - win);
  } else {
    let sum = 0, bestSum = -1;
    for (let f = 0; f < frames; f++) {
      sum += sal[f];
      if (f >= win) sum -= sal[f - win];
      if (f >= win - 1 && sum > bestSum) { bestSum = sum; best = f - win + 1; }
    }
  }

  // Clarity: how far the busiest quarter of the window stands above the
  // background. "Active" frames are ones at least as strong as the background.
  const vals = Array.from(sal.subarray(best, best + win)).sort((x, y) => y - x);
  const top = vals.slice(0, Math.max(1, Math.round(vals.length / 4)));
  const clarity = 10 * Math.log10(1 + top.reduce((x, y) => x + y, 0) / top.length);
  const activeShare = vals.filter((v) => v > 1).length / vals.length;
  // Very clear; or fairly clear with some calling (not one blip) and some gaps
  // (busy from start to finish at middling clarity is what wind, surf and crowd
  // noise look like).
  const usable = clarity >= CLEAR_DB || (clarity >= MIN_CLARITY_DB && activeShare >= 0.15 && activeShare <= 0.95);

  let first = -1, last = -1;
  for (let f = best; f < best + win; f++) if (sal[f] > 1) { if (first < 0) first = f; last = f; }
  if (first < 0) { first = best; last = best + win - 1; }
  const pre = Math.round((0.12 * SR) / HOP), post = Math.round((0.35 * SR) / HOP);
  let a = forcedStart != null ? best : Math.max(best, first - pre);
  let b = Math.min(best + win, last + post + 1, frames);
  const minFrames = Math.round((CLIP_MIN * SR) / HOP);
  if (b - a < minFrames) b = Math.min(frames, a + minFrames);
  if (b - a < minFrames) a = Math.max(0, b - minFrames);

  // Level: peak-normalise, but keep busy, harsh calls from being loud.
  let pk = 0, act = 0, actN = 0, all = 0;
  for (let f = a; f < b; f++) {
    let e = 0;
    for (let i = f * HOP, end = i + HOP; i < end; i++) {
      const v = samples[i];
      e += v * v;
      const m = v < 0 ? -v : v;
      if (m > pk) pk = m;
    }
    e /= HOP;
    all += e;
    if (sal[f] > 1) { act += e; actN++; }
  }
  const peakDb = 20 * Math.log10(pk + 1e-9);
  const activeDb = 10 * Math.log10((actN ? act / actN : all / (b - a)) + 1e-12);
  const gain = Math.max(-12, Math.min(-1.5 - peakDb, -17 - activeDb, 30));
  return {
    start: +(a * HOP / SR).toFixed(3),
    duration: +((b - a) * HOP / SR).toFixed(3),
    clarity: +clarity.toFixed(1),
    active: +activeShare.toFixed(2),
    usable,
    gain: +gain.toFixed(1),
  };
}

const better = (x, y) => !y || (x.usable !== y.usable ? x.usable : x.clarity > y.clarity);

async function analyseFile(file, forcedStart) {
  const pcm = await run("ffmpeg", [
    "-v", "error", "-t", String(ANALYSE_SECONDS), "-i", file,
    "-ac", "1", "-ar", String(SR), "-af", "highpass=f=150",
    "-f", "s16le", "-acodec", "pcm_s16le", "-",
  ], { capture: true });
  const n = Math.floor(pcm.length / 2);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
  return analysePcm(samples, forcedStart);
}

async function encodeClip(file, cut, rec, species, out) {
  const d = cut.duration;
  const fadeOut = Math.min(0.3, d / 3);
  await run("ffmpeg", [
    "-v", "error", "-y",
    "-ss", String(cut.start), "-t", String(d), "-i", file,
    "-af", [
      "highpass=f=100",
      `volume=${cut.gain}dB`,
      "afade=t=in:st=0:d=0.04",
      `afade=t=out:st=${(d - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)}`,
    ].join(","),
    "-ac", "1", "-ar", "32000", "-c:a", "libmp3lame", "-b:a", "48k",
    "-map_metadata", "-1", "-id3v2_version", "3",
    "-metadata", `title=${species}`,
    "-metadata", `artist=${rec.by}`,
    "-metadata", `comment=${sourceLabel(rec)}, ${rec.lic === "cc0" ? "CC0" : "CC " + rec.lic.toUpperCase()}, trimmed`,
    out,
  ]);
}

// ---------- main ----------

async function main() {
  await run("ffmpeg", ["-version"]).catch(() => {
    console.error("ffmpeg isn't on your PATH. Install it (e.g. `brew install ffmpeg` or `apt install ffmpeg`) and try again.");
    process.exit(1);
  });
  await mkdir(path.join(WORK, "dl"), { recursive: true });
  await mkdir(SOUNDS_DIR, { recursive: true });

  const species = JSON.parse(await readFile(path.join(ROOT, "species-au.json"), "utf8")).species.map((s) => s.name);
  const overrides = existsSync(OVERRIDES) ? JSON.parse(await readFile(OVERRIDES, "utf8")) : {};
  let manifest = { clips: {} };
  try { manifest = JSON.parse(await readFile(MANIFEST, "utf8")); } catch {}
  const clips = manifest.clips || {};
  if (args["credits-only"]) return finish(clips);   // after birdnet_pick.py

  const only = typeof args.only === "string"
    ? new Set(args.only.split(",").map((s) => normName(s)).filter(Boolean))
    : null;
  const wanted = species.filter((name) => {
    if (only) return only.has(normName(name));
    if (args.force) return true;
    const c = clips[name];
    return !c || !existsSync(path.join(SOUNDS_DIR, c.f));
  });
  // Drop entries for species no longer on the checklist.
  for (const name of Object.keys(clips)) if (!species.includes(name)) delete clips[name];
  log(`${wanted.length} species to build (${species.length} on the checklist).`);
  if (!wanted.length) return finish(clips);

  const au = await loadAustralianRecordings();
  const byName = new Map(), byKey = new Map();
  for (const r of au) {
    const n = normName(r.vern);
    if (n) (byName.get(n) || byName.set(n, []).get(n)).push(r);
    if (r.key) (byKey.get(r.key) || byKey.set(r.key, []).get(r.key)).push(r);
  }

  const missing = [];
  let done = 0;
  await pool(wanted, CONCURRENCY, async (name) => {
    const ov = overrides[name] || {};
    const slug = slugFor(name);
    const tag = `[${++done}/${wanted.length}] ${name}`;
    try {
      if (ov.skip) { delete clips[name]; await rm(path.join(SOUNDS_DIR, `${slug}.mp3`), { force: true }); log(`${tag}: skipped (override)`); return; }

      const usable = (list) => list.filter((r) => usableLicence(r.lic) && /^https?:/.test(r.url));
      const rank = (list) => list
        .map((r) => ({ r, s: preScore(r) }))
        .sort((a, b) => b.s - a.s || (a.r.dur ?? 999) - (b.r.dur ?? 999) || recId(b.r).localeCompare(recId(a.r)))
        .slice(0, MAX_CANDIDATES)
        .map((x) => x.r);
      const lookupName = ov.as || name;
      const files = [];
      const dlDir = path.join(WORK, "dl", slug);
      await mkdir(dlDir, { recursive: true });
      const cleanup = async () => { if (!args.keep) await rm(dlDir, { recursive: true, force: true }); };
      // Downloads and scores each candidate; returns the clearest one.
      const avoid = new Set((ov.avoid || []).map((x) => String(x).split(" ")[0].toUpperCase()));
      const tryAll = async (candidates, forcedStart, best = null) => {
        for (const rec of candidates) {
          if (avoid.has(recId(rec))) continue;
          // Each species downloads into its own folder: two checklist names can
          // share a recording, and one mustn't delete the other's file mid-use.
          const file = path.join(dlDir, `${recId(rec)}.${/mpeg|mp3/.test(rec.format) ? "mp3" : "audio"}`);
          try {
            await download(rec.url, file);
            files.push(file);
            const cut = await analyseFile(file, forcedStart);
            if (cut && better(cut, best?.cut)) best = { rec, cut, file };
            if (cut && cut.usable && cut.clarity >= GOOD_ENOUGH_DB) break;
          } catch (err) {
            log(`${tag}: ${recId(rec)} failed (${err.message.slice(0, 120)})`);
          }
        }
        return best;
      };

      let best = null;
      let tried = 0;
      if (ov.xc) {
        const r = await recordingByXc(ov.xc);
        if (!r) throw new Error(`XC${ov.xc} not found on GBIF`);
        if (!usableLicence(r.lic)) throw new Error(`XC${ov.xc} is licensed ${r.lic} (no derivatives), so it can't be trimmed into a clip`);
        tried = 1;
        best = await tryAll([r], ov.start ?? null);
      } else {
        // 1) xeno-canto: Australian recordings under this name, widened to
        //    recordings from anywhere when there are few shareable ones.
        const local = byName.get(normName(lookupName)) || [];
        const found = usable(local);
        let taxon;
        if (found.length < 2) {
          let key = local[0]?.key || await resolveSpeciesKey(lookupName);
          if (!key) {
            taxon = await inatTaxon(lookupName);
            if (taxon) key = await gbifKeyForScientific(taxon.sci);
          }
          if (key) {
            const seen = new Set(found.map((r) => r.xc));
            for (const r of usable([...(byKey.get(key) || []), ...await recordingsForKey(key)])) {
              if (!seen.has(r.xc)) { seen.add(r.xc); found.push(r); }
            }
          }
        }
        const xcCandidates = rank(found);
        tried += xcCandidates.length;
        best = await tryAll(xcCandidates, ov.start ?? null);
        // 2) iNaturalist, when xeno-canto had nothing clear enough.
        if (!best || !best.cut.usable) {
          if (taxon === undefined) taxon = await inatTaxon(lookupName);
          if (taxon) {
            const inatCandidates = rank(usable(await inatRecordings(taxon.id)));
            tried += inatCandidates.length;
            best = await tryAll(inatCandidates, ov.start ?? null, best);
          }
        }
      }

      if (!tried) { await cleanup(); missing.push(name); log(`${tag}: no shareable recording`); return; }
      if (!best) { await cleanup(); missing.push(name); log(`${tag}: no recording could be decoded`); return; }
      if (!ov.xc && !best.cut.usable) {
        // Better silence than a clip of wind or surf.
        await cleanup();
        delete clips[name];
        await rm(path.join(SOUNDS_DIR, `${slug}.mp3`), { force: true });
        missing.push(name);
        log(`${tag}: only noisy recordings (best clarity ${best.cut.clarity} dB, ${Math.round(best.cut.active * 100)}% busy)`);
        return;
      }

      const outName = `${slug}.mp3`;
      await encodeClip(best.file, best.cut, best.rec, name, path.join(SOUNDS_DIR, outName));
      const entry = { f: outName };
      if (best.rec.src === "inat") entry.inat = best.rec.inat; else entry.xc = best.rec.xc;
      Object.assign(entry, { by: best.rec.by, lic: best.rec.lic, d: +best.cut.duration.toFixed(1) });
      clips[name] = entry;
      log(`${tag}: ${recId(best.rec)} by ${best.rec.by} (${best.rec.lic}) @${best.cut.start}s, ${best.cut.duration}s, clarity ${best.cut.clarity} dB, ${Math.round(best.cut.active * 100)}% busy`);
      await cleanup();
    } catch (err) {
      missing.push(name);
      log(`${tag}: error ${err.message}`);
    }
  });

  if (missing.length) log(`\nNo clip for ${missing.length} species:\n  ${missing.join("\n  ")}`);
  await finish(clips);
}

async function finish(clips) {
  const sorted = Object.fromEntries(Object.entries(clips).sort(([a], [b]) => a.localeCompare(b)));
  const manifest = {
    about: "Short bird-call clips trimmed from xeno-canto and iNaturalist recordings. Each clip keeps its recording's licence; see CREDITS.md.",
    clips: sorted,
  };
  await writeFile(MANIFEST, JSON.stringify(manifest, null, 0).replace(/},"/g, '},\n"') + "\n");
  const lines = [
    "# Bird call credits",
    "",
    "Every bird call in this app is a short excerpt (trimmed, filtered and level-adjusted) of a recording shared on [xeno-canto](https://xeno-canto.org) or [iNaturalist](https://www.inaturalist.org).",
    "Thank you to the recordists below. Each clip is shared under the same licence as the recording it came from.",
    "",
    "| Species | Recording | Recordist | Licence |",
    "| --- | --- | --- | --- |",
  ];
  for (const [name, c] of Object.entries(sorted)) {
    const lic = c.lic === "cc0"
      ? "[CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/)"
      : `[CC ${c.lic.split("/")[0].toUpperCase()} ${c.lic.split("/")[1]}](https://creativecommons.org/licenses/${c.lic}/)`;
    const rec = c.inat
      ? `[iNaturalist ${c.inat}](https://www.inaturalist.org/observations/${c.inat})`
      : `[XC${c.xc}](https://xeno-canto.org/${c.xc})`;
    lines.push(`| ${name} | ${rec} | ${c.by.replace(/\|/g, "/")} | ${lic} |`);
  }
  await writeFile(CREDITS, lines.join("\n") + "\n");
  log(`\nWrote ${Object.keys(sorted).length} clips to ${path.relative(ROOT, SOUNDS_DIR)}/`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
