# PartFinder 0.7.3 — Windows machine-to-machine variance review

Scope: all shipped code (server/src, server/indexing/*.ps1, web/src, desktop/main.cjs + build scripts, config/.npmrc). Dev-only scripts noted separately.
Method: full read of the source, plus behavior verified on one PC (BOS-LT-750129, Windows 11 Enterprise build 26200). **Nothing was run on any other machine.**

Evidence tags: **[V]** verified on this PC · **[I]** inferred from the code · **[S]** speculative / plausible, needs a test.
Severity = impact if it goes wrong. Variance = likelihood the behavior differs between two Windows PCs.

## Findings

| # | Area (where) | Severity | Variance | Evidence | Why it can differ per machine |
|---|---|---|---|---|---|
| 1 | PowerShell/C# launcher: `Add-Type` C# compile, `CreateDesktop`/`CreateProcess`, `-ExecutionPolicy Bypass` (index.ts:446, Index-CreoParts.ps1:351-390) | Critical | High | [I]; SentinelOne + Defender present here [V] | Constrained Language Mode (WDAC/AppLocker) blocks `Add-Type`; GPO execution policy overrides `-Bypass`; `csc.exe` spawned by PowerShell and a hidden-desktop process are classic EDR heuristics; AppLocker often blocks scripts under %LOCALAPPDATA% (default install dir) |
| 2 | Creo path/version hard-coded: `Creo 9.0.7.0\...\EngineerII.bat` (config.ts:72-74, Index-CreoParts.ps1:58, Open-CreoPart.ps1:30) | High | High | [I] | Other minor versions, Creo 10+, non-C: installs, custom layouts → "Creo not found" or wrong launcher; `config.sup` lookup assumes the standard folder layout |
| 3 | Trail replays recorded GUI dialog tokens: `Ph_list.Filelist`, `file_saveas`, `type_option 1 db_564`, `shd_img_param` (Index-CreoParts.ps1:307-328) | High | Medium | [I] | Dialog component names/option ids can differ by Creo build, modules, locale, and user customization; failures are silent |
| 4 | Startup handoff: Creo starts, loads company add-in, then sometimes never replays our trail (3 PCs, trails from C:\temp) | Critical | High | [V] symptom on 3 PCs; cause unknown | Startup web panes (Resource Center/Punditas), Creo Agent, license client (`genlwsc.exe`), EDR scanning, timing/races differ by machine |
| 5 | GPU/driver/session: hidden desktop + OpenGL; hybrid Intel Arc + NVIDIA here; RDP/docked setups | High | High | [S]; GPUs listed in system.txt [V] | Per-app GPU assignment, driver versions and remote sessions change how Creo initializes graphics |
| 6 | Image framing depends on Creo window size/DPI/aspect (parts appear small/off-centre in captures) | High (search accuracy) | Medium-High | [S]; framing seen [V], cross-machine effect untested | Display resolution, DPI scaling and monitor layout change the graphics window Creo exports from |
| 7 | Fixed timing: stall 150s, start 45s, part/asm timeouts 600/360s, 2s poll (Index-CreoParts.ps1:68-77, 603) | High | High | [I] | Cold start, slow disk, EDR scans on every model open, VPN license latency, heavy assemblies with no image for minutes → false "stall" |
| 8 | OneDrive Known Folder Move / Files On-Demand: parts in synced Documents/Downloads may be cloud placeholders; sync locks on outputs | High | High | [I] (this user's Documents is OneDrive) | Placeholder files must be downloaded when Creo opens them; sync clients hold locks; policies differ per user |
| 9 | Path edge cases: >260 chars, non-ASCII, UNC, 8.3 names off (output `_diagnostics`/`00_INDEX_SCREENSHOTS` still inside the target folder; `Move-Item` on the original path) | Medium | Medium | Partly mitigated in 0.7.3 (work-folder fix tested [V]) | Windows MAX_PATH, ANSI code pages, per-volume 8.3 setting |
| 10 | Shared global names: `C:\temp\pf_trails\parts_N.txt`, desktop name `PartFinderIndex`, "remove old trails", Creo attribution by process-id diff | Medium | Low-Medium | [I] | Two app instances, two users on one PC (RDP), or two runs collide, delete each other's files, or kill each other's Creo |
| 11 | `config.pro` written into the user's folder, overwriting any existing one and affecting later interactive Creo sessions there (Index-CreoParts.ps1 config.pro write) | Medium | Medium | [V] file written/overwritten | Depends on whether the folder already has its own config.pro |
| 12 | Open-in-Creo: trail in `%TEMP%\creo_open_trails`, unquoted-path handoff, reports success when Creo is merely launched (Open-CreoPart.ps1:47-61) | Medium | Medium | [V] the unquoted path reaches xtop | Same TEMP/path/lock fragility that 0.7.3 fixed only for indexing |
| 13 | Quit/crash leaves PowerShell + hidden Creo running: app quit kills only the node child (main.cjs:193) | High | Medium | [I] | If the user closes the app mid-run, an invisible Creo keeps a license seat and the run completes unseen; next run overlaps it |
| 14 | Child environment inherited by PowerShell/Creo: `ELECTRON_RUN_AS_NODE`, `PORT`, `CONFIG_DIR`, `PUBLIC_DIR`, `SCRIPTS_DIR`, and proxy vars deleted (main.cjs:94-109, config.ts:22) | Medium | Medium | [I]; `creoagent.exe` checked: native, not Electron [V] | Creo components that read proxy/env settings behave differently on machines that rely on them |
| 15 | No keep-awake/lock handling during a ~1 hour run | Medium | High | [I] | Laptop power plans/sleep, lock screen, RDP disconnect suspend or disturb Creo → stall |
| 16 | Folder not writable/stopped by security: `fs.mkdirSync(indexDir)` throws after SSE headers (index.ts:423-428); Controlled Folder Access, read-only/zip-extracted/network folders | Medium | High | [I] | Defender Controlled Folder Access, folder ACLs and read-only attributes differ by machine |
| 17 | Folder picker = PowerShell + WinForms + foreground-window heuristic, no timeout (pick-folder.ps1) | Medium | Medium-High | [I] | Multi-monitor/DPI, dialog hidden behind app, policy-blocked PowerShell |
| 18 | Backend listens on all interfaces with open CORS and no auth (index.ts:24, 681) | High (security) | Medium | [V] | Windows Firewall prompts/policies differ; any LAN host or web page can hit endpoints that set the API key, start Creo and read files |
| 19 | Network: unbounded fan-out (~parts/3 simultaneous calls), `maxRetries: 0`, proxy vars stripped, gateway reachable only on corp network (agent.ts:283,328; config.ts:22) | Medium-High | High | [I] | Corporate proxy connection caps, VPN split-tunnel/off-site, flaky Wi-Fi |
| 20 | TLS trust: Zscaler root needs `--use-system-ca` (packaged only); dev servers rely on `tls.getCACertificates` (config.ts:30-40) | Medium | Medium | [I]; prior fix [V] | Node version differences on dev PCs; inspection roots differ by network |
| 21 | Fonts loaded from Google at every start (styles.css:7-8) | Low-Medium | Medium | [V] | Blocked/offline machines fall back to system fonts → different layout |
| 22 | API key stored plain text in `%APPDATA%\creo-part-finder-desktop\.env` (main.cjs:66-81) | Medium (security) | Medium | [V] | Roaming profiles copy it to other machines |
| 23 | Encoding/locale: PowerShell stdout is OEM code page, Node decodes UTF-8 (index.ts:479-481); culture-dependent formatting | Low-Medium | Medium | [I] | Non-English Windows, non-ASCII paths → garbled log/messages |
| 24 | Filename assumptions: only versioned `.prt.N/.asm.N`; skip-list "1119950" hard-coded in 3 places; part number = text before last `_` (Index-CreoParts.ps1:66, indexStatus.ts:5, screenshots.ts:50) | Medium | Low-Medium | [I] | Creo/Windchill settings produce unversioned or oddly named files |
| 25 | Distribution: unsigned installer and scripts; user-chosen install dir; no auto-update; no app version in diagnostics → machines run different builds | High | High | [V] (this PC runs 0.7.2 while 0.7.3 exists) | SmartScreen/EDR reputation, and plain version drift |
| 26 | Memory/session length: 6 parts per Creo session; code comments mention stale-display after long sessions (Index-CreoParts.ps1:61) | Medium | Medium | [I] | RAM size and model complexity change when Creo degrades |
| 27 | Windows edition/version & PowerShell 5.1-only assumptions (`[IO.DriveInfo]::new`, CIM, COM FileSystemObject) | Low | Low-Medium | [I] | N editions, locked-down images, missing components |
| 28 | Dev-only: Node version vs `tls` APIs, `.env` path from cwd, vite proxy fixed to 8787, `benchmark.ts`/`profile.ts` | Low | Low | [I] | Developer machines only |

## Architecture changes, ranked by feasibility (1 = easiest)

| Rank | Change | Fixes | Effort | Notes |
|---|---|---|---|---|
| 1 | Bind server to 127.0.0.1; restrict CORS/Origin; per-launch random token on API calls | 18 | S | Removes firewall prompts and LAN exposure |
| 2 | Bundle fonts locally | 21 | S | One CSS change + woff2 files |
| 3 | Bounded concurrency (e.g. 8-16) with retry/backoff on 429/5xx/network | 19 | S | Same results, fewer failures on constrained networks |
| 4 | Clean allow-listed environment for the indexer child (restore proxy vars; drop Electron vars) | 14 | S | |
| 5 | Quit/crash cleanup: kill the PowerShell/Creo tree on app exit (and Job Object / kill-on-close) | 13 | S | Also stops invisible leftover Creos |
| 6 | Single-instance lock; per-run unique work/trail dirs and desktop name; clean up only own files | 10 | S-M | |
| 7 | Keep-awake during runs (`powerSaveBlocker`) and warn on lock/RDP disconnect | 15 | S | |
| 8 | One shared hardened trail writer used by both indexing and Open-in-Creo; UTF-8 output from scripts | 12, 23 | S-M | |
| 9 | Creo auto-discovery (registry / scan `Program Files\PTC`), version check at start | 2 | S-M | |
| 10 | Native folder picker via Electron `dialog.showOpenDialog` (preload IPC) | 17 | S-M | Removes PowerShell/WinForms dependency for browsing |
| 11 | Startup self-test panel (language mode, execution policy, compile test, desktop creation, folder write test, versions) + app/OS/Creo versions in diagnostics | 1 (detect), 25 (partial), 27 | M | Turns silent failures into clear messages |
| 12 | Progress-based liveness (xtop CPU/IO, Creo trail growth, window changes) and per-type time budgets | 7, 26 | M | |
| 13 | Scratch work area: stage via link/copy under a short safe path; hydrate OneDrive placeholders first; keep config.pro out of user folders; copy results back | 8, 9, 11, 16 | M | Builds on the 0.7.3 junction/copy code |
| 14 | Deterministic image framing: refit/standard orient and fixed export size in the trail; validate across displays | 6 | M | Needs cross-machine validation |
| 15 | Code signing + auto-update (or at least version gate/display) | 25 | M | Needs a company certificate / IT |
| 16 | Replace PowerShell + `Add-Type` with a pre-built, signed native helper | 1, 17 (indirectly) | M-L | Removes compile-at-runtime and script-policy exposure |
| 17 | Key storage via Electron `safeStorage` (DPAPI) | 22 | M | |
| 18 | Proxy via Electron `net`/session instead of stripping env | 19, 20 | M | |
| 19 | Replace GUI trail replay with an in-process Pro/TOOLKIT exporter in the company add-in | 3, 4, 5, 6 | L | Needs CAD/Toolkit ownership; may remove the startup-trail handoff entirely |

## Likely linked to the reported failures
Items 1, 4, 5, 8 and 25 are the most plausible machine-specific explanations for the colleagues' stalls; none is confirmed. Items 13 and 10 can make later runs misbehave after an interrupted one.

## Checked and dismissed
- Hidden desktop as the cause (failures also occur with Creo on screen) [V].
- `creoagent.exe` being Electron-based (it is native) [V].
- Unsafe trail path on this PC's failed run (the path was already plain) [V].
