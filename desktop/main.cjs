// Electron main process for PartFinder.
//
// It boots the existing Node/Express backend as a child process (using
// Electron's own runtime via ELECTRON_RUN_AS_NODE, so end users don't need
// Node installed), waits for it to answer, then opens a window pointed at it.
// The backend serves the built React UI, so the whole app is one local origin.
//
// The backend drives Creo through PowerShell + reads/writes local files, so it
// MUST run on the user's machine — this is a local desktop app, not a hosted
// web service.

const { app, BrowserWindow, dialog } = require("electron");
const { spawn, spawnSync } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");

// Chosen dynamically at startup (a free ephemeral port). This keeps a packaged
// install FULLY self-contained: it never collides with — or accidentally
// connects to — the dev server (8787) or another PartFinder instance, so it
// always talks to its OWN bundled backend, never code in a dev folder.
let port = 0;
let serverProc = null;
let win = null;

// Ask the OS for a free TCP port on loopback.
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const chosen = srv.address().port;
      srv.close(() => resolve(chosen));
    });
  });
}

// Where the staged backend lives: unpacked resources when packaged, the repo's
// server/ folder in dev (run `npm run stage` or build the server first).
function serverDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "server")
    : path.join(__dirname, "..", "server");
}

// The built frontend: staged into <server>/public when packaged; web/dist in dev.
function publicDir() {
  return app.isPackaged
    ? path.join(serverDir(), "public")
    : path.join(__dirname, "..", "web", "dist");
}

// Config (incl. the gateway key) lives in the per-user app-data folder, NOT in
// the installer — so the key survives updates and is never shipped in the .exe.
const CONFIG_TEMPLATE = `# PartFinder configuration.
# Paste your SharkNinja AI-gateway key (sn_live_...) after the = below.
ANTHROPIC_API_KEY=
ANTHROPIC_BASE_URL=https://ai.sn-labs.dev/api/gateway
CLAUDE_MODEL=claude-opus-5

# Only set this if Creo 9 is installed somewhere non-standard:
# CREO_BIN=C:\\Program Files\\PTC\\Creo 9.0.7.0\\Parametric\\bin\\EngineerII.bat
`;

function ensureConfig() {
  const dir = app.getPath("userData");
  fs.mkdirSync(dir, { recursive: true });
  const envPath = path.join(dir, ".env");
  if (!fs.existsSync(envPath)) {
    fs.writeFileSync(envPath, CONFIG_TEMPLATE, "utf8");
  }
  // Warn (once per launch) if the key still isn't filled in.
  let hasKey = false;
  try {
    hasKey = /^\s*ANTHROPIC_API_KEY\s*=\s*\S+/m.test(fs.readFileSync(envPath, "utf8"));
  } catch {
    /* unreadable — treat as missing */
  }
  return { dir, envPath, hasKey };
}

function startServer(configDir) {
  const dir = serverDir();
  const entry = path.join(dir, "dist", "index.js");
  if (!fs.existsSync(entry)) {
    dialog.showErrorBox(
      "Backend not built",
      `Could not find the backend at:\n${entry}\n\nRun "npm run stage" in the desktop folder (or build the server) first.`,
    );
    app.quit();
    return;
  }
  const childEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1", // run Electron's bundled Node, not the GUI
    PORT: String(port),
    CONFIG_DIR: configDir,
    PUBLIC_DIR: publicDir(),
    SCRIPTS_DIR: path.join(dir, "indexing"),
    APP_VERSION: app.getVersion(), // shown in the System check and recorded in diagnostics
  };
  // The backend only ever calls the internal SharkNinja gateway, which is
  // reachable directly. Strip any inherited web-proxy vars so the gateway's
  // HTTPS isn't forced through an intercepting proxy whose cert the bundled
  // Node doesn't trust — that failure surfaces in the app as "Connection error"
  // on search. (On a machine with no proxy set, this is simply a no-op.)
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    delete childEnv[k];
  }
  // --use-system-ca: SharkNinja runs Zscaler SSL inspection, which re-signs
  // HTTPS with the Zscaler root CA. That root is trusted by the Windows cert
  // store (so browsers/curl work) but NOT by Node's bundled CA list — so the
  // gateway call otherwise fails with APIConnectionError ("Connection error").
  // This flag makes the bundled Node validate against the Windows store.
  serverProc = spawn(process.execPath, ["--use-system-ca", entry], {
    cwd: dir,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverProc.stdout.on("data", (d) => console.log("[server]", d.toString().trimEnd()));
  serverProc.stderr.on("data", (d) => console.error("[server]", d.toString().trimEnd()));
  serverProc.on("exit", (code) => {
    serverProc = null;
    if (code && code !== 0 && !app.isQuitting) {
      dialog.showErrorBox("Backend stopped", `The backend exited unexpectedly (code ${code}).`);
    }
  });
}

// Poll /api/health until the server answers, then run cb(). Gives up after ~15s.
function waitForServer(cb, attempts = 0) {
  const req = http.get({ host: "127.0.0.1", port, path: "/api/health", timeout: 1000 }, (res) => {
    res.resume();
    cb();
  });
  req.on("error", () => retry());
  req.on("timeout", () => {
    req.destroy();
    retry();
  });
  function retry() {
    if (attempts > 100) {
      cb(new Error("The backend did not start in time."));
      return;
    }
    setTimeout(() => waitForServer(cb, attempts + 1), 150);
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 700,
    title: "PartFinder",
    backgroundColor: "#1e1e1e",
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  win.loadURL(`http://127.0.0.1:${port}`);
  win.on("closed", () => {
    win = null;
  });
}

app.whenReady().then(async () => {
  // Ensure the per-user config file exists (with gateway defaults). The key
  // itself is entered in-app — the UI shows a key box when none is configured.
  const { dir } = ensureConfig();
  port = await getFreePort(); // isolated, never the dev server's 8787
  startServer(dir);
  if (!serverProc) return; // startServer already surfaced an error + quit

  waitForServer((err) => {
    if (err) {
      dialog.showErrorBox("Startup error", String(err.message || err));
      app.quit();
      return;
    }
    createWindow();
  });
});

app.on("window-all-closed", () => app.quit());

app.on("before-quit", () => {
  app.isQuitting = true;
});

app.on("quit", () => {
  if (serverProc) {
    // Kill the whole tree (server + PowerShell indexer + the hidden Creo it started), not just the server:
    // a plain kill() leaves the indexer and an invisible Creo running after the app is closed.
    try {
      spawnSync("taskkill", ["/PID", String(serverProc.pid), "/T", "/F"], { windowsHide: true });
    } catch {
      try {
        serverProc.kill();
      } catch {
        /* already gone */
      }
    }
  }
});
