// Time-breakdown profiler for the chunked search. Builds synthetic indexes at
// the given part counts (default 10/60/300) from the sample screenshots, runs
// one profiled search each, and prints where the time goes.
//
// Usage: tsx scripts/profile.ts [sizes...]   e.g. tsx scripts/profile.ts 10 60 300
//
// Reliable across machines: indexRead, encode (per chunk), api (per chunk).
// The WALL/parallelism numbers depend on how many calls truly run at once, so
// on a rate-limited or proxied network they understate real parallelism.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { profileSearch } from "../src/agent.js";
import { config } from "../src/config.js";

const SRC = path.resolve(process.cwd(), "..", "sample-screenshots");
const sizes = process.argv.slice(2).map(Number).filter((n) => n > 0);
const SIZES = sizes.length ? sizes : [10, 60, 300];

const srcParts = fs
  .readdirSync(SRC)
  .filter((f) => /_01\.png$/i.test(f))
  .map((f) => f.replace(/_01\.png$/i, ""));

function buildIndex(n: number): string {
  const dir = path.join(os.tmpdir(), "partfinder-profile", `idx_${n}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < n; i++) {
    const s = srcParts[i % srcParts.length];
    const num = String(80000000 + i);
    for (const v of ["01", "02", "03"]) {
      fs.copyFileSync(path.join(SRC, `${s}_${v}.png`), path.join(dir, `${num}_${v}.png`));
    }
  }
  return dir;
}

const s = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const trip = (t: { min: number; avg: number; max: number }) => `${s(t.min)}/${s(t.avg)}/${s(t.max)}`;

console.log(`\nModel: ${config.claudeModel}   (chunk size 5)\n`);
console.log(
  "parts  chunks  indexRead  encode min/avg/max   api min/avg/max      wall     sumApi   parallel×  ok/fail",
);
console.log("─".repeat(108));

for (const n of SIZES) {
  const dir = buildIndex(n);
  try {
    const p = await profileSearch("clean water tank", dir);
    const parallel = p.parallelWallMs > 0 ? (p.apiMs.sum / p.parallelWallMs).toFixed(1) : "—";
    console.log(
      `${String(p.parts).padEnd(6)} ${String(p.chunks).padEnd(7)} ${s(p.indexReadMs).padEnd(10)} ` +
        `${trip(p.encodeMs).padEnd(19)} ${trip(p.apiMs).padEnd(20)} ${s(p.parallelWallMs).padEnd(8)} ` +
        `${s(p.apiMs.sum).padEnd(8)} ${(parallel + "×").padEnd(10)} ${p.ok}/${p.failed}${p.rateLimited ? ` (429×${p.rateLimited})` : ""}`,
    );
  } catch (e) {
    console.log(`${String(n).padEnd(6)} FAILED: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log(
  "\nparallel× = sumApi / wall (how many calls effectively overlapped; ~chunks means fully parallel).\n" +
    "wall & parallel× are network-dependent; indexRead/encode/api-per-chunk are the stable optimization targets.\n",
);
