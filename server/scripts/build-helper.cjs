// Compile server/indexing/helper/PartFinderHelper.cs -> server/indexing/PartFinderHelper.dll using the
// C# compiler that ships with Windows (.NET Framework 4.x). No SDK or extra install needed.
// Run:  node scripts/build-helper.cjs     (also called by desktop/scripts/stage.mjs)
"use strict";
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const serverDir = path.resolve(__dirname, "..");
const src = path.join(serverDir, "indexing", "helper", "PartFinderHelper.cs");
const out = path.join(serverDir, "indexing", "PartFinderHelper.dll");

const win = process.env.WINDIR || "C:\Windows";
const csc = [
  path.join(win, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
  path.join(win, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
].find((p) => fs.existsSync(p));
if (!csc) {
  console.error("build-helper: csc.exe (.NET Framework 4.x) not found; cannot build the helper.");
  process.exit(1);
}
const r = spawnSync(
  csc,
  ["/nologo", "/target:library", "/optimize+", "/platform:anycpu", "/reference:System.Drawing.dll", `/out:${out}`, src],
  { encoding: "utf8" },
);
process.stdout.write(r.stdout || "");
process.stderr.write(r.stderr || "");
if (r.status !== 0) {
  console.error("build-helper: compile failed.");
  process.exit(r.status || 1);
}
console.log(`build-helper: wrote ${path.relative(serverDir, out)} (${fs.statSync(out).size} bytes) using ${csc}`);
