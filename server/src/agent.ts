import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { config } from "./config.js";
import {
  indexScreenshots,
  readImageBase64,
  type IndexedPart,
} from "./screenshots.js";
import { partTypeMap } from "./indexStatus.js";

/** Optional context the user can attach to sharpen the search (all optional). */
export interface SearchContext {
  productImageBase64?: string;
  productImageMediaType?: string;
  billOfMaterials?: string;
  productDescription?: string;
  websiteUrl?: string;
}

/** One ranked candidate the model returns. */
const MatchSchema = z.object({
  partNumber: z.string().describe("The candidate part number."),
  name: z
    .string()
    .describe("A short descriptive name for the part, e.g. 'Water reservoir tank'."),
  confidence: z
    .number()
    .describe("Confidence from 0 (no match) to 100 (certain match)."),
});

const ResultSchema = z.object({
  matches: z
    .array(MatchSchema)
    .describe("Up to 5 best matches, most confident first."),
});

export type IdentificationResult = z.infer<typeof ResultSchema>;

const SYSTEM_PROMPT = `You are a mechanical-part identification assistant for SharkNinja.
You are given a plain-language description of a part a user is looking for, plus a
gallery of candidate parts. Each candidate is a 7-digit part number with up to three
standard CAD screenshots. Rank the candidates by how well they match the description
and return the top 5, each with a short descriptive name and a rough confidence level.
Judge on visible geometry, size cues, and function. Only use the part numbers provided;
never invent one. If nothing matches well, still return your best guesses with low
confidence.`;

// Used for the parallel CHUNK agents. Each agent sees only a few parts. The goal
// is to stop weak/generic matches from being inflated (false positives) WITHOUT
// dampening genuine strong matches — so it scores each part on its own merits
// with an explicit rubric rather than a blanket "be conservative".
const CHUNK_SYSTEM = `You are ONE agent in a distributed part-identification system for SharkNinja.
The candidate parts have been split across many parallel agents; you see only a SMALL SUBSET here.

Score EACH part you were given on its OWN merits — how well its screenshots match the description
on visible geometry, size cues, and function:
  • Clear, specific match  → HIGH confidence (80–100).
  • Partial / ambiguous     → MEDIUM confidence (40–70).
  • Generic shape or loose resemblance → LOW confidence (under 30).

Your confidence must reflect the ACTUAL visual match, not a guess about whether the answer is in
your subset. Two rules:
  1. Do NOT inflate a weak match just to return something. Because your subset is small, it is
     common that none of your parts is the target — low scores for all of them is a correct,
     expected outcome, not a failure.
  2. Do NOT suppress a genuine match. If a part clearly fits the description, score it HIGH (80+)
     even though you only hold a few parts.

Only use the part numbers provided; never invent one.`;

let client: Anthropic | null = null;

/** Drop the cached client so the next call rebuilds it (e.g. after the key
 * changes at runtime via the API-key endpoint). */
export function resetClient(): void {
  client = null;
}

function getClient(): Anthropic {
  if (!client) {
    // The SharkNinja gateway authenticates with "Authorization: Bearer <token>"
    // (the SDK's authToken option). The public Anthropic API uses x-api-key.
    client = new Anthropic(
      config.baseURL
        ? { baseURL: config.baseURL, authToken: config.anthropicApiKey }
        : { apiKey: config.anthropicApiKey },
    );
  }
  return client;
}

/**
 * Build the user-turn content: the description, any optional context, and then
 * every indexed part labeled with its screenshots.
 */
