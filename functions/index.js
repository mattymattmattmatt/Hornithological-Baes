/**
 * Hornithological Baes — push notifications.
 *
 *  - notifyNewBirb: when a new document lands in `birdPhotos`, push a "New birb!"
 *    alert to every device token saved in `fcmTokens` (except the uploader's).
 *  - notifyRating: when someone gives a photo a new rating, push the uploader
 *    the score they were given plus the new average.
 *  - weeklyBounty: every Monday 8am (Adelaide), tell everyone the week's
 *    bounty birb.
 *  - notifyBountyClaim: when someone is first to add a bounty photo, tell
 *    everyone else.
 *  - crownStolenByPost / crownStolenByBounty: when a new post or bounty claim
 *    takes a crown (Golden Binoculars, Albatross Crown, Bounty Belt) off
 *    someone, tell the person who lost it.
 *
 * Dead tokens are pruned automatically.
 *
 * Deploy with:  firebase deploy --only functions
 * (See SETUP-NOTIFICATIONS.md for the full walkthrough.)
 */
const { onDocumentCreated, onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { setGlobalOptions } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { getMessaging } = require("firebase-admin/messaging");
const flock = require("./flock");

// Sydney, next to the Firestore database (and where notifyNewBirb has always run).
setGlobalOptions({ region: "australia-southeast1" });

initializeApp();

// Only these mean "this token is gone for good". Anything else (e.g. a malformed
// payload → messaging/invalid-argument) would fail for *every* token, so pruning
// on it could wipe the whole list.
const DEAD_TOKEN_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token"
]);

const { nameKey } = flock;


// Flatten one or more fcmTokens query snapshots into a de-duped token → docRef map.
function collectTokens(snaps, skip = () => false) {
  const refByToken = new Map();
  for (const snap of snaps) {
    snap.forEach((d) => {
      const t = d.get("token") || d.id;
      if (t && !skip(d)) refByToken.set(t, d.ref);
    });
  }
  return refByToken;
}

async function sendToTokens(refByToken, message) {
  const tokens = Array.from(refByToken.keys());
  const BATCH = 500; // FCM multicast limit per call
  const invalidTokens = [];
  let sent = 0;

  for (let i = 0; i < tokens.length; i += BATCH) {
    const batch = tokens.slice(i, i + BATCH);
    const res = await getMessaging().sendEachForMulticast({ ...message, tokens: batch });
    sent += res.successCount;
    res.responses.forEach((r, idx) => {
      if (r.success) return;
      const code = r.error && r.error.code;
      if (DEAD_TOKEN_CODES.has(code)) invalidTokens.push(batch[idx]);
      else console.warn("Send error for a token:", code);
    });
  }

  // Prune dead tokens so the list doesn't grow stale.
  await Promise.all(
    invalidTokens.map((t) => refByToken.get(t).delete().catch(() => {}))
  );

  return { sent, total: tokens.length, pruned: invalidTokens.length };
}

exports.notifyNewBirb = onDocumentCreated("birdPhotos/{photoId}", async (event) => {
  const snap = event.data;
  if (!snap) return;
  const photo = snap.data() || {};
  const photoId = event.params.photoId;

  const tokensSnap = await getFirestore().collection("fcmTokens").get();
  if (tokensSnap.empty) {
    console.log("No fcmTokens registered yet — nothing to send.");
    return;
  }

  // Don't ping the uploader about their own birb.
  const ownerDeviceId = photo.ownerDeviceId || "";
  const ownerUid = photo.ownerUid || "";
  const ownerKey = nameKey(photo.uploadedBy);
  const refByToken = collectTokens([tokensSnap], (d) =>
    (ownerDeviceId && d.get("deviceId") === ownerDeviceId) ||
    (ownerUid && d.get("uid") === ownerUid) ||
    (ownerKey && d.get("uploaderKey") === ownerKey)
  );
  if (!refByToken.size) return;

  const who = (photo.uploadedBy || "").toString().trim();
  const what = (photo.birdName || "A new birb").toString().trim();
  let title = "New birb! 🦜";
  let body = who ? `${who} added ${what}.` : `${what} was just added.`;

  // The flock's first ever post of this species gets a bigger moment.
  const key = nameKey(photo.birdName);
  if (key && key !== "unknown birb") {
    const timeline = await flock.flockTimeline(getFirestore());
    const at = timeline.findIndex((p) => p.id === photoId);
    if (at >= 0 && !timeline.slice(0, at).some((p) => p.key === key)) {
      const number = new Set(timeline.slice(0, at + 1).map((p) => p.key)).size;
      title = "✨ New to the flock!";
      body = `${who || "Someone"} found the flock's first ${what}: species #${number}.`;
    }
  }

  // Data-only payload: the service worker (firebase-messaging-sw.js) renders it,
  // so we fully control look + de-dupe tag. `tag` matches the in-app lite alert.
  const { sent, total, pruned } = await sendToTokens(refByToken, {
    data: {
      title,
      body,
      tag: "birb-" + photoId,
      url: "./?photo=" + encodeURIComponent(photoId),
      photoId,
      image: (photo.thumbUrl || photo.imageUrl || "").toString()
    },
    webpush: {
      headers: { Urgency: "high", TTL: "86400" }
    }
  });

  console.log(`Birb ${photoId}: delivered ${sent}/${total}, pruned ${pruned} dead token(s).`);
});

