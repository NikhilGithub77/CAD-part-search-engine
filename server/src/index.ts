import express from "express";
import cors from "cors";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { config, configEnvPath, hasApiKey } from "./config.js";
import { identifyPart, resetClient, type SearchContext } from "./agent.js";
import { indexScreenshots } from "./screenshots.js";
import { indexState } from "./state.js";
import { computeIndexStatus, partTypeMap } from "./indexStatus.js";
import { powershellExe, runSelfTest, type SelfTestResult } from "./selftest.js";

const here = path.dirname(fileURLToPath(import.meta.url));
// SCRIPTS_DIR / PUBLIC_DIR let the packaged desktop app point these at the
// unpacked resources folder; unset in dev → resolve next to the built server.
const scriptsDir = process.env.SCRIPTS_DIR ?? path.resolve(here, "..", "indexing");
const publicDir = process.env.PUBLIC_DIR ?? path.resolve(here, "..", "public");
const indexScript = path.join(scriptsDir, "Index-CreoParts.ps1");
const pickScript = path.join(scriptsDir, "pick-folder.ps1");
const sessionsScript = path.join(scriptsDir, "Creo-Sessions.ps1");
const openScript = path.join(scriptsDir, "Open-CreoPart.ps1");

const app = express();
app.use(cors());
app.use(express.json({ limit: "15mb" }));

// In a packaged build the frontend is served from here (same origin as the
// API, so the app's relative /api and /screenshots calls just work). In dev
// this folder doesn't exist and Vite serves the UI instead.
const hasFrontend = fs.existsSync(path.join(publicDir, "index.html"));
if (hasFrontend) {
  app.use(express.static(publicDir));
}

// Serve the current index folder's screenshots. The folder is chosen at
// runtime (00_INDEX_SCREENSHOTS inside the indexed assembly folder), so this
// resolves against indexState rather than a fixed static mount.
app.get("/screenshots/:file", (req, res) => {
  const dir = indexState.indexDir;
  if (!dir) {
    res.status(404).end();
    return;
  }
  const file = path.basename(req.params.file); // strip any path traversal
  res.sendFile(path.join(dir, file), (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    model: config.claudeModel,
    indexed: Boolean(indexState.indexDir),
    hasKey: hasApiKey(),
  });
});

// --- API key: let the user set/replace the gateway key from the UI, so they
// never have to edit a file. The key is written to the per-user .env (outside
// the app bundle) and applied to the running process immediately. ---
function writeKeyToEnv(key: string): void {
  let content = "";
  try {
    content = fs.readFileSync(configEnvPath, "utf8");
  } catch {
    /* file doesn't exist yet */
  }
  const line = `ANTHROPIC_API_KEY=${key}`;
  if (/^\s*ANTHROPIC_API_KEY\s*=.*$/m.test(content)) {
    content = content.replace(/^\s*ANTHROPIC_API_KEY\s*=.*$/m, line);
  } else if (content.trim()) {
    content = content.replace(/\s*$/, "") + `\n${line}\n`;
  } else {
    // Brand-new file: include the gateway defaults so routing still works.
    content =
      `${line}\n` +
      `ANTHROPIC_BASE_URL=https://ai.sn-labs.dev/api/gateway\n` +
      `CLAUDE_MODEL=${config.claudeModel}\n`;
  }
  fs.mkdirSync(path.dirname(configEnvPath), { recursive: true });
  fs.writeFileSync(configEnvPath, content, "utf8");
}

// Flatten an error (and its nested causes) into a diagnostic string. The SDK's
// APIConnectionError message is just "Connection error." — the real reason
// (ECONNREFUSED / ETIMEDOUT / a TLS cert code / ENOTFOUND) lives in .cause.
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return "Unknown server error.";
  const parts: string[] = [err.message];
  let cause: unknown = (err as { cause?: unknown }).cause;
  let depth = 0;
  while (cause && depth < 5) {
    const c = cause as { code?: string; message?: string; cause?: unknown };
    const bit = c.code || c.message;
    if (bit && !parts.includes(String(bit))) parts.push(String(bit));
    cause = c.cause;
    depth++;
  }
  const status = (err as { status?: number }).status;
  if (status) parts.push(`HTTP ${status}`);
  return parts.join(" | ");
}