async function buildContent(
  description: string,
  context: SearchContext,
  parts: IndexedPart[],
  screenshotsDir: string,
  topN = 5,
  maxViews?: number,
): Promise<Anthropic.ContentBlockParam[]> {
  // STABLE PREFIX — the candidate parts and their screenshots. This is
  // identical across every search on a given index, so we mark the end of it
  // with cache_control: the model caches the (expensive) image set and later
  // searches on the same folder read it from cache instead of re-processing.
  const stable: Anthropic.ContentBlockParam[] = [
    {
      type: "text",
      text: `Here are the ${parts.length} candidate parts and their screenshots:`,
    },
  ];
  for (const part of parts) {
    stable.push({ type: "text", text: `Part ${part.partNumber}:` });
    const views = maxViews && maxViews > 0 ? part.images.slice(0, maxViews) : part.images;
    for (const image of views) {
      const data = await readImageBase64(screenshotsDir, image.fileName);
      stable.push({
        type: "image",
        source: {
          type: "base64",
          media_type: image.mediaType as
            | "image/png"
            | "image/jpeg"
            | "image/webp"
            | "image/gif",
          data,
        },
      });
    }
  }
  // Cache breakpoint on the last stable block (caches system prompt + images).
  const lastStable = stable[stable.length - 1] as {
    cache_control?: { type: "ephemeral" };
  };
  lastStable.cache_control = { type: "ephemeral" };

  // VOLATILE SUFFIX — the query and any per-search context. Comes after the
  // cache breakpoint, so it can change freely without invalidating the cache.
  const volatile: Anthropic.ContentBlockParam[] = [
    {
      type: "text",
      text: `Find the part that best matches this description: "${description}"`,
    },
  ];
  if (context.productDescription) {
    volatile.push({
      type: "text",
      text: `Additional product description: ${context.productDescription}`,
    });
  }
  if (context.billOfMaterials) {
    volatile.push({
      type: "text",
      text: `Bill of materials context:\n${context.billOfMaterials}`,
    });
  }
  if (context.websiteUrl) {
    volatile.push({
      type: "text",
      text: `Related SharkNinja product page: ${context.websiteUrl}`,
    });
  }
  if (context.productImageBase64 && context.productImageMediaType) {
    volatile.push({ type: "text", text: "Reference photo of the product:" });
    volatile.push({
      type: "image",
      source: {
        type: "base64",
        media_type: context.productImageMediaType as
          | "image/png"
          | "image/jpeg"
          | "image/webp"
          | "image/gif",
        data: context.productImageBase64,
      },
    });
  }
  volatile.push({
    type: "text",
    text: `Rank these ${parts.length} candidate part${parts.length === 1 ? "" : "s"} and return up to ${topN}, each with a short name and a confidence score (0–100).`,
  });

  return [...stable, ...volatile];
}

export interface SearchResponse {
  matches: Array<{
    partNumber: string;
    name: string;
    type: "prt" | "asm" | "unknown";
    confidence: number;
    images: { fileName: string; url: string }[];
  }>;
  indexedPartCount: number;
}

export type PartType = "prt" | "asm";

/** Thinking/effort depth for the scoring calls. Lower = faster, less reasoning. */
export type SearchEffort = "low" | "medium" | "high";

export interface SearchOptions {
  /** Restrict candidates to these types. Empty or both → search everything. */
  types?: PartType[];
  /** "chunked" (default): split candidates into small groups scored in PARALLEL
   *  (one Claude call each, no concurrency cap). "single": score everything in
   *  one call (kept for benchmarking the old behavior). */
  mode?: "chunked" | "single";
  /** Parts per parallel chunk. Default 3. */
  chunkSize?: number;
  /** Max screenshots per part sent to the model (the "resolution" slider, 1–3).
   *  Undefined = all available. Fewer images → faster calls. */
  views?: number;
  /** Override the model per search (temporary A/B slider). Undefined = config default. */
  model?: string;
  /** Reasoning effort for the scoring calls (low/medium/high). Lower = faster.
   *  Undefined = the model's default (high). */
  effort?: SearchEffort;
  /** Abort the in-flight Claude calls (e.g. the user cancelled the search). */
  signal?: AbortSignal;
}

/** How many merged matches to return to the UI. */
const RESULT_LIMIT = 15;

/** Thrown when the gateway rejects the concurrent burst with HTTP 429. */
export class SearchRateLimitError extends Error {
  constructor(limited: number, total: number) {
    super(
      `Rate limit hit: ${limited} of ${total} parallel requests were rejected (HTTP 429). ` +
        `The gateway could not handle ${total} concurrent agents at once.`,
    );
    this.name = "SearchRateLimitError";
  }
}

function isRateLimit(err: unknown): boolean {
  return (
    (err as { status?: number })?.status === 429 || (err as { name?: string })?.name === "RateLimitError"
  );
}

/** Keep only candidates whose type is requested. [] or both types → keep all. */
function filterByType(
  parts: IndexedPart[],
  typesMap: Map<string, "prt" | "asm">,
  requested?: PartType[],
): IndexedPart[] {
  if (!requested || requested.length === 0 || requested.length >= 2) return parts;
  const want = new Set(requested);
  return parts.filter((p) => want.has(typesMap.get(p.partNumber) as PartType));
}

/** Score ONE chunk of parts (all their screenshots) against the description.
 *  Returns the model's matches for just these parts. `maxRetries: 0` so a 429
 *  fails fast and surfaces as a rate-limit error instead of silently retrying. */
