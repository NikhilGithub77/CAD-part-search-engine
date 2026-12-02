# PartFinder — Desktop build

Packages the part-search app (React UI + Node/Express backend + Creo PowerShell
automation) into a single Windows installer (`.exe`) using Electron.

## Why a desktop app (not a hosted server)

The backend drives **Creo Parametric** through PowerShell, opens native Windows
folder dialogs, and reads/writes files on the machine. All of that must run on
the *same machine as Creo*, so this ships as a local desktop app. Electron
bundles its own Node runtime, so **end users don't need Node installed** — just
Creo 9 (+ the PTC license over VPN) and the AI-gateway key.

## Build the installer

From this `desktop/` folder:

```bash
npm run dist
```

That runs `scripts/stage.mjs` (builds the server + web, assembles a self-contained
backend bundle in `staged/server/`) and then `electron-builder`. The installer
lands at:

```
desktop/release/PartFinder Setup <version>.exe
```

`npm run stage` runs just the staging step; `npm start` runs the app from source
(server + web must be built first).

## The API key (per machine, never shipped)

The gateway key is **not** baked into the installer. On first launch the app
creates a config file in the user's app-data folder and prompts for the key:

```
%APPDATA%\PartFinder\.env
```

Paste your `sn_live_…` key after `ANTHROPIC_API_KEY=`, save, and restart. This
file also sets `ANTHROPIC_BASE_URL`, `CLAUDE_MODEL`, and (optionally) `CREO_BIN`.

## How it fits together (runtime)

1. `main.cjs` starts the compiled backend as a child process using Electron's
   own Node (`ELECTRON_RUN_AS_NODE`), on `http://127.0.0.1:8787`.
2. It passes `CONFIG_DIR` (%APPDATA%), `PUBLIC_DIR` (the built UI), and
   `SCRIPTS_DIR` (the PowerShell scripts) as env vars.
3. The backend serves the React UI itself, so the app is one local origin.
4. Once `/api/health` answers, the window opens pointed at the backend.

The backend + its production dependencies + the `.ps1` scripts are shipped as
unpacked resources (`resources/server/`), because PowerShell can't read from an
asar archive and the child Node process needs its dependencies on disk. The
`afterPack` hook copies `node_modules` in (electron-builder's file walker
excludes `node_modules` from resources by default).

## Not yet set up (needs SharkNinja IT)

- **Code signing** — the installer is currently unsigned, so Windows SmartScreen
  will warn on first run. Real signing needs a SharkNinja certificate
  (`win.certificateFile` / `certificateSubjectName`).
- **Auto-update** — `electron-updater` can self-update installed apps from an
  internal feed. Not wired up yet; new versions are re-distributed manually.

## Pinned build tooling

`electron@43.3.0`, `electron-builder@26.15.7` — exact-pinned, ≥7 days old, and
vetted (no package compromise; `builder-util-runtime` is 9.7.0, patched for
CVE-2026-54673). The window uses `contextIsolation:true` / `nodeIntegration:false`
and loads only the local origin, so the 2026 Electron framework CVEs don't apply.
