/**
 * Flock calendar and the weekly bounty pick.
 *
 * This mirrors the same functions in index.html so the app and the Cloud
 * Function always agree on the week and on which birb is the bounty. If you
 * change one, change the other.
 */

const FLOCK_TZ = "Australia/Adelaide";
const BOUNTY_LOOKBACK_DAYS = 21;

// Mirrors normalizeName() in index.html.
function nameKey(s) {
  return (s || "").toString().trim().toLowerCase()
    .replace(/[’‘]/g, "'").replace(/[–—]/g, "-").replace(/\s+/g, " ");
}

const tzParts = new Intl.DateTimeFormat("en-US", {
  timeZone: FLOCK_TZ, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
  hour: "numeric", minute: "numeric", second: "numeric"
});
function tzOffsetMs(ms) {
  const p = {};
  for (const { type, value } of tzParts.formatToParts(new Date(ms))) p[type] = Number(value);
  if (p.hour === 24) p.hour = 0;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}
// Day numbers count whole days since 1 Jan 1970 on the Adelaide calendar.
const dayNumberOf = (ms) => Math.floor((ms + tzOffsetMs(ms)) / 864e5);
const dayKey = (dayNum) => new Date(dayNum * 864e5).toISOString().slice(0, 10);
const mondayOf = (dayNum) => dayNum - ((dayNum + 3) % 7);
function dayStartMs(dayNum) {
  const guess = dayNum * 864e5;
  let t = guess - tzOffsetMs(guess);
  const off = tzOffsetMs(t);
  if (guess - off !== t) t = guess - off;
  return t;
}

function hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
// Ranks species by a hash of (seed, species), so a species' rank doesn't move
// when other species come or go.
const rankBySeed = (keys, seed) => keys
  .map((k) => ({ k, h: hashString(`${seed}:${k}`) }))
  .sort((a, b) => b.h - a.h || (a.k < b.k ? -1 : 1))
  .map((x) => x.k);

// timeline: every post, oldest first, as { id, t (ms), key, name }.
function pickBounty(monday, timeline) {
  const start = dayStartMs(monday);
  const recentFrom = dayStartMs(monday - BOUNTY_LOOKBACK_DAYS);
  const names = new Map();
  const recent = new Set();
  for (const p of timeline) {
    if (p.t >= start) continue;
    if (!names.has(p.key)) names.set(p.key, p.name);
    if (p.t >= recentFrom) recent.add(p.key);
  }
  const pool = [...names.keys()].filter((k) => !recent.has(k));
  if (!pool.length) return null;
  const key = rankBySeed(pool, `bounty:${dayKey(monday)}`)[0];
  return { key, name: names.get(key) };
}

// Every post's species and time, oldest first (the same order the app uses).
async function flockTimeline(db) {
  const snap = await db.collection("birdPhotos").select("birdName", "createdAt").get();
  return snap.docs
    .map((d) => {
      const created = d.get("createdAt");
      return {
        id: d.id,
        t: created && typeof created.toMillis === "function" ? created.toMillis() : Date.now(),
        key: nameKey(d.get("birdName")),
        name: (d.get("birdName") || "").toString().trim()
      };
    })
    .filter((p) => p.key && p.key !== "unknown birb")
    .sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

module.exports = {
  FLOCK_TZ, nameKey, dayNumberOf, dayKey, mondayOf, dayStartMs, pickBounty, flockTimeline
};