async function scoreChunk(
  description: string,
  context: SearchContext,
  parts: IndexedPart[],
  screenshotsDir: string,
  signal?: AbortSignal,
  views?: number,
  model?: string,
  effort?: SearchEffort,
): Promise<IdentificationResult["matches"]> {
  const content = await buildContent(description, context, parts, screenshotsDir, parts.length, views);
  const message = await getClient().messages.parse(
    {
      model: model ?? config.claudeModel,
      max_tokens: 4000,
      system: CHUNK_SYSTEM,
      messages: [{ role: "user", content }],
      output_config: {
        format: zodOutputFormat(ResultSchema),
        ...(effort ? { effort } : {}),
      },
    },
    { signal, maxRetries: 0 },
  );
  return message.parsed_output?.matches ?? [];
}

/**
 * Identify the parts matching a description.
 *
 * Chunked fan-out (default): split the candidates into groups of `chunkSize` and
 * score every group IN PARALLEL — one Claude call per group, each seeing only its
 * few parts (all their views). There is NO concurrency cap: all chunks fire at
 * once, so a large assembly finishes in roughly the time of one small call. If
 * the gateway rejects the burst with 429s, a SearchRateLimitError is thrown
 * (surfaced to the user) rather than retried. Results are merged and returned
 * sorted by confidence — no second re-rank pass. `single` mode scores everything
 * in one call (kept for benchmarking the old behavior).
 */
export async function identifyPart(
  description: string,
  context: SearchContext,
  screenshotsDir: string,
  opts: SearchOptions = {},
): Promise<SearchResponse> {
  const mode = opts.mode ?? "chunked";
  const chunkSize = Math.max(1, opts.chunkSize ?? 3);

  const allParts = await indexScreenshots(screenshotsDir);
  if (allParts.length === 0) {
    throw new Error("No screenshots found for the indexed folder yet. Index a folder first.");
  }
  const typesMap = partTypeMap(path.dirname(screenshotsDir));
  const candidates = filterByType(allParts, typesMap, opts.types);
  if (candidates.length === 0) {
    return { matches: [], indexedPartCount: allParts.length };
  }

  // Build the chunks — one Claude call per chunk.
  const chunks: IndexedPart[][] = [];
  if (mode === "single") {
    chunks.push(candidates);
  } else {
    for (let i = 0; i < candidates.length; i += chunkSize) chunks.push(candidates.slice(i, i + chunkSize));
  }

  // Fire EVERY chunk at once — no cap.
  const settled = await Promise.allSettled(
    chunks.map((c) =>
      scoreChunk(description, context, c, screenshotsDir, opts.signal, opts.views, opts.model, opts.effort),
    ),
  );

  if (opts.signal?.aborted) throw new Error("Search cancelled.");

  // Any 429 → hard error (this is the concurrency-viability signal).
  const rateLimited = settled.filter((s) => s.status === "rejected" && isRateLimit(s.reason)).length;
  if (rateLimited > 0) throw new SearchRateLimitError(rateLimited, chunks.length);

  const fulfilled = settled.filter(
    (s): s is PromiseFulfilledResult<IdentificationResult["matches"]> => s.status === "fulfilled",
  );
  if (fulfilled.length === 0) {
    const firstRejected = settled.find((s) => s.status === "rejected") as PromiseRejectedResult | undefined;
    const reason = firstRejected?.reason;
    throw reason instanceof Error ? reason : new Error(String(reason ?? "Search failed."));
  }

  // Merge every chunk's scores, de-dupe by part number, attach type + images,
  // and sort by confidence. No re-rank — chunk scores are returned directly.
  const byNumber = new Map(allParts.map((p) => [p.partNumber, p]));
  const seen = new Set<string>();
  const matches = fulfilled
    .flatMap((s) => s.value)
    .filter((m) => byNumber.has(m.partNumber) && !seen.has(m.partNumber) && seen.add(m.partNumber))
    .map((m) => ({
      partNumber: m.partNumber,
      name: m.name,
      type: typesMap.get(m.partNumber) ?? ("unknown" as const),
      confidence: Math.max(0, Math.min(100, Math.round(m.confidence))),
      images: (byNumber.get(m.partNumber)?.images ?? []).map((img) => ({
        fileName: img.fileName,
        url: img.url,
      })),
    }))
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, RESULT_LIMIT);

  return { matches, indexedPartCount: allParts.length };
}

// ─── Profiling ──────────────────────────────────────────────────────────────
// Instruments the chunked search to see where time goes: folder read, per-chunk
// image encode (disk read + base64), per-chunk API latency, and the parallel
// wall time. Used by scripts/profile.ts; not part of the app path.

