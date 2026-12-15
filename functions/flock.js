/**
 * Flock calendar and the weekly bounty pick.
 *
 * This mirrors the same functions in index.html so the app and the Cloud
 * Function always agree on the week and on which birb is the bounty. If you
 * change one, change the other.
 */

const FLOCK_TZ = "Australia/Adelaide";

// The bounty is always a very common bird around Adelaide: the "very common"
// species in species-au.json that iNaturalist users have recorded at least
// 300 times within 30 km of the city. Keep in step with BOUNTY_BIRDS in index.html.
const BOUNTY_BIRDS = [
  "Australasian Grebe", "Australian Magpie", "Australian Magpie-Lark", "Australian Pelican",
  "Australian Wood Duck", "Black Swan", "Common Starling", "Crested Pigeon", "Crimson Rosella",
  "Dusky Moorhen", "Eastern Rosella", "Eurasian Blackbird", "Eurasian Coot", "Galah",
  "Grey Currawong", "Grey Teal", "House Sparrow", "Laughing Kookaburra", "Little Corella",
  "Little Wattlebird", "Masked Lapwing", "New Holland Honeyeater", "Noisy Miner",
  "Pacific Black Duck", "Rainbow Lorikeet", "Red Wattlebird", "Rock Pigeon", "Silver Gull",
  "Silvereye", "Sulphur-crested Cockatoo", "Superb Fairywren", "Welcome Swallow",
  "White-faced Heron", "White-plumed Honeyeater", "Willie Wagtail", "Yellow-faced Honeyeater"
];

// Mirrors normalizeName() in index.html.
// Birds that were in the list twice under two names: posts under the old name count as the kept one.
// Keep in step with NAME_ALIASES in index.html.
const NAME_ALIASES = {
  "australian crake": "australian spotted crake",
  "australian koel": "pacific koel",
  "black-breasted kite": "black-breasted buzzard",
  "black-winged stilt": "pied stilt",
  "blue-breasted quail": "king quail",
  "bush thick-knee": "bush stone-curlew",
  "clamorous reed warbler": "australian reed-warbler",
  "eastern osprey": "osprey",
  "far eastern curlew": "eastern curlew",
  "maned duck": "australian wood duck",
  "pacific heron": "white-necked heron",
  "pacific swift": "fork-tailed swift",
  "rufous night heron": "nankeen night heron",
  "scarlet myzomela": "scarlet honeyeater"
};

function nameKey(s) {
  const k = (s || "").toString().trim().toLowerCase()
    .replace(/[’‘]/g, "'").replace(/[–—]/g, "-").replace(/\s+/g, " ");
  return NAME_ALIASES[k] || k;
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
const keyToDay = (key) => Math.round(Date.parse(`${key}T00:00:00Z`) / 864e5);
const BOUNTY_FIRST_MONDAY = keyToDay("2026-12-14");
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

// Works through the list in a shuffled order, with a fresh shuffle each lap,
// so a bird doesn't come round again until every other one has had a turn.
function bountyLap(lap) {
  const order = rankBySeed(BOUNTY_BIRDS, `bounty-lap:${lap}`);
  if (lap > 0) {
    const prev = rankBySeed(BOUNTY_BIRDS, `bounty-lap:${lap - 1}`);
    if (order[0] === prev[prev.length - 1]) [order[0], order[1]] = [order[1], order[0]];
  }
  return order;
}
// monday: the week's Monday as an Adelaide day number.
function pickBounty(monday) {
  const week = Math.round((monday - BOUNTY_FIRST_MONDAY) / 7);
  if (week < 0) return null;
  const n = BOUNTY_BIRDS.length;
  const name = bountyLap(Math.floor(week / n))[week % n];
  return { key: nameKey(name), name };
}

// Each week's own reward: 10 to 30 points in steps of 5 (the first week was
// announced as 10). Keep in step with bountyBase() in index.html.
function bountyBase(monday) {
  const week = Math.round((monday - BOUNTY_FIRST_MONDAY) / 7);
  if (week < 0) return 0;
  if (week === 0) return 10;
  return 10 + 5 * (hashString(`bounty-points:${week}`) % 5);
}
// What a week is worth: its own reward plus everything that went unclaimed
// in the weeks straight before it. claimedWeeks: Set of week keys (YYYY-MM-DD).
function bountyWorth(monday, claimedWeeks) {
  let worth = 0;
  for (let m = BOUNTY_FIRST_MONDAY; m <= monday; m += 7) {
    worth = bountyBase(m) + worth;
    if (m < monday && claimedWeeks.has(dayKey(m))) worth = 0;
  }
  return worth;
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
  FLOCK_TZ, BOUNTY_BIRDS, nameKey, dayNumberOf, dayKey, mondayOf, dayStartMs, keyToDay, pickBounty, bountyBase, bountyWorth, flockTimeline
};