// Notify the uploader when someone gives their photo a new rating.
exports.notifyRating = onDocumentUpdated("birdPhotos/{photoId}", async (event) => {
  if (!event.data) return;
  const before = event.data.before.data() || {};
  const after = event.data.after.data() || {};
  const photoId = event.params.photoId;

  const countBefore = Number(before.ratingCount) || 0;
  const countAfter = Number(after.ratingCount) || 0;

  // Only fire on brand-new ratings, not re-rates or other field updates (Chirps etc).
  if (countAfter <= countBefore) return;

  // The app writes each rating as its own atomic increment, so the change in
  // ratingTotal is exactly the score this person gave.
  const totalAfter = Number(after.ratingTotal) || 0;
  const delta = totalAfter - (Number(before.ratingTotal) || 0);
  const score = (countAfter - countBefore === 1 && Number.isInteger(delta) && delta >= 1 && delta <= 10)
    ? delta
    : null;

  // Find the uploader's devices: the device they posted from, plus any device
  // where they've set the same name (e.g. phone + laptop, or Safari vs the
  // installed iPhone app, which keep separate storage).
  const db = getFirestore();
  const lookups = [];
  if (after.ownerDeviceId) {
    lookups.push(db.collection("fcmTokens").where("deviceId", "==", after.ownerDeviceId).get());
  }
  if (after.ownerUid) {
    lookups.push(db.collection("fcmTokens").where("uid", "==", after.ownerUid).get());
  }
  const ownerKey = nameKey(after.uploadedBy);
  if (ownerKey) {
    lookups.push(db.collection("fcmTokens").where("uploaderKey", "==", ownerKey).get());
  }
  if (!lookups.length) return;
  const refByToken = collectTokens(await Promise.all(lookups));
  if (!refByToken.size) return; // uploader hasn't turned on alerts

  const birdName = (after.birdName || "birb").toString().trim();
  const average = (totalAfter / countAfter).toFixed(1);
  let body;
  if (score === null) {
    const n = countAfter - countBefore;
    body = `${n} new rating${n === 1 ? "" : "s"} · average now ${average}/10`;
  } else {
    body = `They gave it ${score}/10 ${"🦜".repeat(score)}`;
    body += countAfter === 1 ? " · first rating!" : ` · average now ${average}/10`;
  }

  const { sent, total, pruned } = await sendToTokens(refByToken, {
    data: {
      title: `Someone rated your ${birdName}!`,
      body,
      // One notification per rating; matches the in-app lite alert so they de-dupe.
      tag: `rating-${photoId}-${countAfter}`,
      url: "./?photo=" + encodeURIComponent(photoId),
      photoId,
      image: (after.thumbUrl || after.imageUrl || "").toString()
    },
    webpush: { headers: { Urgency: "high", TTL: "86400" } }
  });

  console.log(`Rating on ${photoId}: score=${score}, avg=${average}, delivered ${sent}/${total}, pruned ${pruned}.`);
});

