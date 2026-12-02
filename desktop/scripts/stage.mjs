// Assemble a self-contained backend bundle for packaging.
//
// Builds the server (TS -> dist) and the web UI (-> dist), then copies both,
// the PowerShell scripts, and the server's node_modules into desktop/staged/
// server/. electron-builder ships that folder as unpacked resources so the
// backend runs as real files on disk (PowerShell can't read from an asar, and
// the child Node process needs its dependencies resolvable).
//
// The gateway key (server/.env) is deliberately NOT copied — it lives per-user
// in %APPDATA% at runtime and must never be baked into the installer.

import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..");
const repo = path.resolve(desktop, "..");
const server = path.join(repo, "server");
const web = path.join(repo, "web");
const stagedRoot = path.join(desktop, "staged");
const staged = path.join(stagedRoot, "server");

function run(cmd, cwd) {
  console.log(`\n> ${cmd}\n  (in ${cwd})`);
  execSync(cmd, { cwd, stdio: "inherit" });
}

console.log("=== Building server + web ===");
run("npm run build", server);
// The indexer's Windows helper is compiled once here (not on users' PCs) with the C# compiler that ships with Windows.
run("node scripts/build-helper.cjs", server);
run("npm run build", web);

console.log("\n=== Staging backend bundle ===");
fs.rmSync(stagedRoot, { recursive: true, force: true });
fs.mkdirSync(staged, { recursive: true });

const copy = (from, to) =>
  fs.cpSync(from, path.join(staged, to), { recursive: true });

copy(path.join(server, "dist"), "dist");
copy(path.join(server, "indexing"), "indexing");
if (!fs.existsSync(path.join(staged, "indexing", "PartFinderHelper.dll"))) {
  throw new Error("stage: PartFinderHelper.dll is missing from the bundle (the helper build did not run).");
}
copy(path.join(server, "package.json"), "package.json");
copy(path.join(server, "package-lock.json"), "package-lock.json");
copy(path.join(web, "dist"), "public");

// Production-only dependencies, resolved from the vetted lockfile (exact
// versions, no fresh resolution) — leaves out TypeScript/tsx/etc. that the
// runtime never loads. --ignore-scripts: none of the runtime deps build native
// code, so no lifecycle scripts should run.
run("npm ci --omit=dev --ignore-scripts --no-audit --no-fund", staged);

// Safety: never let a stray secret into the bundle.
for (const leak of [".env", ".env.local"]) {
  const p = path.join(staged, leak);
  if (fs.existsSync(p)) fs.rmSync(p);
}

console.log("\nStaged into", staged);
for (const f of fs.readdirSync(staged)) console.log("  •", f);
console.log("\nDone. Now run: npm run dist");