// Best-effort auth check: a 1-token call. verdict "ok" | "bad-key" | "unknown"
// (unknown = couldn't reach the gateway, so we don't block on it); detail holds
// the underlying error for unknowns.
async function verifyKey(
  key: string,
): Promise<{ verdict: "ok" | "bad-key" | "unknown"; detail?: string }> {
  try {
    const probe = new Anthropic(
      config.baseURL ? { baseURL: config.baseURL, authToken: key } : { apiKey: key },
    );
    await probe.messages.create({
      model: config.claudeModel,
      max_tokens: 1,
      messages: [{ role: "user", content: "hi" }],
    });
    return { verdict: "ok" };
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 401 || status === 403) return { verdict: "bad-key" };
    return { verdict: "unknown", detail: describeError(err) };
  }
}

app.post("/api/config/key", async (req, res) => {
  const raw = (req.body as { key?: unknown })?.key;
  const key = typeof raw === "string" ? raw.trim() : "";
  // Token charset only — no whitespace/control chars, reasonable length.
  if (!key || key.length < 8 || key.length > 400 || !/^[A-Za-z0-9._-]+$/.test(key)) {
    res.status(400).json({ error: "That doesn't look like a valid key. Paste the whole key and try again." });
    return;
  }

  const prev = process.env.ANTHROPIC_API_KEY;
  const { verdict, detail } = await verifyKey(key);
  if (verdict === "bad-key") {
    // Leave the old key in place — don't persist a rejected one.
    if (prev === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prev;
    res.status(400).json({ error: "The gateway rejected that key. Double-check it and try again." });
    return;
  }

  try {
    writeKeyToEnv(key);
  } catch {
    res.status(500).json({ error: "Could not save the key to disk." });
    return;
  }
  process.env.ANTHROPIC_API_KEY = key;
  resetClient(); // rebuild the Anthropic client with the new key on next use
  res.json({ ok: true, verified: verdict === "ok", detail });
});

// --- Folder picker: opens a native Windows folder dialog on the server host ---
app.post("/api/pick-folder", (_req, res) => {
  // windowsHide: no console window flashes up and steals foreground — the
  // picker script reads the foreground window to pick the right monitor.
  const ps = spawn(
    powershellExe(),
    ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", pickScript],
    { windowsHide: true },
  );
  let out = "";
  let responded = false;
  ps.stdout.on("data", (d) => (out += d.toString()));
  ps.on("error", (e) => {
    if (responded) return;
    responded = true;
    res.status(500).json({ error: `Could not open the folder dialog: ${e.message}` });
  });
  ps.on("close", () => {
    if (responded) return;
    responded = true;
    const chosen = out.trim();
    if (!chosen) res.json({ cancelled: true });
    else res.json({ path: chosen });
  });
});

// --- Index status: is this folder fully / partially / not indexed? Compares
// the .prt/.asm models in the folder against screenshots in its index
// subfolder. A FULL index is activated immediately so search can use it with
// no Creo run; partial/none are handled by the client (with a warning). ---
app.get("/api/index/status", (req, res) => {
  const target = typeof req.query.target === "string" ? req.query.target : "";
  const indexDir = target ? path.join(target, config.indexSubfolder) : "";
  const status = computeIndexStatus(target, indexDir);
  // Activate the folder for ANY valid target with parts (not only fully-indexed
  // ones) so the browse list and search can show whatever screenshots already
  // exist — e.g. after the user stops indexing or declines a re-index.
  if (target && (status.models > 0 || status.screenshots > 0)) {
    indexState.indexDir = indexDir;
    indexState.targetDir = target;
  }
  res.json(status);
});

// --- All parts in the folder (browse mode). Lists EVERY .prt/.asm part in the
// assembly folder, attaching screenshots where they exist and leaving `images`
// empty where they don't — so a partially-indexed or not-yet-indexed folder
// still shows its full part list (the un-captured ones just have no picture). ---
app.get("/api/parts", async (_req, res) => {
  const target = indexState.targetDir;
  const dir = indexState.indexDir;
  if (!target) {
    res.json({ parts: [] });
    return;
  }
  try {
    const types = partTypeMap(target); // every .prt/.asm part number in the folder
    const imagesByPart = new Map<string, { fileName: string; url: string }[]>();
    if (dir) {
      try {
        for (const p of await indexScreenshots(dir)) {
          imagesByPart.set(
            p.partNumber,
            p.images.map((i) => ({ fileName: i.fileName, url: i.url })),
          );
        }
      } catch {
        /* index folder not created yet — no screenshots */
      }
    }
    const ids = new Set<string>([...types.keys(), ...imagesByPart.keys()]);
    const parts = [...ids]
      .sort((a, b) => a.localeCompare(b))
      .map((id) => ({
        partNumber: id,
        type: types.get(id) ?? "unknown",
        images: imagesByPart.get(id) ?? [],
      }));
    res.json({ parts });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Could not list parts." });
  }
});

// --- Favorites: persisted as favorites.json ([{id, name}]) inside the index
// folder, so they survive across sessions and travel with the assembly folder.
// `name` holds the search-identified part name (editable in the UI). Old flat
// favorites.txt files are migrated on read. ---
interface Favorite {
  id: string;
  name: string;
}
function favoritesFile(dir: string): string {
  return path.join(dir, "favorites.json");
}
function readFavorites(dir: string): Favorite[] {
  // Preferred: favorites.json.
  try {
    const parsed = JSON.parse(fs.readFileSync(favoritesFile(dir), "utf8")) as unknown;
    if (Array.isArray(parsed)) {
      return parsed
        .map((f) =>
          typeof f === "string"
            ? { id: f, name: "" }
            : { id: String((f as Favorite)?.id ?? ""), name: String((f as Favorite)?.name ?? "") },
        )
        .filter((f) => f.id);
    }
  } catch {
    /* fall through to legacy migration */
  }
  // Legacy: favorites.txt (one part number per line, no names).
  try {
    return fs
      .readFileSync(path.join(dir, "favorites.txt"), "utf8")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((id) => ({ id, name: "" }));
  } catch {
    return [];
  }
}
app.get("/api/favorites", (_req, res) => {
  const dir = indexState.indexDir;
  if (!dir) {
    res.json({ favorites: [] });
    return;
  }
  res.json({ favorites: readFavorites(dir) });
});
app.put("/api/favorites", (req, res) => {
  const dir = indexState.indexDir;
  if (!dir) {
    res.status(400).json({ error: "No indexed folder." });
    return;
  }
  const raw = (req.body as { favorites?: unknown }).favorites;
  const seen = new Set<string>();
  const favorites: Favorite[] = Array.isArray(raw)
    ? raw
        .map((f) => ({
          id: typeof (f as Favorite)?.id === "string" ? (f as Favorite).id.trim() : "",
          name: typeof (f as Favorite)?.name === "string" ? (f as Favorite).name.trim().slice(0, 200) : "",
        }))
        .filter((f) => f.id && /^[A-Za-z0-9._-]+$/.test(f.id) && !seen.has(f.id) && seen.add(f.id))
    : [];
  try {
    fs.writeFileSync(favoritesFile(dir), JSON.stringify(favorites), "utf8");
    res.json({ favorites });
  } catch {
    res.status(500).json({ error: "Could not save favorites." });
  }
});

// --- Product info: persisted per folder as product-info.json (description,
// URL, and the uploaded image / BOM inline), so it's restored on reopen. ---
function productInfoFile(dir: string): string {
  return path.join(dir, "product-info.json");
}
const EMPTY_PRODUCT_INFO = { description: "", url: "", image: null, bom: null };
app.get("/api/product-info", (_req, res) => {
  const dir = indexState.indexDir;
  if (!dir) {
    res.json(EMPTY_PRODUCT_INFO);
    return;
  }
  try {
    res.json(JSON.parse(fs.readFileSync(productInfoFile(dir), "utf8")));
  } catch {
    res.json(EMPTY_PRODUCT_INFO);
  }
});
app.put("/api/product-info", (req, res) => {
  const dir = indexState.indexDir;
  if (!dir) {
    res.status(400).json({ error: "No indexed folder." });
    return;
  }
  try {
    fs.writeFileSync(productInfoFile(dir), JSON.stringify(req.body ?? EMPTY_PRODUCT_INFO), "utf8");
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Could not save product info." });
  }
});

// --- Indexing process control: track the running Creo-indexing child so it can
// be stopped on demand. Stopping writes a stop-file the script polls (it aborts
// between chunks and closes the Creo it launched), then hard-kills the process
// tree as a backstop if the script is wedged. ---
let activeIndex: { proc: ChildProcess; stopFile: string; stopped: boolean } | null = null;

function killTree(pid: number | undefined): void {
  if (!pid) return;
  // /T kills the whole tree — the powershell child AND the Creo it launched via
  // Start-Process (a descendant). An unrelated interactive Creo is NOT a
  // descendant, so it's left alone. /F forces termination.
  try {
    spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  } catch {
    /* nothing to kill */
  }
}

// If the server exits for any reason, take the indexer and its Creo down with it (a hidden Creo would otherwise
// keep running with nobody able to see or close it). The Creo is also tied to the indexer by a Windows job object.
function killActiveIndexNow(): void {
  const pid = activeIndex?.proc.pid;
  if (!pid) return;
  try {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  } catch {
    /* nothing to kill */
  }
}
process.on("exit", killActiveIndexNow);
for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
  process.on(sig, () => {
    killActiveIndexNow();
    process.exit(0);
  });
}

