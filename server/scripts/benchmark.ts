// Speed benchmark: single-call vs chunked parallel fan-out search.
//
//   single   — every candidate scored in ONE multi-image call (old behavior; on
//              a ~200-part / 3-view index this is ~600 images and can hit the
//              API's 600 image+doc limit).
//   chunked  — candidates split into groups of 5 parts, all groups scored in
//              PARALLEL (one Claude call each, no concurrency cap). Concurrency =
//              ceil(parts / 5). A 200-part folder → ~40 concurrent; 300 → ~60.
//
// This is the viability test: chunked should be much faster, and if the gateway
// can't handle the concurrent burst it fails with a clear "Rate limit hit" error.
//
// Usage: tsx scripts/benchmark.ts "<index-screenshots-dir>"
import { identifyPart } from "../src/agent.js";
import { config } from "../src/config.js";

const dir = process.argv[2];
if (!dir) {
  console.error('Usage: tsx scripts/benchmark.ts "<index-screenshots-dir>"');
  process.exit(1);
}

const queries = ["clean water tank", "small plastic cap", "pump housing bracket"];

type Mode = "single" | "chunked";
async function run(q: string, mode: Mode): Promise<{ ms: number; matches: number; count: number; err?: string }> {
  const t0 = Date.now();
  try {
    const r = await identifyPart(q, {}, dir, { mode });
    return { ms: Date.now() - t0, matches: r.matches.length, count: r.indexedPartCount };
  } catch (e) {
    return { ms: Date.now() - t0, matches: 0, count: 0, err: e instanceof Error ? e.message : String(e) };
  }
}

const fmt = (r: { ms: number; err?: string }) =>
  r.err ? `ERR: ${r.err.slice(0, 30)}` : `${(r.ms / 1000).toFixed(1)}s`;

console.log(`\nModel: ${config.claudeModel}\nIndex: ${dir}\n`);
console.log("query                     single        chunked       speedup  matches(s/c)");
console.log("─".repeat(82));

let concurrency = 0;
for (const q of queries) {
  const s = await run(q, "single");
  const c = await run(q, "chunked");
  if (c.count) concurrency = Math.ceil(c.count / 5);
  const speedup = s.err || c.err || c.ms === 0 ? "—" : `${(s.ms / c.ms).toFixed(2)}x`;
  console.log(
    `${q.padEnd(24)} ${fmt(s).padEnd(13)} ${fmt(c).padEnd(13)} ${speedup.padEnd(7)}  ${s.matches}/${c.matches}`,
  );
}
console.log(
  `\nChunked concurrency for this folder: ~${concurrency} simultaneous calls (ceil(parts / 5)).\n` +
    "For a real 60-agent test, point this at a ~300-part index. If you see\n" +
    '"Rate limit hit" the gateway rejected the concurrent burst — that is the viability answer.\n',
);
