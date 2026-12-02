// Archive each built installer into desktop/releases/ so every version is kept
// as a frozen, self-contained snapshot. electron-builder names installers
// "PartFinder Setup <version>.exe", so the archive accumulates one file per
// version and never overwrites a previous one (unless you rebuild the same
// version number). Runs after `electron-builder --win` in the `dist` script.

const fs = require("node:fs");
const path = require("node:path");

const desktop = path.resolve(__dirname, "..");
const releaseDir = path.join(desktop, "release");
const archiveDir = path.join(desktop, "releases");
fs.mkdirSync(archiveDir, { recursive: true });

let archived = 0;
for (const f of fs.readdirSync(releaseDir)) {
  if (/^PartFinder Setup .+\.exe$/i.test(f)) {
    fs.copyFileSync(path.join(releaseDir, f), path.join(archiveDir, f));
    console.log(`  • archived ${f}  ->  releases/`);
    archived++;
  }
}
if (!archived) console.log("  • archive: no installer found in release/ to copy");
console.log(`\nArchived versions in desktop/releases/:`);
for (const f of fs.readdirSync(archiveDir).sort()) console.log("   ", f);