function stopActiveIndex(): boolean {
  if (!activeIndex) return false;
  const entry = activeIndex;
  entry.stopped = true;
  try {
    fs.writeFileSync(entry.stopFile, "stop"); // graceful: script sees this and self-aborts
  } catch {
    /* index dir may be gone */
  }
  // Backstop: if it hasn't exited on its own in a few seconds, kill the tree.
  setTimeout(() => {
    if (entry.proc.exitCode === null && !entry.proc.killed) killTree(entry.proc.pid);
  }, 8000);
  return true;
}

// Stop the currently running index, if any.
app.post("/api/index/stop", (_req, res) => {
  res.json({ stopped: stopActiveIndex() });
});

// --- Preflight: PartFinder's Creo cannot start its trail while ANOTHER Creo session is open on this PC.
// This closes PartFinder's own leftover indexing sessions (recognised by their trail file) and reports any
// OTHER Creo sessions, so the app can ask the user before they are force-closed. ---
app.post("/api/index/preflight", (_req, res) => {
  if (activeIndex) {
    res.json({ killedOurs: 0, others: [], busy: true }); // never touch the Creo of a run that is in progress
    return;
  }
  const ps = spawn(
    powershellExe(),
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", sessionsScript, "-Action", "Preflight"],
    { windowsHide: true },
  );
  let out = "";
  let responded = false;
  const done = (status: number, body: unknown) => {
    if (responded) return;
    responded = true;
    clearTimeout(timer);
    res.status(status).json(body);
  };
  const timer = setTimeout(() => {
    try {
      ps.kill();
    } catch {
      /* already gone */
    }
    done(504, { error: "Timed out checking for open Creo sessions." });
  }, 30000);
  ps.stdout.on("data", (d) => (out += d.toString()));
  ps.on("error", (e) => done(500, { error: `Could not check for open Creo sessions: ${e.message}` }));
  ps.on("close", () => {
    try {
      const line = out.split(/\r?\n/).filter((l) => l.trim().startsWith("{")).pop() ?? "";
      const j = JSON.parse(line) as { killedOurs?: number; others?: unknown[]; error?: string | null };
      done(200, { killedOurs: j.killedOurs ?? 0, others: Array.isArray(j.others) ? j.others : [], error: j.error ?? null });
    } catch {
      done(500, { error: "Could not read the Creo session check result." });
    }
  });
});

