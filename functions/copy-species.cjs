// Runs before each `firebase deploy` (see firebase.json): copies the bird list
// into this folder so the Cloud Functions know each bird's rarity.
const fs = require("fs");
const path = require("path");
fs.copyFileSync(path.join(__dirname, "..", "species-au.json"), path.join(__dirname, "species-au.json"));
console.log("Copied species-au.json into functions/");
