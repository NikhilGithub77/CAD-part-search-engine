# PartFinder 0.7.3 — indexing: machine-to-machine variance, ranked

Only findings that affect indexing. Finding numbers match `windows-variance-review.md`.
Sorted by: (1) chance it differs by PC, (2) severity, (3) feasibility of the architecture fix (1 = easiest).
Evidence: [V] verified on one PC (BOS-LT-750129) · [I] inferred from code · [S] speculative, needs a test. Nothing was run on other machines.

| Order | Finding | Chance it differs by PC | Severity | Fix feasibility rank | Architecture change (effort) | Evidence |
|---|---|---|---|---|---|---|
| 1 | #4 Creo starts but never plays the trail (seen on 3 PCs) | High | Critical | 13 | Startup health gate + Creo config control: wait for UI idle, suppress startup web panels, force a graphics mode, using verified option names (M-L, needs experiments) | [V] symptom, cause unknown |
| 2 | #1 Group policy / EDR can block `Add-Type`, script policy or the hidden-desktop launch | High | Critical | 14 | Cheaper steps first: startup self-test to detect blocks (rank 8), pre-compile the helper so nothing is compiled at runtime, sign the scripts/DLL once a certificate exists. A full port to a signed native helper only if evidence shows PowerShell is actually blocked (M-L) - the language is not the fix, trust/signing is | [I]; SentinelOne + Defender present, but no blocking policy on this PC (FullLanguage, no policy override, user-mode code integrity off) [V] |
| 3 | #25 Machines run different builds; no version in diagnostics | High | High | 4 | Put app/Windows/Creo versions in diagnostics and UTF-8 script output (S) | [V] |
| 4 | #2 Creo 9.0.7.0 / `EngineerII.bat` hard-coded | High | High | 7 | Auto-discover Creo (registry / scan Program Files\PTC) + version check (S-M) | [I] |
| 5 | #7 Fixed timers (150s stall, 45s start, 600/360s limits) cause false stalls | High | High | 9 | Detect hangs from Creo's activity (CPU/IO, trail growth, windows) + per-type budgets (M) | [I] |
| 6 | #8 OneDrive Files On-Demand placeholders and sync locks | High | High | 10 | Scratch work area; hydrate placeholders first; copy results back (M) | [I] |
| 7 | #25 Unsigned installer/scripts; SmartScreen and EDR reputation differ | High | High | 12 | Code signing + auto-update or version gate (M, needs company cert) | [V] |
| 8 | #5 GPU / driver / remote-session differences with the hidden desktop | High | High | 13 | Same startup health gate as #4 (M-L) | [S] |
| 9 | #15 Sleep / lock / remote disconnect during a ~1 hour run | High | Medium | 3 | Keep PC awake during runs; warn on lock or disconnect (S) | [I] |
| 10 | #16 Unwritable folders (Controlled Folder Access, read-only, zip-extracted) not handled cleanly | High | Medium | 10 | Scratch work area + startup self-test (M) | [I] |
| 11 | #6 Image framing depends on window size and display scaling | Medium-High | High (search accuracy) | 11 | Refit + standard orientation + fixed export size in trail; validate across displays (M) | [S] |
| 12 | #13 Quitting the app leaves PowerShell + hidden Creo running | Medium | High | 2 | Kill the PowerShell/Creo tree on quit or crash (S) | [I] |
| 13 | #3 Trail replays recorded Creo dialog tokens (e.g. `db_564`) | Medium | High | 8 | Startup self-test + one-part canary run (M) | [I] |
| 14 | #14 Environment inherited by PowerShell/Creo (proxy vars deleted, Electron vars added) | Medium | Medium | 1 | Clean allow-listed environment for the indexer child (S) | [I]; Creo Agent is native, not Electron [V] |
| 15 | #26 Six parts per Creo session degrades on low-RAM PCs | Medium | Medium | 9 | Adaptive chunk size with the activity-based liveness change (M) | [I] |
| 16 | #9 Long paths / non-ASCII / UNC; output folder still inside the target folder | Medium | Medium | 10 | Scratch work area (M) | [V] partly fixed in 0.7.3 |
| 17 | #11 `config.pro` written into the user's folder, overwriting any existing one | Medium | Medium | 10 | Scratch work area (M) | [V] |
| 18 | #23 OEM-codepage script output garbles non-ASCII paths in the log | Medium | Low-Medium | 4 | UTF-8 script output (S) | [I] |
| 19 | #10 Shared fixed names (`C:\temp\pf_trails`, desktop name) collide across instances/users/runs | Low-Medium | Medium | 5 | Single-instance lock + unique per-run dirs/desktop; clean up only own files (S-M) | [I] |
| 20 | #24 Only versioned `.prt.N`/`.asm.N` files found; skip-list hard-coded in 3 places | Low-Medium | Medium | 6 | One shared indexing config; support unversioned files (S-M) | [I] |
| 21 | #27 Windows edition / PowerShell 5.1-only assumptions | Low-Medium | Low | 8 | Startup self-test (M) | [I] |