// --- Indexing: run the Creo indexing script, streaming its output as SSE ---
app.get("/api/index/stream", (req, res) => {
  const target = typeof req.query.target === "string" ? req.query.target : "";
  // Troubleshooting: show Creo on the normal desktop instead of the hidden one.
  const visible = req.query.visible === "1";
  // The user agreed (in the app) to PartFinder force-closing every OTHER Creo session on this PC.
  const closeOthers = req.query.closeOthers === "1";
  // Optional override (seconds without a new screenshot before a run is declared stalled).
  const stallSec = Number(process.env.INDEX_STALL_SEC);

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const send = (event: string, data: unknown) =>
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const log = (line: string) => res.write(`data: ${JSON.stringify(line)}\n\n`);

  // Validate the target folder.
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(target);
  } catch {
    stat = null;
  }
  if (!target || !stat || !stat.isDirectory()) {
    send("failed", { message: "That folder could not be read. Please pick a valid assembly folder." });
    res.end();
    return;
  }

  // Make sure Creo is actually installed before we try to drive it.
  if (!fs.existsSync(config.creoBin)) {
    send("failed", {
      message: `Creo could not be found at ${config.creoBin}. Make sure Creo 9 is installed (or set CREO_BIN in server/.env if it lives elsewhere).`,
    });
    res.end();
    return;
  }

  const indexDir = path.join(target, config.indexSubfolder);
  indexState.indexDir = indexDir; // search reads from here once images land
  indexState.targetDir = target;

  // Stop-file the script polls to abort; clear any stale one from a prior run.
  fs.mkdirSync(indexDir, { recursive: true });
  const stopFile = path.join(indexDir, ".stop-index");
  try {
    fs.rmSync(stopFile, { force: true });
  } catch {
    /* none to clear */
  }

  log(`Indexing folder: ${target}`);
  log(`Screenshots ->   ${indexDir}`);

  // windowsHide: no console window is allocated for PowerShell. Without this,
  // when the backend has no interactive console of its own (packaged Electron
  // GUI process, or a backgrounded server), Windows fails to create the child's
  // console and powershell.exe exits 0xC0000142 (STATUS_DLL_INIT_FAILED) before
  // the script runs. The folder-picker spawn already sets this for the same
  // reason. Creo is launched separately (Start-Process) and shows normally.
  const ps = spawn(
    powershellExe(),
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      indexScript,
      "-TargetFolder",
      target,
      "-OutputFolder",
      indexDir,
      "-CreoBin",
      config.creoBin,
      "-StopFile",
      stopFile,
      ...(visible ? ["-Visible"] : []),
      ...(closeOthers ? ["-CloseOtherCreo"] : []),
      "-AppVersion",
      config.appVersion,
      ...(Number.isFinite(stallSec) && stallSec >= 5 ? ["-StallSec", String(Math.round(stallSec))] : []),
    ],
    { windowsHide: true },
  );
  const entry = { proc: ps, stopFile, stopped: false };
  activeIndex = entry;

  let buf = "";
  let lastFailure = ""; // the script's own explanation ("FAILED: …") when it gives up
  let responded = false;
  const finish = (event: string, data: unknown) => {
    if (responded) return;
    responded = true;
    send(event, data);
    res.end();
  };

  ps.stdout.on("data", (d) => {
    buf += d.toString();
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const l of lines) {
      if (!l.trim()) continue;
      log(l);
      const m = l.match(/^FAILED: (.+)$/);
      if (m) lastFailure = m[1];
    }
  });
  ps.stderr.on("data", (d) => {
    for (const l of String(d).split(/\r?\n/)) if (l.trim()) log(`[err] ${l}`);
  });
  ps.on("error", (e) => finish("failed", { message: `Could not start Creo indexing: ${e.message}` }));
  // Listen for 'exit', not 'close': 'close' waits for every holder of the stdout pipe,
  // and Creo helper processes (e.g. nmsd.exe) can keep it open for minutes after the
  // script has finished. A short grace lets trailing output drain first.
  ps.on("exit", (code) => setTimeout(() => onIndexExit(code), 400));
  const onIndexExit = (code: number | null) => {
    if (activeIndex === entry) activeIndex = null;
    try {
      fs.rmSync(stopFile, { force: true });
    } catch {
      /* already gone */
    }
    if (buf.trim()) {
      log(buf);
      const m = buf.match(/^FAILED: (.+)$/);
      if (m) lastFailure = m[1];
    }
    // User-requested stop: report it as stopped, not a failure, regardless of
    // exit code (a hard tree-kill exits non-zero).
    if (entry.stopped) {
      finish("stopped", { message: "Indexing stopped." });
      return;
    }
    if (code !== 0) {
      finish("failed", {
        message:
          lastFailure ||
          `Indexing exited with code ${code}. Check that Creo can open and its PTC license is reachable (VPN).`,
      });
      return;
    }
    // Count distinct part numbers (a part now has multiple view images, e.g.
    // _01 and _02) so the UI shows "parts indexed", not raw screenshot files.
    let count = 0;
    try {
      const parts = new Set<string>();
      for (const f of fs.readdirSync(indexDir)) {
        const m = f.match(/^(.+)_\d{2}\.png$/i);
        if (m) parts.add(m[1]);
      }
      count = parts.size;
    } catch {
      /* dir missing */
    }
    if (count === 0) {
      finish("failed", {
        message: "Indexing finished but produced no screenshots. Is Creo licensed and reachable over VPN?",
      });
      return;
    }
    finish("done", { count });
  };

  // If the browser disconnects before we're done, stop the indexing process
  // (otherwise the script keeps relaunching Creo for later chunks).
  req.on("close", () => {
    if (!responded) stopActiveIndex();
  });
});

