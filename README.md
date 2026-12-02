# PartFinder — UI + identification agent

Natural-language search over indexed Creo parts. Type a plain-language
description (optionally add a product image, BOM, description, or website link)
and the backend asks Claude to rank the closest part numbers, each with a
confidence level and a screenshot.

This repo is the **UX / Interface** workstream. Stage 1 (indexing — driving
Creo to capture screenshots) is out of scope; the app reads a folder of
already-labeled screenshots.

```
creo-part-search/
├─ web/                 React + TypeScript front end (Vite)
├─ server/              Node + TypeScript backend + Claude identification agent
├─ sample-screenshots/  Drop labeled screenshots here to test (see its README)
└─ .npmrc               Package-security hardening (see below)
```

## Architecture

```
Browser (React)  ──POST /api/search──▶  Node/Express  ──▶  Claude (vision + structured JSON)
      ▲                                      │
      └────── ranked parts + confidence ─────┘   reads sample-screenshots/*.png
```

The backend never ships your API key to the browser. All reasoning happens in
`server/src/agent.ts` — it groups the screenshots by part number, sends them
plus the user's inputs to Claude, and gets back a validated top-5 list.

## Prerequisites

- **Node.js 20 or newer** (includes npm). This machine currently has neither
  Node nor Python — install Node first:

  ```bash
  winget install OpenJS.NodeJS.LTS
  ```

  Close and reopen your terminal, then confirm: `node --version`.

- An **Anthropic API key** for the backend (or the SharkNinja-approved Claude
  access method — we left this as a placeholder env var).

## Security-first install (SharkNinja package policy)

`.npmrc` already enforces `ignore-scripts=true` and `save-exact=true`. Before
installing, versions must be confirmed as **≥ 7 days old** and free of known
compromises. Ask Claude to run that check, or do it yourself, **then**:

```bash
# from creo-part-search/
cd server && npm install
cd ../web && npm install
```

> The exact versions pinned in the two `package.json` files are best-effort and
> must be verified before install. `@anthropic-ai/sdk` in particular moves fast —
> confirm the current safe version first.

## Configure

```bash
cd server
cp .env.example .env
# open .env and paste your ANTHROPIC_API_KEY
```

Point `SCREENSHOTS_DIR` at your screenshot folder (defaults to
`../sample-screenshots`). Add a few labeled screenshots — see
[`sample-screenshots/README.md`](sample-screenshots/README.md) for the naming
convention (`<PARTNUMBER>_01.png`, etc.).

## Run (two terminals)

```bash
# terminal 1 — backend
cd server && npm run dev

# terminal 2 — front end
cd web && npm run dev
```

Open <http://localhost:5173>. The Vite dev server proxies `/api` and
`/screenshots` to the backend on :8787, so the browser only talks to one origin.

## Current status

- ✅ **Three-pane UI matching the Figma "PartFinder / CREO" prototype**
  (title bar, Assembly Indexing + Product Information, Part Search, Part Detail).
  Dark theme, Inter + JetBrains Mono, ported as inline styles + `src/styles.css`
  — no Tailwind dependency.
- ✅ Backend identification agent (Claude vision + structured output) returning
  ranked part numbers with a name, confidence, and rationale.
- ✅ Center search + right detail wired to the real backend; result confidence
  drives the tier colour (HIGH/MED/LOW) and the detail view shows the actual
  on-disk screenshots.
- 🟡 **Assembly Indexing pane is a visual simulation** (Stage 1 logic is out of
  scope). Clicking "Start Indexing" runs the animated agent log and unlocks
  search; it does not drive Creo yet.
- ⏳ **"Open in Creo"** currently copies the part number to the clipboard; the
  real launch needs a local Creo integration (a custom protocol handler or a
  small native helper), which belongs with Stage 1.
- Note: `src/styles.css` pulls Inter + JetBrains Mono from Google Fonts over the
  network; offline it falls back to the system sans/mono.