interface Stat {
  min: number;
  avg: number;
  max: number;
  sum: number;
}
export interface SearchProfile {
  parts: number;
  chunks: number;
  indexReadMs: number; // indexScreenshots (scan folder + group by part)
  encodeMs: Stat; // buildContent per chunk: read images + base64
  apiMs: Stat; // messages.parse per chunk (network + model)
  parallelWallMs: number; // wall time for the whole parallel fan-out
  totalMs: number;
  ok: number; // chunks that succeeded
  failed: number; // chunks that failed
  rateLimited: number; // subset of failed that were HTTP 429
}

function statOf(xs: number[]): Stat {
  if (xs.length === 0) return { min: 0, avg: 0, max: 0, sum: 0 };
  const sum = xs.reduce((a, b) => a + b, 0);
  return { min: Math.min(...xs), avg: Math.round(sum / xs.length), max: Math.max(...xs), sum };
}

export async function profileSearch(
  description: string,
  screenshotsDir: string,
  chunkSize = 5,
): Promise<SearchProfile> {
  const t0 = Date.now();
  const allParts = await indexScreenshots(screenshotsDir);
  const indexReadMs = Date.now() - t0;

  const chunks: IndexedPart[][] = [];
  for (let i = 0; i < allParts.length; i += chunkSize) chunks.push(allParts.slice(i, i + chunkSize));

  const pStart = Date.now();
  const settled = await Promise.allSettled(
    chunks.map(async (c) => {
      const e0 = Date.now();
      const content = await buildContent(description, {}, c, screenshotsDir, c.length);
      const encodeMs = Date.now() - e0;
      const a0 = Date.now();
      await getClient().messages.parse(
        {
          model: config.claudeModel,
          max_tokens: 4000,
          system: CHUNK_SYSTEM,
          messages: [{ role: "user", content }],
          output_config: { format: zodOutputFormat(ResultSchema) },
        },
        { maxRetries: 0 },
      );
      return { encodeMs, apiMs: Date.now() - a0 };
    }),
  );
  const parallelWallMs = Date.now() - pStart;
  const totalMs = Date.now() - t0;

  const good = settled.filter(
    (s): s is PromiseFulfilledResult<{ encodeMs: number; apiMs: number }> => s.status === "fulfilled",
  );
  const rejected = settled.filter((s): s is PromiseRejectedResult => s.status === "rejected");
  return {
    parts: allParts.length,
    chunks: chunks.length,
    indexReadMs,
    encodeMs: statOf(good.map((s) => s.value.encodeMs)),
    apiMs: statOf(good.map((s) => s.value.apiMs)),
    parallelWallMs,
    totalMs,
    ok: good.length,
    failed: rejected.length,
    rateLimited: rejected.filter((s) => isRateLimit(s.reason)).length,
  };
}

/**
 * Benchmark helper — runs one identification and returns a timing breakdown:
 * app-side work (reading the folder + base64-encoding screenshots) vs. the
 * Claude API call. Used by scripts/benchmark.ts; not part of the app path.
 */
export interface BenchTimings {
  model: string;
  indexMs: number;
  buildMs: number;
  apiMs: number;
  totalMs: number;
  matches: number;
  cacheWrite: number; // tokens written to cache this call
  cacheRead: number; // tokens served from cache this call
  inputTokens: number; // uncached input tokens
}

export async function benchmarkIdentify(
  description: string,
  context: SearchContext,
  screenshotsDir: string,
  opts: { model?: string; disableThinking?: boolean } = {},
): Promise<BenchTimings> {
  const t0 = Date.now();
  const parts = await indexScreenshots(screenshotsDir);
  if (parts.length === 0) throw new Error("No screenshots in the index folder.");
  const t1 = Date.now();
  const content = await buildContent(description, context, parts, screenshotsDir);
  const t2 = Date.now();
  const model = opts.model ?? config.claudeModel;
  const message = await getClient().messages.parse({
    model,
    max_tokens: 8000,
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content }],
    output_config: { format: zodOutputFormat(ResultSchema) },
    ...(opts.disableThinking ? { thinking: { type: "disabled" as const } } : {}),
  });
  const t3 = Date.now();
  const u = message.usage;
  return {
    model,
    indexMs: t1 - t0,
    buildMs: t2 - t1,
    apiMs: t3 - t2,
    totalMs: t3 - t0,
    matches: message.parsed_output?.matches?.length ?? 0,
    cacheWrite: u?.cache_creation_input_tokens ?? 0,
    cacheRead: u?.cache_read_input_tokens ?? 0,
    inputTokens: u?.input_tokens ?? 0,
  };
}