// --- Open a part in Creo by part number (launches Creo, stays interactive) ---
app.post("/api/open-creo", (req, res) => {
  const partNumber =
    typeof (req.body as { partNumber?: unknown })?.partNumber === "string"
      ? (req.body as { partNumber: string }).partNumber.trim()
      : "";
  const target = indexState.targetDir;
  if (!/^[A-Za-z0-9._-]+$/.test(partNumber)) {
    res.status(400).json({ error: "Invalid part number." });
    return;
  }
  if (!target) {
    res.status(400).json({ error: "No assembly folder is active." });
    return;
  }
  if (!fs.existsSync(config.creoBin)) {
    res.status(400).json({ error: `Creo was not found at ${config.creoBin}.` });
    return;
  }
  const ps = spawn(
    powershellExe(),
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      openScript,
      "-TargetFolder",
      target,
      "-PartNumber",
      partNumber,
      "-CreoBin",
      config.creoBin,
    ],
    { windowsHide: true }, // avoid 0xC0000142 when spawned from a no-console parent
  );
  let err = "";
  let responded = false;
  ps.stderr.on("data", (d) => (err += d.toString()));
  ps.on("error", (e) => {
    if (responded) return;
    responded = true;
    res.status(500).json({ error: `Could not launch Creo: ${e.message}` });
  });
  ps.on("close", (code) => {
    if (responded) return;
    responded = true;
    if (code === 0) res.json({ ok: true });
    else res.status(500).json({ error: err.trim() || `Open failed (exit ${code}).` });
  });
});

