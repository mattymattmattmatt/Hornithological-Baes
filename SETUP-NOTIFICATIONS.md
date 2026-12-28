# 🦜 Turning Hornithological Baes into a shareable app (with push notifications)

Your site is now a **Progressive Web App (PWA)**. That means friends can
"install" it to their home screen and it opens like a real app — full screen,
its own icon, no browser bars — just by visiting the URL. No App Store needed.

There are **two kinds of alerts**:

- **New birb** — everyone (except the uploader) gets pinged when a sighting is added.
- **Someone rated your birb** — the uploader gets pinged with the score they
  were given, e.g. *"Someone rated your Galah! They gave it 8/10 · average now
  7.5/10"*. Tapping it opens the app straight to that post.
- **Crown stolen** — when someone's new post or bounty win takes the Golden
  Binoculars, the Albatross Crown or the Bounty Belt off you, you get
  *"Sam took the Golden Binoculars off you. Get it back!"*. Tapping it opens
  the trophy cabinet. (Deploying copies `species-au.json` into `functions/`
  first, so the server knows each bird's rarity.)

…delivered through **two layers**:

| Layer | Works when… | Setup needed |
|-------|-------------|--------------|
| **1. Lite alerts** | A friend has the app **open or recently backgrounded** | ✅ None — already live |
| **2. Full push** | Even when the app is **fully closed** | A few console steps below |

**Layer 1 already works right now.** Layer 2 is optional but recommended for
real "ping my phone" reliability. Here's how to finish it.

---

## Part A — Share the app with friends (works today, no setup)

1. Deploy the site as usual (it's on GitHub Pages).
2. Send friends the URL.
3. On their phone:
   - **Android (Chrome):** tap the **⋮** menu → **Add to Home screen** / **Install app**.
   - **iPhone (Safari):** tap the **Share** button → **Add to Home Screen**.
     > ⚠️ On iPhone, notifications **only work after** they add it to the Home
     > Screen and open it from that icon (Apple's rule). Just bookmarking the
     > page is not enough.
4. They open the app and tap **🔔 Get birb alerts** in the header to allow notifications.
   If the app doesn't know their name yet, it asks for the name they post
   under. That's how rating alerts find them, even on a different device from
   the one they uploaded with. (If they skipped it, the button says
   **"Alerts on · add your name for rating alerts"**. Tap it to set the name.)
   > 💡 The name must match the "Uploaded by" name on their posts (case doesn't matter).

That's it for sharing. The rest of this doc enables notifications when the
app is **completely closed**.

---

## Part B — Enable full push notifications (app-closed)

You'll do this **once**. It needs three things: a key, a billing plan, and one
deploy command.

### Step 1 — Generate your Web Push key (VAPID key)

1. Go to the [Firebase console](https://console.firebase.google.com/) → your
   **hornithological-baes** project.
2. Click the ⚙️ gear → **Project settings** → **Cloud Messaging** tab.
3. Scroll to **Web configuration → Web Push certificates**.
4. Click **Generate key pair**.
5. Copy the **key** it shows (a long string starting with `B…`).

Now paste it into **`index.html`**. Find this line near the bottom:

```js
const VAPID_KEY = "PASTE_YOUR_VAPID_PUBLIC_KEY_HERE";
```

Replace the placeholder with your key:

```js
const VAPID_KEY = "BxxxxxxYOUR_ACTUAL_KEYxxxxxx";
```

Commit + push so GitHub Pages serves the update.

### Step 2 — Upgrade to the Blaze plan (free for your usage)

Cloud Functions require Firebase's **Blaze (pay-as-you-go)** plan. It needs a
card on file, but for a handful of friends you'll stay inside the **free
monthly allowance** — realistically **$0/month**.

1. Firebase console → **⚙️ → Usage and billing → Details & settings**, or just
   the **Upgrade** button at the bottom-left of the console.
2. Choose **Blaze** and follow the prompts.
3. (Optional but smart) Set a **budget alert** at e.g. $1 so you're emailed if
   anything ever changes.

### Step 3 — Deploy the notification function

You need the **Firebase CLI** on your computer (one-time install).

```bash
# Install the CLI (only once, ever)
npm install -g firebase-tools

# Log in to your Google/Firebase account
firebase login

# From the project folder (the one with firebase.json):
cd path/to/Hornithological-Baes
firebase deploy --only functions
```

When it finishes you'll see **`notifyNewBirb`**, **`notifyRating`**,
**`weeklyBounty`** and **`notifyBountyClaim`** listed as deployed.
`notifyNewBirb` watches for new birbs and pushes to everyone who opted in
(with a bigger "✨ New to the flock!" ping when it's a species nobody has
posted before); `notifyRating` pings the uploader whenever someone gives their
birb a new rating; `weeklyBounty` runs every Monday at 8am Adelaide time and
tells everyone the week's bounty birb; `notifyBountyClaim` tells everyone when
someone claims it. (The first deploy of `weeklyBounty` may ask to enable Cloud
Scheduler. Say yes; it's free at this size.)

> 🔁 **Re-run `firebase deploy --only functions` whenever `functions/index.js`
> changes.** Pushing to GitHub only updates the website; it doesn't update the
> functions running in Firebase.

### Step 4 — Allow friends' devices to register (Firestore rule)

The app saves each friend's notification token to a new `fcmTokens` collection.
Add a rule so the browser is allowed to write there.

Firebase console → **Firestore Database → Rules**. Inside your existing
`match /databases/{database}/documents { … }` block, add:

```
match /fcmTokens/{token} {
  // Devices can register/update their own push token, but nobody can read the
  // list back (it holds names + device ids). The Cloud Functions read and
  // clean it up with admin rights regardless.
  allow create, update: if true;
  allow read, delete: if false;
}
```

> If you already have `allow read, write: if true;` here, it still works, but
> the version above stops anyone from downloading everyone's names and device
> ids. Click **Publish**.

---

## Part C — Test it

1. On your phone, open the installed app and tap **🔔 Get birb alerts** → Allow.
   You should immediately get a "Birb alerts are on! 🦜" confirmation.
2. **Fully close** the app (swipe it away).
3. On another device (or ask a friend), upload a new birb.
4. Your phone should buzz with **"New birb! 🦜"** within a few seconds.

**Rating alerts:** with the app closed on your phone, have someone else rate
one of *your* birbs. You should get **"Someone rated your …!"** with their
score. If the app is open, you'll see a toast at the bottom of the screen
instead. Tap it to jump to the post.

If foreground/open-app alerts work but closed-app ones don't, re-check Steps
1–3 (usually the VAPID key wasn't pushed, or the functions didn't deploy).
If new-birb alerts work but rating alerts don't, make sure `notifyRating` is
deployed and that your name in the app matches the name on your posts.

---

## Optional: gallery thumbnails for older posts

New posts upload a small thumbnail alongside the full photo, so the gallery
loads much faster. To make thumbnails for posts from before this update, each
poster's phone does a few of its own in the background, but it needs to read
the full photos back, which Cloud Storage blocks by default. Allow it once
with the Google Cloud CLI:

```bash
gcloud storage buckets update gs://hornithological-baes.firebasestorage.app --cors-file=storage-cors.json
```

(`storage-cors.json` is in the repo. If your site isn't at
`https://mattymattmattmatt.github.io`, change the address in that file
first.) Skip this and older posts simply keep using the full photo.

---

## The flock: Birbdex, bounty, Birdle and Wrapped

These live in the **The flock** card under "Add a sighting". Nothing to set up.

- **📖 Birbdex**: every Australian species, with the flock's best photo of
  each one you've snapped. Switch to **Mine** for your own collection. Birds
  nobody has snapped yet show as a mystery silhouette (their rarity is a
  surprise until someone posts one); tap one to hear its call.
- **🎯 Weekly bounty**: each Monday a very common Adelaide bird becomes the
  bounty. Add your photo of it in the bounty pop-up (it stays there, not on
  the post wall); the first one of the week wins that week's points (10 to 30, and unclaimed weeks roll over into the next, up to 100).
- **🎧 Daily Birdle**: one bird call a day, the same for everyone. Pick the
  bird from four of the flock's photos; fewer guesses is better. Scores show
  up for the whole flock and there's a share button for the group chat.
- **🎁 Birb Wrapped**: shows up in December and January. A story of your year
  (rarest find, best shot, first finds, top spot, ranking) and a card to share.
- **✨ New to the flock**: the first post of a species gets a tag for a week,
  confetti for the poster, and a special push for everyone else.

> **Needed once for the bounty and shared Birdle scores.** If your Firestore
> rules only list certain collections (rather than allowing everything), neither
> will save, and the app says so in the pop-up. To fix it: Firebase console →
> **Firestore Database** → **Rules**, add these two lines next to the
> `match /birdPhotos/…` block that's already there, then tap **Publish**:
>
> ```
> match /bountyEntries/{id} { allow read, create, delete: if true; }
> match /birdle/{puzzle}/results/{player} { allow read, create: if true; }
> ```

---

## Part D — Lock down the database (later, if the app grows)

**Not needed for a few friends, and switched off for now.** At the moment,
anyone who digs the Firebase settings out of the website's code could edit or
delete posts. If the app ever spreads beyond friends, the repo has proper
rules ready (`firestore.rules` and `storage.rules`). With them on:

- only the person who posted a sighting can delete it (or the chirps on it);
- each person counts once per photo when rating (they can still change it);
- rating and chirp counts can't be bumped by hand;
- push tokens can be saved but never read back.

The app would sign everyone in **anonymously and invisibly** to make this
work. Nobody sees a login screen; each phone just gets a private ID. Do these
in order:

1. **Turn on anonymous sign-in.** Firebase console → **Authentication** →
   **Get started** (if asked) → **Sign-in method** → **Anonymous** → Enable →
   Save.
2. **Switch it on in the app.** In `index.html`, change
   `const SIGN_IN_ENABLED = false;` to `true`, then push to GitHub.
3. **Ask everyone to open the app once.** Each phone quietly links the posts it
   made before to its new ID, so people can still delete their own older
   posts.
4. **Set the linking deadline.** In `firestore.rules` and `storage.rules`,
   find every `timestamp.date(2027, 3, 1)` and change it to a couple of
   months from when you do this. Posts not linked by then can only
   be deleted from the Firebase console.
5. **Point the deploy at the rules.** Replace `firebase.json` with:

   ```json
   {
     "firestore": { "rules": "firestore.rules" },
     "storage": { "rules": "storage.rules" },
     "functions": { "source": "functions" }
   }
   ```

6. **Deploy the rules and functions:**

   ```bash
   firebase deploy --only firestore:rules,storage,functions
   ```

> 📝 Ratings given **before** the switch can't be changed afterwards (the app
> can't tell them apart from a new rating, so changing one would count you
> twice). New ratings can be changed as often as you like.

---

## How it all fits together

- **`manifest.webmanifest`** — makes the app installable (icon, name, colors).
- **`sw.js`** — the app-shell service worker: offline support + faster loads.
- **`firebase-messaging-sw.js`** — receives push messages when the app is
  closed and shows the notification.
- **`firestore.rules`** / **`storage.rules`** — locked-down rules, ready for
  later but not switched on (see Part D).
- **`functions/index.js`** — four Cloud Functions:
  - `notifyNewBirb`: on every new birb, sends a push to all saved tokens
    except the uploader's (and prunes dead ones).
  - `notifyRating`: when a birb's rating count goes up, finds the uploader's
    devices (by the device they posted from, or by their name) and pushes the
    score they were given plus the new average. Changing an existing rating
    doesn't send an alert.
  - `weeklyBounty`: Monday 8am, pings everyone with the week's bounty birb.
    `functions/flock.js` holds the list of birds and the pick, which must match
    the copy in `index.html`.
  - `notifyBountyClaim`: when the first bounty photo of the week comes in,
    pings everyone else.
- **`index.html`** — registers the service workers, shows the **🔔** button,
  saves each device's token (plus your name) to `fcmTokens`, and fires the
  instant *lite* alerts and the in-app rating toast.

## Costs, in plain terms

- PWA install + lite alerts: **free, forever**.
- Full push (FCM): **free** — Firebase Cloud Messaging has no usage charge.
- Cloud Functions: needs Blaze, but a few friends' worth of birbs is **well
  within the free tier** (~$0). Set a budget alert and forget about it.

## Note on the "want a real App Store app?" question

This PWA covers your goal (home-screen app + push). If you ever want a true
App Store / Play Store listing, the same site can be wrapped with **Capacitor**
or **PWABuilder** with no rewrite — but that adds an Apple Developer account
($99/yr) and store review. Not needed for sharing with friends.
