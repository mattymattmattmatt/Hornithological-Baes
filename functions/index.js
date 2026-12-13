/**
 * Hornithological Baes — push notifications.
 *
 *  - notifyNewBirb: when a new document lands in `birdPhotos`, push a "New birb!"
 *    alert to every device token saved in `fcmTokens` (except the uploader's).
 *  - notifyRating: when someone gives a photo a new rating, push the uploader
 *    the score they were given plus the new average.
 *  - weeklyBounty: every Monday 8am (Adelaide), pick the week's bounty birb,
 *    save it to meta/bounty-<monday> and tell everyone.
 *
 * Dead tokens are pruned automatically.
 *
 * Deploy with:  firebase deploy --only functions
 * (See SETUP-NOTIFICATIONS.md for the full walkthrough.)
 */
const { onDocumentCreated, onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getMessaging } = require("firebase-admin/messaging");
const flock = require("./flock");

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

// Every Monday at 8am Adelaide time: lock in this week's bounty birb and let
// everyone know. The app works out the same pick on its own (see pickBounty in
// index.html), so this mainly saves it for good and sends the ping.
exports.weeklyBounty = onSchedule({ schedule: "0 8 * * 1", timeZone: flock.FLOCK_TZ }, async () => {
  const db = getFirestore();
  const monday = flock.mondayOf(flock.dayNumberOf(Date.now()));
  const week = flock.dayKey(monday);
  const ref = db.collection("meta").doc(`bounty-${week}`);

  const existing = await ref.get();
  let species = existing.exists ? existing.get("species") : null;
  if (!species) {
    const pick = flock.pickBounty(monday, await flock.flockTimeline(db));
    if (!pick) {
      console.log(`Week of ${week}: no species eligible for a bounty yet.`);
      return;
    }
    species = pick.name;
    await ref.set({ species, week, pickedAt: FieldValue.serverTimestamp() });
  }

  const tokensSnap = await db.collection("fcmTokens").get();
  const refByToken = collectTokens([tokensSnap]);
  if (!refByToken.size) return;
  const { sent, total, pruned } = await sendToTokens(refByToken, {
    data: {
      title: "🎯 This week's bounty",
      body: `First to post ${/^[aeiou]/i.test(species) ? "an" : "a"} ${species} by Sunday night scores double points.`,
      tag: `bounty-${week}`,
      url: "./?open=bounty",
      open: "bounty"
    },
    webpush: { headers: { Urgency: "normal", TTL: "86400" } }
  });
  console.log(`Bounty for ${week}: ${species}. Delivered ${sent}/${total}, pruned ${pruned}.`);
});