## Earmarked for the next build (chosen 2026-10-21)

| Finding | Scope to build |
|---|---|
| #25 Machines run different builds / unsigned | Put app, Windows and Creo versions in the diagnostics and show the version in the UI; then code signing + auto-update or a version gate (signing needs a company certificate from IT) |
| #2 Creo path/version hard-coded | Auto-discover Creo (registry / scan Program Files\PTC), pick and remember the newest, check the version before indexing |
| #5 GPU / driver / remote-session differences | Startup health gate (shared with #4): wait for Creo's UI to be idle before the trail, controlled graphics mode and startup panels using verified option names - needs experiments first |
| #15 Sleep / lock / remote disconnect | Keep the PC awake while indexing; warn on lock or remote disconnect |

### Status in 0.7.4 (built and snapshotted as v0.7.4, installer not built)
- Built: startup self-test (System check screen + `/api/selftest`); precompiled helper DLL (no run-time compile); #25 versions in the UI/System check/diagnostics; #2 Creo auto-discovery with verified-build preference; #15 keep-awake plus lock/remote notes; #5 only the detection half - the diagnostics and error message now say which startup phase Creo reached ("opened but never started the indexing trail").
- Not built: code signing and auto-update (#25: needs a certificate and an update feed); config-option experiments for #5 (graphics mode, startup web panels - option names unverified, and supervisor options in config.sup cannot be overridden by config.pro); relaunch (excluded on purpose).

Not earmarked (for reference): #1 is understood but not yet scheduled - see the signed-native-helper description.

Long-term: an in-process Pro/TOOLKIT exporter in the company add-in (rank 15, L, needs CAD/Toolkit ownership) would address #3, #4, #5 and #6 at the root.

### Status in 0.7.5 (built on 0.7.4; snapshot v0.7.5)
Finding: **a second Creo session never replays its startup trail.** Reproduced on the dev PC (another Creo session open -> the indexer's Creo opens to its home screen, trail never starts, 0 images; closing the other session -> works). Matches the failures on 3 colleagues' PCs and the dev PC's own failure on 10/13 (an interactive session was open). Mechanism unknown (PTC docs silent); a shared Creo Agent / name service is a suspect (the second session starts no agent of its own).
- Built: `Creo-Sessions.ps1`; `POST /api/index/preflight`; consent dialog in the app; `-CloseOtherCreo`.
  - PartFinder's own leftover indexing sessions (recognised by `pf_trails` / `creo_index_trails` trail path in the command line) are closed automatically.
  - Any other Creo session (including ones opened with "Open in Creo") is closed only after the user answers Yes; No stops indexing. The script refuses (exit 6) without consent.
  - Creo now runs inside a kill-on-close job object (helper DLL v2) and the app quit kills the whole server tree, so no invisible Creo is left running.
- Not built: running alongside an open Creo session (needs research into the shared agent / name service).
