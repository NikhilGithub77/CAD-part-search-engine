// Save a point-in-time copy of the dev SOURCE for the current version, so bumping
// the version never loses the previous version's code. Mirrors the installer
// archive (desktop/releases/) but for source, and does NOT package anything.
//
// Usage (from creo-part-search/):  npm run snapshot   (or: node scripts/snapshot.mjs)
// Writes to:  snapshots/v<version>/   (version read from desktop/package.json)
//
// Excludes generated/heavy/secret paths (node_modules, dist, build, release(s),
// staged, sample-screenshots, spikes, zip-ready, .git, and any .env). Refuses to overwrite an
// existing version snapshot — bump the version first.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, ".."); // creo-part-search/

const version = JSON.parse(fs.readFileSync(path.join(root, "desktop", "package.json"), "utf8")).version;
const destRoot = path.join(root, "snapshots", `v${version}`);

if (fs.existsSync(destRoot)) {
  console.error(
    `Snapshot v${version} already exists:\n  ${destRoot}\n` +
      `Bump the version before snapshotting again (or delete that folder to overwrite).`,
  );
  process.exit(1);
}

const EXCLUDE_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "release",
  "releases",
  "staged",
  "snapshots",
  ".git",
  "sample-screenshots",
  "spikes", // test parts and experiment output
  "zip-ready", // distribution staging (can hold large test folders)
]);
const EXCLUDE_FILES = new Set([".env", ".env.local"]);

function keep(src) {
  const rel = path.relative(root, src);
  if (!rel) return true; // the root itself
  for (const seg of rel.split(path.sep)) {
    if (EXCLUDE_DIRS.has(seg)) return false;
  }
  return !EXCLUDE_FILES.has(path.basename(src));
}

fs.mkdirSync(destRoot, { recursive: true });
// Copy each top-level item individually — cpSync refuses to copy the root INTO
// its own subtree (snapshots/), even with a filter, so we can't copy root wholesale.
for (const name of fs.readdirSync(root)) {
  if (EXCLUDE_DIRS.has(name) || EXCLUDE_FILES.has(name)) continue;
  fs.cpSync(path.join(root, name), path.join(destRoot, name), {
    recursive: true,
    filter: (src) => keep(src),
  });
}

// Stamp the snapshot with when it was taken.
fs.writeFileSync(
  path.join(destRoot, "SNAPSHOT.txt"),
  `PartFinder source snapshot\nversion: ${version}\ntaken:   ${new Date().toISOString()}\n`,
  "utf8",
);

console.log(`Saved source snapshot  ->  snapshots/v${version}`);
const snaps = fs
  .readdirSync(path.join(root, "snapshots"))
  .filter((f) => f.startsWith("v"))
  .sort();
console.log(`All snapshots: ${snaps.join(", ")}`);