// --- System check: runs PartFinder's startup self-test (PowerShell language mode, helper component, hidden
// desktop, Creo, folders...) and returns plain-language results. Cached briefly; ?refresh=1 forces a re-run. ---
let selfTestCache: { at: number; result: SelfTestResult } | null = null;
app.get("/api/selftest", async (req, res) => {
  if (req.query.refresh !== "1" && selfTestCache && Date.now() - selfTestCache.at < 120_000) {
    res.json(selfTestCache.result);
    return;
  }
  try {
    const result = await runSelfTest({ scriptsDir, creo: config.creoInfo, appVersion: config.appVersion });
    selfTestCache = { at: Date.now(), result };
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "The system check failed to run." });
  }
});

// Temporary model A/B slider — only these are accepted as per-search overrides.
const ALLOWED_MODELS = new Set(["claude-haiku-4-5", "claude-sonnet-5", "claude-opus-5"]);
// Effort slider — reasoning depth for the scoring calls (lower = faster).
const ALLOWED_EFFORT = new Set(["low", "medium", "high"]);

interface SearchBody {
  description?: string;
  context?: SearchContext;
  types?: string[]; // restrict the search to ["prt"], ["asm"], or both
  views?: number; // "resolution": max screenshots per part sent to the model (1–3)
  model?: string; // per-search model override (testing slider)
  effort?: string; // reasoning effort: "low" | "medium" | "high"
}