// Every Monday at 8am Adelaide time: tell everyone this week's bounty birb.
// The app works out the same pick on its own (see pickBounty in flock.js).
exports.weeklyBounty = onSchedule({ schedule: "0 8 * * 1", timeZone: flock.FLOCK_TZ }, async () => {
  const db = getFirestore();
  const monday = flock.mondayOf(flock.dayNumberOf(Date.now()));
  const week = flock.dayKey(monday);
  const pick = flock.pickBounty(monday);
  if (!pick) return;
  const species = pick.name;
  // Unclaimed weeks roll their points into this one.
  const entries = await db.collection("bountyEntries").select("week").get();
  const claimed = new Set(entries.docs.map((d) => (d.get("week") || "").toString()));
  const worth = flock.bountyWorth(monday, claimed);
  const rolled = worth > flock.bountyBase(monday);

  const tokensSnap = await db.collection("fcmTokens").get();
  const refByToken = collectTokens([tokensSnap]);
  if (!refByToken.size) return;
  const { sent, total, pruned } = await sendToTokens(refByToken, {
    data: {
      title: rolled ? `🎯 Bounty jackpot: ${worth} points!` : "🎯 This week's bounty",
      body: `First to snap ${/^[aeiou]/i.test(species) ? "an" : "a"} ${species} by Sunday night wins ${worth} points${rolled ? " (last week's went unclaimed)" : ""}.`,
      tag: `bounty-${week}`,
      url: "./?open=bounty",
      open: "bounty"
    },
    webpush: { headers: { Urgency: "normal", TTL: "86400" } }
  });
  console.log(`Bounty for ${week}: ${species}, ${worth} pts. Delivered ${sent}/${total}, pruned ${pruned}.`);
});

// When someone is first to add a photo to this week's bounty, tell everyone else.
exports.notifyBountyClaim = onDocumentCreated("bountyEntries/{entryId}", async (event) => {
  const snap = event.data;
  if (!snap) return;
  const entry = snap.data() || {};
  const week = (entry.week || "").toString();
  if (!week) return;
  const db = getFirestore();

  // Only the first photo of the week claims it.
  const created = entry.createdAt && typeof entry.createdAt.toMillis === "function" ? entry.createdAt.toMillis() : Date.now();
  const sameWeek = await db.collection("bountyEntries").where("week", "==", week).get();
  const earlier = sameWeek.docs.some((d) => {
    if (d.id === event.params.entryId) return false;
    const t = d.get("createdAt");
    const ms = t && typeof t.toMillis === "function" ? t.toMillis() : Infinity;
    return ms < created || (ms === created && d.id < event.params.entryId);
  });
  if (earlier) return;

  const tokensSnap = await db.collection("fcmTokens").get();
  const ownerDeviceId = entry.ownerDeviceId || "";
  const ownerUid = entry.ownerUid || "";
  const ownerKey = nameKey(entry.uploadedBy);
  const refByToken = collectTokens([tokensSnap], (d) =>
    (ownerDeviceId && d.get("deviceId") === ownerDeviceId) ||
    (ownerUid && d.get("uid") === ownerUid) ||
    (ownerKey && d.get("uploaderKey") === ownerKey)
  );
  if (!refByToken.size) return;

  const who = (entry.uploadedBy || "Someone").toString().trim();
  const what = (entry.species || "bounty birb").toString().trim();
  const claimed = new Set();
  const allEntries = await db.collection("bountyEntries").select("week").get();
  allEntries.docs.forEach((d) => { const w = (d.get("week") || "").toString(); if (w !== week) claimed.add(w); });
  const worth = /^\d{4}-\d{2}-\d{2}$/.test(week) ? flock.bountyWorth(flock.keyToDay(week), claimed) : 0;
  const { sent, total, pruned } = await sendToTokens(refByToken, {
    data: {
      title: "🎯 Bounty claimed!",
      body: `${who} snapped this week's ${what} first${worth ? ` and wins ${worth} points` : ""}.`,
      tag: `bounty-claim-${week}`,
      url: "./?open=bounty",
      open: "bounty",
      image: (entry.thumbUrl || entry.imageUrl || "").toString()
    },
    webpush: { headers: { Urgency: "normal", TTL: "86400" } }
  });
  console.log(`Bounty ${week} claimed by ${who}. Delivered ${sent}/${total}, pruned ${pruned}.`);
});

// ---------- Crown steals ----------
const toMs = (ts) => (ts && typeof ts.toMillis === "function" ? ts.toMillis() : Date.now());

