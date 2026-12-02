# PartFinder — Production CAD Search Engine

**Find a part by describing it, not by knowing its number.**

An AI-powered visual search layer over our Creo CAD part library. Type a plain-English description of a part ("black plastic bracket with two mounting holes") and get back ranked matches with confidence levels, each tied to its part number and shown with its reference screenshots.

> Jailbreak AI Innovation Pods project · current version **0.7.5** · early build, work in progress

## The problem

Part files arrive with a 7-digit part number and nothing else. No description, no category, no thumbnail. That makes a part effectively unfindable unless you already know its number:

- Locating a part across shared drives means opening files one at a time to see what they are.
- Identifying a part you're holding, or looking at in a photo, means asking someone who might recognise it.
- Institutional knowledge lives in people's heads. When they're unavailable, the search stops.
- The same part gets re-sourced or re-designed because nobody could confirm it already existed.

The number is a perfect identifier and a useless search term. This project closes that gap.

## How it works

**1. Indexing pipeline.** PartFinder points at a folder of Creo models (`.prt` / `.asm`). A PowerShell script drives Creo Parametric in a hidden session and captures three standardized screenshots per model (default, FRONT and RIGHT views) with consistent framing and datum geometry hidden, so visual comparison is meaningful rather than incidental. Images are saved against the part number in a `00_INDEX_SCREENSHOTS` folder. Indexing is incremental: later runs capture only missing parts.

**2. Search.** The front end takes a plain-English query. No part number, no keyword match, and no knowledge of internal naming conventions is required. Optionally attach context to sharpen the search: a product photo, a BOM, a product description or a product URL.

**3. Ranked results.** The backend sends the screenshots to Claude (vision), scoring groups of parts in parallel. Matches come back ordered by confidence (HIGH / MED / LOW plus a percentage), so users can judge how far to trust each result instead of being handed one answer with no context. Each result links to its part number and its screenshots, with a one-click **Open in Creo**.

```
Desktop app (React UI)  ──/api/search──▶  Node/Express  ──▶  Claude vision (structured JSON)
        ▲                                      │
        └──── ranked parts + confidence ───────┘     reads <folder>/00_INDEX_SCREENSHOTS/*.png
```

The API key stays on the local backend and is never sent to the browser or bundled into the installer.

## Features

| Feature | What it does |
|---|---|
| Natural-language search | Describe a part in plain English instead of needing its number |
| Standardized reference images | Three consistent Creo views per part make visual matching reliable |
| Ranked results with confidence | HIGH / MED / LOW tier and percentage for every match |
| Optional product context | Add a photo, BOM, description or URL to narrow the search |
| Part / assembly filter | Limit search to `.prt` or `.asm` files |
| Images-per-part control | Send 1–3 views per part to trade accuracy for speed |
| Favorites | Star parts and give them your own names, saved with the folder |
| Open in Creo | Launch the selected part in Creo directly from the result |
| System check | Startup self-test that tells you what to fix on this PC before indexing |

## Status

Early build, still a work in progress. Indexing and search work end to end on the dev PC. Known limits:

- **Windows only**, tested on Windows 11. Needs Creo Parametric 9 and a reachable PTC licence (VPN). Indexing has been verified against Creo 9.0.7.0 only.
- **Machine-to-machine variance.** Indexing has failed on some colleagues' PCs. The cause is documented in [docs/](docs/): a second open Creo session stops the indexer's trail from replaying. 0.7.5 now closes other sessions, with the user's consent.
- **Search cost scales with library size.** Every query sends all indexed screenshots to Claude, in parallel groups of 3. Prompt caching helps, but very large libraries will need a pre-filter or embedding index.
- **Installer is unsigned** (Windows SmartScreen will warn) and there is no auto-update yet. Both need IT.
- Family-table generic models are skipped during indexing.

## Getting started

### Prerequisites

- Windows PC with **Creo Parametric 9** under `C:\Program Files\PTC` and a reachable PTC licence
- **Node.js 20+** (development only; the installer bundles its own runtime)
- A Claude API key or SharkNinja AI gateway key, configured locally (see below)
- A folder of Creo models (versioned files such as `1234567.prt.1`)

### Install and run from source

```bash
git clone git@github.com:NikhilGithub77/Jailbreak-AI-Pods_16.git
cd Jailbreak-AI-Pods_16

# backend
cd server && npm ci && cd ..
# front end
cd web && npm ci && cd ..
```

`.npmrc` enforces `ignore-scripts=true`, exact versions and a 7-day release-age window. Use `npm ci` so installs follow the lockfile.

### Configure

```bash
cd server
cp .env.example .env
# edit .env: set ANTHROPIC_API_KEY (and ANTHROPIC_BASE_URL if using the gateway)
```

`.env` is git-ignored. **Never commit it.** In the packaged app the key lives outside the install, in `%APPDATA%\PartFinder\.env`.

### Run locally

```bash
# terminal 1 - backend (port 8787)
cd server && npm run dev

# terminal 2 - front end
cd web && npm run dev
```

Open <http://localhost:5173>. The Vite dev server proxies `/api` and `/screenshots` to the backend.

### Run the indexing pipeline on a sample set

1. In the app, click **Select Folder** and choose a small folder of Creo models (start with a handful of parts).
2. Confirm **Start indexing**. Creo runs hidden, so don't open Creo while it works.
3. Screenshots appear in `00_INDEX_SCREENSHOTS` inside that folder. Then search.

### Build the Windows installer

```bash
cd desktop && npm ci && npm run dist
```

The installer is written to `desktop/release/`. See [desktop/README.md](desktop/README.md) for details.

> **Do not commit credentials.** API keys, connection strings and service accounts belong in a local, git-ignored config file, never in the repo. Deleting a secret in a later commit does not remove it from git history.

## Repository structure

```
├── web/        # React + TypeScript front end (Vite)
├── server/     # Node + TypeScript backend and Claude identification agent
│   └── indexing/   # PowerShell + C# helper that drives Creo and captures screenshots
├── desktop/    # Electron shell and Windows installer build
├── docs/       # Variance reviews and engineering notes
├── readme/     # End-user guide (Word)
└── scripts/    # Project-wide tooling (source snapshots)
```

## Roadmap

- [ ] Complete reference-image capture across the full part library
- [ ] Tagging and annotation, so users can add descriptions, categories and notes the source files lack
- [ ] Bulk tagging so annotation keeps pace with indexing
- [ ] Improve ranking on visually similar parts
- [ ] Pre-filter or embedding index so search cost stops scaling with library size
- [ ] Search by uploaded photo as a first-class input
- [ ] Startup health gate and Creo config control for the indexer (docs/)
- [ ] Code signing and auto-update (needs a company certificate and update feed)
- [ ] Measure hit rate against real lookup requests to prove it works

Tagging is the part that compounds: every annotation a user adds makes the library more searchable for everyone after them, turning tribal knowledge into a queryable asset.

## Contributing

Small team, simple rules:

- Add files rather than editing someone else's in place, unless you've agreed it with them.
- Give every commit a one-line description of what actually changed.
- Never commit credentials, customer data, or anything you wouldn't want read aloud.