app.post("/api/search", async (req, res) => {
  const { description, context, types, views, model, effort } = req.body as SearchBody;

  if (!description || !description.trim()) {
    res.status(400).json({ error: "A search description is required." });
    return;
  }
  const dir = indexState.indexDir;
  if (!dir) {
    res.status(400).json({ error: "No folder has been indexed yet. Index a folder first." });
    return;
  }
  const cleanTypes = Array.isArray(types)
    ? types.filter((t): t is "prt" | "asm" => t === "prt" || t === "asm")
    : undefined;
  const cleanViews =
    typeof views === "number" && Number.isFinite(views)
      ? Math.max(1, Math.min(3, Math.round(views)))
      : undefined;
  const cleanModel = typeof model === "string" && ALLOWED_MODELS.has(model) ? model : undefined;
  const cleanEffort =
    typeof effort === "string" && ALLOWED_EFFORT.has(effort)
      ? (effort as "low" | "medium" | "high")
      : undefined;

  // Abort the Claude calls if the client cancels/disconnects (frees gateway work).
  // NOTE: listen on `res`, not `req` — req 'close' fires as soon as the request
  // body finishes reading, which would abort every search before it responds.
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const result = await identifyPart(description.trim(), context ?? {}, dir, {
      types: cleanTypes,
      views: cleanViews,
      model: cleanModel,
      effort: cleanEffort,
      signal: controller.signal,
    });
    res.json(result);
  } catch (err) {
    if (controller.signal.aborted) return; // client gone — nothing to send
    const messageText = describeError(err);
    console.error("Search failed:", messageText);
    res.status(500).json({ error: messageText });
  }
});

// SPA fallback: any non-API GET returns index.html so client-side routing /
// deep links resolve. Must come after all /api and /screenshots handlers.
if (hasFrontend) {
  app.use((req, res, next) => {
    if (req.method === "GET" && !req.path.startsWith("/api") && !req.path.startsWith("/screenshots")) {
      res.sendFile(path.join(publicDir, "index.html"));
    } else {
      next();
    }
  });
}

app.listen(config.port, () => {
  console.log(`Part-search API listening on http://localhost:${config.port}`);
  console.log(`Model: ${config.claudeModel}`);
  console.log(
    `Creo:  ${config.creoBin} (${config.creoInfo.source}${config.creoInfo.version ? `, ${config.creoInfo.version}` : ""}${config.creoInfo.verified ? ", verified build" : ", unverified build"})`,
  );
  console.log(`App:   v${config.appVersion}`);
  if (hasFrontend) console.log(`UI:    serving frontend from ${publicDir}`);
});