async function loadCrownData(db) {
  const [postsSnap, entriesSnap] = await Promise.all([
    db.collection("birdPhotos").select("uploadedBy", "birdName", "createdAt", "ownerDeviceId", "ownerUid").get(),
    db.collection("bountyEntries").select("week", "uploadedBy", "createdAt").get()
  ]);
  const posts = postsSnap.docs.map((d) => ({
    id: d.id, t: toMs(d.get("createdAt")),
    uploadedBy: (d.get("uploadedBy") || "").toString(), birdName: (d.get("birdName") || "").toString(),
    ownerDeviceId: d.get("ownerDeviceId") || "", ownerUid: d.get("ownerUid") || ""
  }));
  const entries = entriesSnap.docs.map((d) => ({
    id: d.id, t: toMs(d.get("createdAt")),
    week: (d.get("week") || "").toString(), uploadedBy: (d.get("uploadedBy") || "").toString()
  }));
  return { posts, entries };
}

// Tell each person who just lost a crown. `thief` is who caused it; only their
// steals count (a crown moving for any other reason isn't news).
async function notifyStolen(db, steals, posts, thief) {
  const lowered = (s) => (s || "").toString().trim().toLowerCase();
  steals = steals.filter((c) => lowered(c.to) === lowered(thief));
  if (!steals.length) return;
  const tokensSnap = await db.collection("fcmTokens").get();
  for (const loser of new Set(steals.map((c) => lowered(c.from)))) {
    const lost = steals.filter((c) => lowered(c.from) === loser);
    // The loser's phones: any with their name set, plus the ones they've posted from.
    const theirs = posts.filter((p) => lowered(p.uploadedBy) === loser);
    const devices = new Set(theirs.map((p) => p.ownerDeviceId).filter(Boolean));
    const uids = new Set(theirs.map((p) => p.ownerUid).filter(Boolean));
    const key = nameKey(lost[0].from);
    const refByToken = collectTokens([tokensSnap], (d) =>
      !(d.get("uploaderKey") === key || devices.has(d.get("deviceId")) || uids.has(d.get("uid"))));
    // Never ping the thief's own phone, even if it was once used by the loser.
    tokensSnap.forEach((d) => { if (d.get("uploaderKey") === nameKey(thief)) refByToken.delete(d.get("token") || d.id); });
    if (!refByToken.size) continue;
    const who = lost[0].to;
    const names = lost.map((c) => c.name);
    const what = names.length === 1 ? `the ${names[0]}` : `the ${names.slice(0, -1).join(", ")} and the ${names[names.length - 1]}`;
    const { sent, total, pruned } = await sendToTokens(refByToken, {
      data: {
        title: "👑 Crown stolen!",
        body: `${who} took ${what} off you. Get it back!`,
        tag: `crown-${lost.map((c) => c.id).join("-")}-${lowered(who).replace(/[^a-z0-9]+/g, "-")}`,
        url: "./?open=trophies",
        open: "trophies",
        icon: `badges/${lost[0].id}.png`
      },
      webpush: { headers: { Urgency: "high", TTL: "86400" } }
    });
    console.log(`${who} took ${names.join(", ")} off ${lost[0].from}. Delivered ${sent}/${total}, pruned ${pruned}.`);
  }
}

exports.crownStolenByPost = onDocumentCreated("birdPhotos/{photoId}", async (event) => {
  const photo = (event.data && event.data.data()) || {};
  const thief = (photo.uploadedBy || "").toString().trim();
  if (!thief) return;
  const db = getFirestore();
  const { posts, entries } = await loadCrownData(db);
  const now = Date.now();
  const before = flock.crownHolders(posts.filter((p) => p.id !== event.params.photoId), entries, now);
  const after = flock.crownHolders(posts, entries, now);
  await notifyStolen(db, flock.stolenCrowns(before, after), posts, thief);
});

exports.crownStolenByBounty = onDocumentCreated("bountyEntries/{entryId}", async (event) => {
  const entry = (event.data && event.data.data()) || {};
  const thief = (entry.uploadedBy || "").toString().trim();
  if (!thief) return;
  const db = getFirestore();
  const { posts, entries } = await loadCrownData(db);
  const now = Date.now();
  const before = flock.crownHolders(posts, entries.filter((e) => e.id !== event.params.entryId), now);
  const after = flock.crownHolders(posts, entries, now);
  await notifyStolen(db, flock.stolenCrowns(before, after), posts, thief);
});
