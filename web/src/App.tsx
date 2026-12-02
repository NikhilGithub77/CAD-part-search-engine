import { useState, useRef, useEffect, useMemo } from "react";
import type { ReactNode } from "react";
import { searchParts, fileToBase64 } from "./api";
import type { CheckStatus, Match, OtherCreoSession, SearchContext, SystemCheck } from "./types";

// Displayed in the header so you can tell builds apart while testing.
const APP_VERSION = "0.7.5";

// Model used to score parts — Sonnet 5 is the accuracy/speed sweet spot for this
// visual task; speed is tuned with the effort slider below rather than by model.
const SEARCH_MODEL = "claude-sonnet-5";

// Reasoning effort for the scoring calls. Low is the tuned default for this
// visual task — fast, with accuracy that holds up in practice.
const SEARCH_EFFORT = "low" as const;

// ─── Types & helpers ──────────────────────────────────────────────────────────

type Tier = "H" | "M" | "L";
type PartType = "prt" | "asm" | "unknown";

interface Part {
  id: string;
  type: PartType;
  views: string[]; // screenshot URLs served by the backend
  fileNames: string[];
  // Present only for ranked search results (absent in browse mode):
  name?: string;
  confidence?: number;
  tier?: Tier;
}

interface BrowsePart {
  partNumber: string;
  type: PartType;
  images: { fileName: string; url: string }[];
}

const VIEW_NAMES = ["Isometric", "Front", "Right"];

const TIER_COLOR: Record<Tier, string> = {
  H: "var(--orange)",
  M: "var(--teal)",
  L: "var(--fg-dim)",
};
const TIER_LABEL: Record<Tier, string> = { H: "HIGH", M: "MED", L: "LOW" };

function tierFor(confidence: number): Tier {
  if (confidence >= 70) return "H";
  if (confidence >= 40) return "M";
  return "L";
}

function toPart(m: Match): Part {
  return {
    id: m.partNumber,
    type: m.type,
    name: m.name,
    confidence: m.confidence,
    tier: tierFor(m.confidence),
    views: m.images.map((i) => i.url),
    fileNames: m.images.map((i) => i.fileName),
  };
}

function browseToPart(b: BrowsePart): Part {
  return {
    id: b.partNumber,
    type: b.type,
    views: b.images.map((i) => i.url),
    fileNames: b.images.map((i) => i.fileName),
  };
}

interface StoredImage {
  name: string;
  mediaType: string;
  base64: string;
}
interface StoredBom {
  name: string;
  text: string;
}
interface ProductInfo {
  description: string;
  url: string;
  image: StoredImage | null;
  bom: StoredBom | null;
}
const EMPTY_INFO: ProductInfo = { description: "", url: "", image: null, bom: null };

// A starred part. `name` is the search-identified part name (blank if starred
// from browse); it's shown in the Favorites list and editable there.
interface Favorite {
  id: string;
  name: string;
}

interface IndexStatus {
  state: "none" | "partial" | "full";
  models: number;
  covered: number;
  missing: string[];
  screenshots: number;
}

async function buildContext(info: ProductInfo): Promise<SearchContext> {
  const ctx: SearchContext = {};
  if (info.description.trim()) ctx.productDescription = info.description.trim();
  if (info.url.trim()) ctx.websiteUrl = info.url.trim();
  if (info.image) {
    ctx.productImageBase64 = info.image.base64;
    ctx.productImageMediaType = info.image.mediaType;
  }
  if (info.bom) ctx.billOfMaterials = info.bom.text;
  return ctx;
}

// ─── Primitives ───────────────────────────────────────────────────────────────

function PanelTitle({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        padding: "16px 20px",
        borderBottom: "1px solid var(--border)",
        fontSize: 17,
        fontWeight: 700,
        color: "var(--fg)",
        letterSpacing: 0.1,
        flexShrink: 0,
      }}
    >
      {children}
    </div>
  );
}

function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        fontSize: 11,
        fontWeight: 600,
        letterSpacing: 0.8,
        textTransform: "uppercase",
        color: "var(--fg-dim)",
        marginBottom: 10,
      }}
    >
      {children}
    </div>
  );
}

function FieldLabel({ children }: { children: ReactNode }) {
  return (
    <div style={{ fontSize: 12, fontWeight: 500, color: "var(--fg-dim)", marginBottom: 7 }}>
      {children}
    </div>
  );
}

function TierDot({ t }: { t: Tier }) {
  return (
    <span
      style={{
        display: "inline-block",
        width: 9,
        height: 9,
        borderRadius: "50%",
        background: TIER_COLOR[t],
        boxShadow: `0 0 7px ${TIER_COLOR[t]}`,
        flexShrink: 0,
      }}
    />
  );
}

function TypeChip({ t }: { t: PartType }) {
  if (t === "unknown") return null;
  return (
    <span
      className="mono"
      style={{
        fontSize: 10,
        fontWeight: 600,
        letterSpacing: 0.5,
        padding: "2px 6px",
        borderRadius: 3,
        background: "var(--bg-active)",
        color: "var(--fg-dim)",
        flexShrink: 0,
      }}
    >
      {t.toUpperCase()}
    </span>
  );
}

function Star({ on, size = 16, onToggle }: { on: boolean; size?: number; onToggle: () => void }) {
  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      title={on ? "Remove favorite" : "Add favorite"}
      style={{
        background: "none",
        border: "none",
        padding: 4,
        cursor: "pointer",
        color: on ? "var(--orange)" : "var(--fg-faint)",
        fontSize: size,
        lineHeight: 1,
        flexShrink: 0,
      }}
    >
      {on ? "★" : "☆"}
    </button>
  );
}

// ─── Left panel: Assembly Indexing + Product Information + Favorites ───────────

// "open 5 min" / "open 3 h 10 min" / "open 2 d" for the other-Creo-sessions dialog
function ageText(m: number): string {
  if (m < 1) return "just now";
  if (m < 60) return `${m} min`;
  if (m < 1440) return `${Math.floor(m / 60)} h ${m % 60} min`;
  return `${Math.floor(m / 1440)} d`;
}

interface LogLine {
  id: string;
  text: string;
}

function LeftPanel({
  info,
  setInfo,
  onIndexed,
  onReset,
}: {
  info: ProductInfo;
  setInfo: (patch: Partial<ProductInfo>) => void;
  onIndexed: () => void;
  onReset: () => void;
}) {
  const [folder, setFolder] = useState("");
  const [status, setStatus] = useState<"idle" | "running" | "done" | "error">("idle");
  const [log, setLog] = useState<LogLine[]>([]);
  const [logOpen, setLogOpen] = useState(false); // closed by default; opens itself on an error
  const [errorMsg, setErrorMsg] = useState("");
  const [indexedCount, setIndexedCount] = useState(0);
  const [picking, setPicking] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [showCreo, setShowCreo] = useState(false); // troubleshooting: run Creo on the visible desktop
  // Other (non-PartFinder) Creo sessions found before indexing; non-null opens the consent dialog.
  const [otherCreo, setOtherCreo] = useState<OtherCreoSession[] | null>(null);
  const [checkingCreo, setCheckingCreo] = useState(false);
  const [pendingFolder, setPendingFolder] = useState("");
  const [pendingStatus, setPendingStatus] = useState<IndexStatus | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const esRef = useRef<EventSource | null>(null);
  const doneRef = useRef(false);
  const imgRef = useRef<HTMLInputElement>(null);
  const bomRef = useRef<HTMLInputElement>(null);

  const addLog = (text: string) => setLog((p) => [...p, { id: `${p.length}`, text }]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [log, logOpen]);

  // Progress is derived from the script output: the "To index" line gives the total,
  // and a part counts as done once its third view (_03) has been captured.
  const { progressTotal, progressDone } = useMemo(() => {
    let total: number | null = null;
    const done = new Set<string>();
    for (const l of log) {
      const t = l.text.match(/To index -> parts: (\d+), assemblies: (\d+)/);
      if (t) total = Number(t[1]) + Number(t[2]);
      const c = l.text.match(/captured (.+)_03\.png/i);
      if (c) done.add(c[1]);
    }
    return { progressTotal: total, progressDone: done.size };
  }, [log]);

  const hasLogError = status === "error" || log.some((l) => l.text.startsWith("[err]"));
  useEffect(() => {
    if (hasLogError) setLogOpen(true);
  }, [hasLogError]);
  useEffect(() => () => { esRef.current?.close(); }, []);

  // Show a folder's parts in browse mode. Used for a fully-indexed folder, and
  // also when the user stops or declines a (re)index — they still see whatever
  // screenshots exist, plus every part with no picture yet.
  const loadBrowse = (target: string, covered: number, note: string) => {
    esRef.current?.close();
    onReset();
    setFolder(target);
    setErrorMsg("");
    setIndexedCount(covered);
    setLog([{ id: "0", text: note }]);
    setStatus("done");
    onIndexed();
  };

  const selectFolder = async () => {
    if (status === "running" || picking) return;
    setPicking(true);
    try {
      const res = await fetch("/api/pick-folder", { method: "POST" });
      const data = (await res.json()) as { path?: string; cancelled?: boolean; error?: string };
      if (data.error) {
        setErrorMsg(data.error);
        setStatus("error");
      } else if (data.path) {
        const st = (await fetch(`/api/index/status?target=${encodeURIComponent(data.path)}`).then((r) =>
          r.json(),
        )) as IndexStatus;
        if (st.state === "full") {
          loadBrowse(data.path, st.covered, `Loaded existing index — ${st.covered} part${st.covered === 1 ? "" : "s"} with screenshots`);
        } else {
          setPendingFolder(data.path);
          setPendingStatus(st);
          setShowCreo(false);
          setConfirmOpen(true);
        }
      }
    } catch {
      setErrorMsg("Could not reach the backend to open the folder dialog.");
      setStatus("error");
    } finally {
      setPicking(false);
    }
  };

  const startIndexing = (target: string, closeOthers = false) => {
    onReset();
    esRef.current?.close();
    setFolder(target);
    setStatus("running");
    setErrorMsg("");
    setLog([]);
    setLogOpen(false);
    setIndexedCount(0);
    setStopping(false);
    doneRef.current = false;

    const es = new EventSource(`/api/index/stream?target=${encodeURIComponent(target)}${showCreo ? "&visible=1" : ""}${closeOthers ? "&closeOthers=1" : ""}`);
    esRef.current = es;
    es.onmessage = (e) => addLog(JSON.parse(e.data) as string);
    es.addEventListener("stopped", async (e) => {
      doneRef.current = true;
      const { message } = JSON.parse((e as MessageEvent).data) as { message: string };
      setStopping(false);
      es.close();
      // Keep the folder selected and show whatever was captured so far (plus
      // parts with no screenshot yet). Fetch coverage for the count.
      let covered = 0;
      try {
        const st = (await fetch(`/api/index/status?target=${encodeURIComponent(target)}`).then((r) => r.json())) as IndexStatus;
        covered = st.covered;
      } catch {
        /* ignore — browse still shows what loaded */
      }
      loadBrowse(target, covered, `${message || "Indexing stopped."} Showing ${covered} captured part${covered === 1 ? "" : "s"}.`);
    });
    es.addEventListener("done", (e) => {
      doneRef.current = true;
      const { count } = JSON.parse((e as MessageEvent).data) as { count: number };
      setIndexedCount(count);
      setStatus("done");
      onIndexed();
      es.close();
    });
    es.addEventListener("failed", (e) => {
      doneRef.current = true;
      const { message } = JSON.parse((e as MessageEvent).data) as { message: string };
      setErrorMsg(message);
      setStatus("error");
      es.close();
    });
    es.onerror = () => {
      if (doneRef.current) return;
      setErrorMsg("Lost connection to the indexing process.");
      setStatus("error");
      es.close();
    };
  };

  const stopIndexing = async () => {
    if (stopping) return;
    setStopping(true);
    addLog("Stopping… closing Creo (this can take a few seconds).");
    try {
      await fetch("/api/index/stop", { method: "POST" });
    } catch {
      /* backend will still tear down; the 'stopped' event resets the UI */
    }
  };

  // PartFinder's Creo cannot run while another Creo session is open. The backend first closes PartFinder's own
  // leftover sessions, then reports any others; if there are any, the user must agree before they are closed.
  const confirmStart = async () => {
    setConfirmOpen(false);
    setCheckingCreo(true);
    let others: OtherCreoSession[] = [];
    try {
      const r = await fetch("/api/index/preflight", { method: "POST" });
      if (r.ok) {
        const d = (await r.json()) as { others?: OtherCreoSession[] };
        others = Array.isArray(d.others) ? d.others : [];
      }
    } catch {
      /* if the check itself fails, the indexer repeats it and refuses safely rather than closing anything */
    }
    setCheckingCreo(false);
    if (others.length) {
      setOtherCreo(others);
      return;
    }
    startIndexing(pendingFolder);
  };

  const proceedCloseCreo = () => {
    setOtherCreo(null);
    startIndexing(pendingFolder, true);
  };

  // "No": stop here - nothing is closed and nothing is indexed.
  const cancelCloseCreo = () => {
    setOtherCreo(null);
    loadBrowse(
      pendingFolder,
      pendingStatus?.covered ?? 0,
      "Indexing cancelled — other Creo sessions were left open. Close them, or let PartFinder close them, to index.",
    );
    setLogOpen(true);
  };

  // Decline the (re)index but still open the folder for browsing — shows the
  // parts that already have screenshots, plus every other part with no picture.
  const declineIndex = () => {
    setConfirmOpen(false);
    const covered = pendingStatus?.covered ?? 0;
    loadBrowse(
      pendingFolder,
      covered,
      covered > 0
        ? `Showing ${covered} already-captured part${covered === 1 ? "" : "s"} — re-index skipped.`
        : "Showing all parts — none have screenshots yet.",
    );
  };

  const bomName = info.bom?.name ?? "";
  const partial = pendingStatus?.state === "partial";
  const missingCount = pendingStatus?.missing.length ?? 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <PanelTitle>Assembly Indexing</PanelTitle>

      <div style={{ padding: "18px 20px", display: "flex", flexDirection: "column", gap: 14, flexShrink: 0 }}>
        <div>
          <FieldLabel>Assembly Folder</FieldLabel>
          <input
            value={folder}
            readOnly
            placeholder="Folder"
            title="Use the button below to choose a folder"
            className="mono"
            style={{
              width: "100%",
              padding: "10px 13px",
              fontSize: 13,
              borderRadius: 5,
              background: "var(--bg-raised)",
              border: "1px solid var(--border)",
              color: "var(--fg)",
              opacity: status === "running" ? 0.55 : 1,
              cursor: "default",
            }}
          />
        </div>

        {checkingCreo && (
          <div className="mono" style={{ fontSize: 12, color: "var(--fg-dim)" }}>Checking for open Creo sessions…</div>
        )}

        {(status === "idle" || status === "error") && (
          <button
            onClick={selectFolder}
            disabled={picking}
            style={{
              padding: "11px",
              borderRadius: 5,
              fontSize: 14,
              fontWeight: 600,
              background: "var(--orange-dim)",
              border: "1px solid var(--orange-ring)",
              color: "var(--orange)",
              opacity: picking ? 0.6 : 1,
            }}
          >
            {picking ? "Opening dialog…" : status === "error" ? "Try Again" : "Select Folder"}
          </button>
        )}

        {status === "running" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <div style={{ display: "flex", gap: 6 }}>
                {[0, 1, 2].map((i) => (
                  <div
                    key={i}
                    className="pulse"
                    style={{ width: 8, height: 8, borderRadius: "50%", background: "var(--orange)", animationDelay: `${i * 0.18}s` }}
                  />
                ))}
              </div>
              <span className="mono" style={{ fontSize: 13, color: "var(--orange)" }}>
                {stopping ? "Stopping…" : "Indexing… Creo is running in the background"}
              </span>
            </div>
            <button
              onClick={stopIndexing}
              disabled={stopping}
              style={{
                padding: "9px",
                borderRadius: 5,
                fontSize: 13,
                fontWeight: 600,
                background: "transparent",
                border: "1px solid var(--red)",
                color: "var(--red)",
                opacity: stopping ? 0.6 : 1,
                cursor: stopping ? "default" : "pointer",
              }}
            >
              {stopping ? "Stopping…" : "Stop Indexing"}
            </button>
          </div>
        )}

        {status === "done" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="mono" style={{ fontSize: 13, color: "var(--green)" }}>
              {indexedCount === 0 ? "No screenshots yet" : `✓ ${indexedCount} screenshot${indexedCount === 1 ? "" : "s"} indexed`}
            </div>
            <button
              onClick={selectFolder}
              disabled={picking}
              style={{
                padding: "9px",
                borderRadius: 5,
                fontSize: 13,
                fontWeight: 600,
                background: "var(--bg-raised)",
                border: "1px solid var(--border)",
                color: "var(--fg-dim)",
              }}
            >
              {picking ? "Opening dialog…" : "Change Folder"}
            </button>
          </div>
        )}

        {status === "error" && errorMsg && (
          <div style={{ fontSize: 13, color: "var(--red)", lineHeight: 1.5 }}>{errorMsg}</div>
        )}
      </div>

      {status === "running" && (
        <div style={{ padding: "0 20px 14px", display: "flex", flexDirection: "column", gap: 6, flexShrink: 0 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
            <span style={{ fontSize: 13, color: "var(--fg-dim)", fontWeight: 500 }}>Progress</span>
            <span className="mono" style={{ fontSize: 12, color: "var(--fg-dim)" }}>
              {progressTotal ? `${Math.min(progressDone, progressTotal)} of ${progressTotal} parts · ${Math.min(100, Math.round((progressDone / progressTotal) * 100))}%` : "Preparing…"}
            </span>
          </div>
          <div style={{ height: 6, background: "var(--bg-active)", borderRadius: 3, overflow: "hidden" }}>
            <div
              className={progressTotal ? undefined : "pulse"}
              style={{
                height: 6,
                borderRadius: 3,
                width: progressTotal ? `${Math.min(100, (progressDone / progressTotal) * 100)}%` : "30%",
                background: "var(--orange)",
                transition: "width .4s ease",
              }}
            />
          </div>
        </div>
      )}

      {log.length > 0 && (
        <div style={{ padding: "0 20px 16px", display: "flex", flexDirection: "column", gap: 8, flexShrink: 0 }}>
          <button
            onClick={() => setLogOpen((o) => !o)}
            aria-expanded={logOpen}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: 0,
              background: "transparent",
              border: "none",
              color: hasLogError ? "var(--red)" : "var(--fg-dim)",
              fontSize: 12,
              fontWeight: 600,
              letterSpacing: 0.4,
              textTransform: "uppercase",
              cursor: "pointer",
              alignSelf: "flex-start",
            }}
          >
            <span style={{ display: "inline-block", width: 10 }}>{logOpen ? "▾" : "▸"}</span>
            Agent Log{hasLogError ? " · error" : ""}
          </button>
          {logOpen && (
            <div
              ref={logRef}
              style={{
                background: "#111",
                borderRadius: 5,
                border: "1px solid var(--border)",
                padding: "8px 14px",
                overflowY: "auto",
                maxHeight: 120,
              }}
            >
              {log.map((l) => (
                <div
                  key={l.id}
                  className="log-in mono"
                  style={{
                    fontSize: 12,
                    color: l.text.startsWith("[err]") ? "var(--red)" : "var(--fg-dim)",
                    lineHeight: 1.9,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                  }}
                >
                  {l.text}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div style={{ borderTop: "1px solid var(--border)", flexShrink: 0 }} />

      <PanelTitle>
        Product Information{" "}
        <span style={{ fontSize: 13, fontWeight: 400, color: "var(--fg-dim)" }}>(Optional)</span>
      </PanelTitle>

      <div style={{ flex: 1, overflowY: "auto", padding: "18px 20px", display: "flex", flexDirection: "column", gap: 14 }}>
        <div>
          <FieldLabel>Product Image</FieldLabel>
            {info.image ? (
              <div>
                <div style={{ position: "relative", width: 92 }}>
                  <img
                    src={`data:${info.image.mediaType};base64,${info.image.base64}`}
                    alt={info.image.name}
                    onClick={() => imgRef.current?.click()}
                    title="Click to replace"
                    style={{
                      width: 92,
                      height: 92,
                      objectFit: "cover",
                      borderRadius: 5,
                      border: "1px solid var(--teal-ring)",
                      cursor: "pointer",
                      display: "block",
                    }}
                  />
                  <button
                    onClick={() => setInfo({ image: null })}
                    title="Remove image"
                    style={{
                      position: "absolute",
                      top: 4,
                      right: 4,
                      width: 20,
                      height: 20,
                      borderRadius: "50%",
                      background: "rgba(0,0,0,.7)",
                      border: "none",
                      color: "#fff",
                      cursor: "pointer",
                      fontSize: 13,
                      lineHeight: 1,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      padding: 0,
                    }}
                  >
                    ×
                  </button>
                </div>
                <div
                  className="mono"
                  style={{
                    fontSize: 11,
                    color: "var(--teal)",
                    marginTop: 4,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {info.image.name}
                </div>
              </div>
            ) : (
              <button
                onClick={() => imgRef.current?.click()}
                style={{
                  width: "100%",
                  padding: "10px 12px",
                  borderRadius: 5,
                  fontSize: 13,
                  textAlign: "left",
                  background: "var(--bg-raised)",
                  border: "1px solid var(--border)",
                  color: "var(--fg-dim)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                + Upload image
              </button>
            )}
            <input
              ref={imgRef}
              type="file"
              accept="image/*"
              style={{ display: "none" }}
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (!f) return;
                const { base64, mediaType } = await fileToBase64(f);
                setInfo({ image: { name: f.name, mediaType, base64 } });
              }}
            />
          </div>
          <div>
            <FieldLabel>Bill of Materials</FieldLabel>
            <button
              onClick={() => bomRef.current?.click()}
              style={{
                width: "100%",
                padding: "10px 12px",
                borderRadius: 5,
                fontSize: 13,
                textAlign: "left",
                background: bomName ? "var(--teal-dim)" : "var(--bg-raised)",
                border: `1px solid ${bomName ? "var(--teal-ring)" : "var(--border)"}`,
                color: bomName ? "var(--teal)" : "var(--fg-dim)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {bomName || "+ Upload BOM"}
            </button>
            <input
              ref={bomRef}
              type="file"
              style={{ display: "none" }}
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (!f) return;
                const text = await f.text();
                setInfo({ bom: { name: f.name, text } });
              }}
            />
        </div>

        <div>
          <FieldLabel>Product Description</FieldLabel>
          <input
            value={info.description}
            onChange={(e) => setInfo({ description: e.target.value })}
            placeholder="e.g. handheld automated spray bottle, HX150"
            style={{
              width: "100%",
              padding: "10px 12px",
              borderRadius: 5,
              fontSize: 14,
              background: "var(--bg-raised)",
              border: "1px solid var(--border)",
              color: "var(--fg)",
            }}
          />
        </div>

        <div>
          <FieldLabel>Product URL</FieldLabel>
          <input
            value={info.url}
            onChange={(e) => setInfo({ url: e.target.value })}
            placeholder="https://sharkninja.com/products/…"
            className="mono"
            style={{
              width: "100%",
              padding: "10px 12px",
              borderRadius: 5,
              fontSize: 13,
              background: "var(--bg-raised)",
              border: "1px solid var(--border)",
              color: "var(--fg)",
            }}
          />
        </div>
      </div>

      {otherCreo && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,.6)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 60,
          }}
        >
          <div
            style={{
              width: 460,
              background: "var(--bg-panel)",
              border: "1px solid var(--border-mid)",
              borderRadius: 8,
              padding: "22px 24px",
              boxShadow: "0 10px 40px rgba(0,0,0,.5)",
            }}
          >
            <div style={{ fontSize: 16, fontWeight: 700, color: "var(--fg)", marginBottom: 10 }}>
              Other Creo sessions are open
            </div>
            <div style={{ fontSize: 14, color: "var(--fg-dim)", lineHeight: 1.55, marginBottom: 12 }}>
              PartFinder uses its own Creo session to capture screenshots, and it cannot run while other Creo
              sessions are open on this PC. To continue, PartFinder will{" "}
              <b style={{ color: "var(--fg)" }}>force-close all other Creo sessions</b>. Any unsaved work in them
              will be lost.
            </div>
            <div
              style={{
                background: "#111",
                border: "1px solid var(--border)",
                borderRadius: 5,
                padding: "8px 12px",
                marginBottom: 16,
                maxHeight: 130,
                overflowY: "auto",
              }}
            >
              {otherCreo.map((s, i) => (
                <div key={`${s.pid}-${i}`} className="mono" style={{ fontSize: 12, color: "var(--fg-dim)", lineHeight: 1.8 }}>
                  • {s.name}
                  {s.openedFromPartFinder ? " (opened from PartFinder)" : ""} — open {ageText(s.ageMinutes)}
                </div>
              ))}
            </div>
            <div style={{ fontSize: 14, color: "var(--fg)", marginBottom: 18 }}>
              Do you want to close {otherCreo.length === 1 ? "it" : "them"} and start indexing?
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
              <button
                onClick={cancelCloseCreo}
                style={{
                  padding: "9px 16px",
                  borderRadius: 5,
                  fontSize: 14,
                  background: "var(--bg-raised)",
                  border: "1px solid var(--border)",
                  color: "var(--fg-dim)",
                }}
              >
                No — don't index
              </button>
              <button
                onClick={proceedCloseCreo}
                style={{
                  padding: "9px 16px",
                  borderRadius: 5,
                  fontSize: 14,
                  fontWeight: 700,
                  background: "var(--orange)",
                  color: "#111",
                  border: "none",
                }}
              >
                Yes — close Creo and index
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmOpen && (
        <div
          onClick={() => setConfirmOpen(false)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,.6)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 50,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: 420,
              background: "var(--bg-panel)",
              border: "1px solid var(--border-mid)",
              borderRadius: 8,
              padding: "22px 24px",
              boxShadow: "0 10px 40px rgba(0,0,0,.5)",
            }}
          >
            <div style={{ fontSize: 16, fontWeight: 700, color: "var(--fg)", marginBottom: 10 }}>
              {partial ? "Finish indexing this folder?" : "Start indexing?"}
            </div>
            <div style={{ fontSize: 14, color: "var(--fg-dim)", lineHeight: 1.55, marginBottom: 14 }}>
              {partial ? (
                <>
                  This folder is partially indexed — {pendingStatus?.covered} of {pendingStatus?.models} parts
                  already have a screenshot. Re-indexing opens Creo for only the {missingCount} missing
                  part{missingCount === 1 ? "" : "s"}. It runs in the background on a hidden desktop — you can keep using your computer, and you can stop it at any time.
                </>
              ) : (
                <>
                  Creo will capture all {pendingStatus?.models ?? 0}{" "}
                  part{(pendingStatus?.models ?? 0) === 1 ? "" : "s"} in the background on a hidden desktop — this can take a while, but you can keep using your computer. You can stop it at any time.
                </>
              )}
              {status === "done" && " This replaces the current index."}
            </div>
            <div
              className="mono"
              style={{ fontSize: 12, color: "var(--fg-faint)", marginBottom: 14, wordBreak: "break-all" }}
            >
              {pendingFolder}
            </div>
            <label
              style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: 13, color: "var(--fg-dim)", lineHeight: 1.45, marginBottom: 20, cursor: "pointer" }}
            >
              <input
                type="checkbox"
                checked={showCreo}
                onChange={(e) => setShowCreo(e.target.checked)}
                style={{ marginTop: 2 }}
              />
              <span>
                Show Creo on screen <span style={{ color: "var(--fg-faint)" }}>(troubleshooting — use if indexing gets stuck)</span>
              </span>
            </label>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
              <button
                onClick={declineIndex}
                title="Open the folder without indexing — shows parts that already have screenshots"
                style={{
                  padding: "9px 16px",
                  borderRadius: 5,
                  fontSize: 14,
                  background: "var(--bg-raised)",
                  border: "1px solid var(--border)",
                  color: "var(--fg-dim)",
                }}
              >
                Browse without indexing
              </button>
              <button
                onClick={confirmStart}
                style={{
                  padding: "9px 16px",
                  borderRadius: 5,
                  fontSize: 14,
                  fontWeight: 700,
                  background: "var(--orange)",
                  color: "#111",
                  border: "none",
                }}
              >
                {partial ? "Index missing parts" : "Start indexing"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Center: Part Search + browse list ────────────────────────────────────────

// Independent on/off toggle for a file type (.prt / .asm). Both on (or both
// off) shows everything; exactly one on filters to that type.
function FileTypeToggle({ label, on, onClick }: { label: string; on: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="mono"
      title={on ? `Showing ${label} files — click to hide` : `Hidden — click to show ${label} files`}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 5,
        padding: "5px 10px",
        borderRadius: 5,
        fontSize: 12,
        fontWeight: 600,
        background: on ? "var(--orange-dim)" : "var(--bg-raised)",
        border: `1px solid ${on ? "var(--orange-ring)" : "var(--border)"}`,
        color: on ? "var(--orange)" : "var(--fg-faint)",
        cursor: "pointer",
      }}
    >
      <span style={{ width: 9, display: "inline-block", textAlign: "center" }}>{on ? "✓" : ""}</span>
      {label}
    </button>
  );
}

function SearchPanel({
  indexed,
  info,
  parts,
  favorites,
  onSelect,
  onToggleFavorite,
  onRenameFavorite,
  selected,
}: {
  indexed: boolean;
  info: ProductInfo;
  parts: Part[];
  favorites: Favorite[];
  onSelect: (p: Part | null) => void;
  onToggleFavorite: (id: string, name?: string) => void;
  onRenameFavorite: (id: string, name: string) => void;
  selected: Part | null;
}) {
  const [query, setQuery] = useState("");
  const [thinking, setThinking] = useState(false);
  const [results, setResults] = useState<Part[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showPrt, setShowPrt] = useState(true);
  const [showAsm, setShowAsm] = useState(true);
  const [reversed, setReversed] = useState(false);
  const [elapsed, setElapsed] = useState<number | null>(null);
  const [editingFav, setEditingFav] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  // Search scope: which file types the query is run against. Neither or both
  // checked = search everything (see backend).
  const [searchPrt, setSearchPrt] = useState(true);
  const [searchAsm, setSearchAsm] = useState(true);
  // "Resolution": how many screenshots per part to send to the model (1–3),
  // capped by how many the index actually has.
  const [resolution, setResolution] = useState(3);
  const queryRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Max screenshots available per part in this index (1–3); the slider can't
  // exceed it. effViews is what we actually send.
  const availViews = parts.length ? Math.min(3, Math.max(1, ...parts.map((p) => p.views.length))) : 3;
  const effViews = Math.min(resolution, availViews);

  // Grow the textarea with its content, up to a cap (then it scrolls).
  const autoResize = () => {
    const el = queryRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  };

  const submit = async () => {
    if (!query.trim() || !indexed || thinking) return;
    setThinking(true);
    setResults(null);
    setError(null);
    setElapsed(null);
    onSelect(null);
    const started = performance.now();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const ctx = await buildContext(info);
      const types: ("prt" | "asm")[] = [];
      if (searchPrt) types.push("prt");
      if (searchAsm) types.push("asm");
      const res = await searchParts(
        query.trim(),
        ctx,
        types,
        effViews,
        SEARCH_MODEL,
        SEARCH_EFFORT,
        controller.signal,
      );
      const ranked = res.matches.map(toPart);
      setResults(ranked);
      setElapsed((performance.now() - started) / 1000);
      onSelect(ranked[0] ?? null);
    } catch (err) {
      // Aborted by the user → stay in browse view, no error.
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : "Search failed.");
      }
    } finally {
      abortRef.current = null;
      setThinking(false);
    }
  };

  const cancelSearch = () => {
    abortRef.current?.abort();
  };

  const clearSearch = () => {
    abortRef.current?.abort();
    setQuery("");
    setResults(null);
    setError(null);
    setElapsed(null);
    onSelect(null);
    if (queryRef.current) queryRef.current.style.height = ""; // back to ~3 lines
  };

  const isBrowse = results === null;
  const source = results ?? parts;
  // .prt / .asm toggles: both on (or both off) → show everything; exactly one on
  // → filter to that type.
  const shown = source.filter((p) => {
    if (showPrt && showAsm) return true;
    if (showPrt) return p.type === "prt";
    if (showAsm) return p.type === "asm";
    return true;
  });
  // Default order is highest-first for ranked results / ascending part number
  // for browse; the arrow reverses it.
  const ordered = reversed ? [...shown].reverse() : shown;
  const byId = new Map(parts.map((p) => [p.id, p]));
  const isFav = (id: string) => favorites.some((f) => f.id === id);

  // Arrow keys move the selection through the visible list — but not while the
  // user is typing in the search box or editing a favorite name.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable)) return;
      if (!ordered.length) return;
      e.preventDefault();
      const idx = ordered.findIndex((p) => p.id === selected?.id);
      const delta = e.key === "ArrowDown" ? 1 : -1;
      const next =
        idx < 0 ? (delta > 0 ? 0 : ordered.length - 1) : Math.max(0, Math.min(ordered.length - 1, idx + delta));
      onSelect(ordered[next]);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ordered, selected, onSelect]);

  // Keep the selected row scrolled into view (so arrow-key nav follows).
  useEffect(() => {
    if (!selected || !listRef.current) return;
    const row = listRef.current.querySelector(`[data-part-id="${CSS.escape(selected.id)}"]`);
    (row as HTMLElement | null)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  // Abort any in-flight search if the panel unmounts (e.g. folder switch).
  useEffect(() => () => abortRef.current?.abort(), []);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <PanelTitle>Part Search</PanelTitle>

      <div style={{ padding: "18px 20px", borderBottom: "1px solid var(--border)", flexShrink: 0 }}>
        <div style={{ position: "relative" }}>
          <textarea
            ref={queryRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              autoResize();
            }}
            onKeyDown={(e) => {
              // Enter searches; Shift+Enter inserts a newline.
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            placeholder={indexed ? "Describe the part" : "Index a folder first"}
            disabled={!indexed || thinking}
            style={{
              width: "100%",
              minHeight: 84, // exactly 3 lines (3 × 20px + 22px padding + 2px border)
              maxHeight: 200,
              padding: "11px 34px 11px 14px",
              borderRadius: 5,
              fontSize: 14,
              lineHeight: "20px",
              fontFamily: "inherit",
              resize: "none",
              overflowY: "auto",
              display: "block",
              background: "var(--bg-raised)",
              border: `1px solid ${query && indexed ? "var(--orange-ring)" : "var(--border)"}`,
              color: indexed ? "var(--fg)" : "var(--fg-faint)",
              transition: "border-color .15s",
            }}
          />
          {(query || results) && (
            <button
              onClick={clearSearch}
              title="Clear search — show all parts"
              style={{
                position: "absolute",
                right: 6,
                top: 8,
                background: "none",
                border: "none",
                color: "var(--fg-faint)",
                cursor: "pointer",
                fontSize: 18,
                lineHeight: 1,
                padding: "2px 6px",
              }}
            >
              ×
            </button>
          )}
        </div>
        {/* Images-per-part slider (left) horizontally aligned with the search-scope
            checkboxes (right), on one row above the button. */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginTop: 10 }}>
          <div
            style={{ display: "flex", alignItems: "center", gap: 8 }}
            title="Screenshots per part sent to the model — fewer is faster"
          >
            <span style={{ fontSize: 12, color: indexed ? "var(--fg-dim)" : "var(--fg-faint)" }}>Images per part</span>
            <input
              type="range"
              min={1}
              max={availViews}
              step={1}
              value={effViews}
              disabled={!indexed || thinking || availViews <= 1}
              onChange={(e) => setResolution(Number(e.target.value))}
              style={{ width: 64, accentColor: "var(--orange)" }}
            />
            <span className="mono" style={{ fontSize: 12, color: "var(--fg)", width: 10, textAlign: "right" }}>
              {effViews}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: indexed ? "var(--fg-dim)" : "var(--fg-faint)", cursor: indexed ? "pointer" : "default", userSelect: "none" }}>
              <input type="checkbox" checked={searchPrt} disabled={!indexed || thinking} onChange={(e) => setSearchPrt(e.target.checked)} style={{ accentColor: "var(--orange)" }} />
              Parts
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: indexed ? "var(--fg-dim)" : "var(--fg-faint)", cursor: indexed ? "pointer" : "default", userSelect: "none" }}>
              <input type="checkbox" checked={searchAsm} disabled={!indexed || thinking} onChange={(e) => setSearchAsm(e.target.checked)} style={{ accentColor: "var(--orange)" }} />
              Assemblies
            </label>
          </div>
        </div>
        {/* Search button (left) + elapsed time (right, below the checkboxes). */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginTop: 10 }}>
          <button
            onClick={thinking ? cancelSearch : submit}
            disabled={thinking ? false : !query.trim() || !indexed}
            style={{
              padding: "10px 22px",
              borderRadius: 5,
              fontSize: 14,
              fontWeight: 700,
              background: thinking ? "var(--bg-raised)" : query && indexed ? "var(--orange)" : "var(--bg-raised)",
              color: thinking ? "var(--red)" : query && indexed ? "#111" : "var(--fg-faint)",
              border: `1px solid ${thinking ? "var(--red)" : "var(--border)"}`,
              transition: "all .15s",
              letterSpacing: 0.2,
              cursor: thinking || (query && indexed) ? "pointer" : "default",
            }}
          >
            {thinking ? "Cancel" : "Search"}
          </button>
          <div style={{ fontSize: 11, color: "var(--fg-dim)", height: 13, lineHeight: "13px", textAlign: "right" }}>
            {thinking ? "Searching…" : elapsed != null ? `Found in ${elapsed.toFixed(1)} seconds` : ""}
          </div>
        </div>
      </div>

      {indexed && !thinking && (
        <div
          style={{
            padding: "12px 20px",
            borderBottom: "1px solid var(--border)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <FileTypeToggle label=".prt" on={showPrt} onClick={() => setShowPrt((v) => !v)} />
            <FileTypeToggle label=".asm" on={showAsm} onClick={() => setShowAsm((v) => !v)} />
            <button
              onClick={() => setReversed((r) => !r)}
              title={reversed ? "Order: lowest → highest" : "Order: highest → lowest"}
              style={{
                padding: "5px 9px",
                borderRadius: 5,
                fontSize: 13,
                lineHeight: 1,
                background: "var(--bg-raised)",
                border: "1px solid var(--border)",
                color: "var(--fg-dim)",
                cursor: "pointer",
              }}
            >
              {reversed ? "↑" : "↓"}
            </button>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{ fontSize: 12, color: "var(--fg-faint)" }}>
              {isBrowse ? `${shown.length} parts` : `${shown.length} matches`}
            </span>
            {!isBrowse && (
              <button
                onClick={() => {
                  setResults(null);
                  onSelect(null);
                }}
                style={{
                  fontSize: 12,
                  color: "var(--orange)",
                  background: "none",
                  border: "none",
                  cursor: "pointer",
                  padding: 0,
                }}
              >
                Show all
              </button>
            )}
          </div>
        </div>
      )}

      <div ref={listRef} style={{ flex: 1, overflowY: "auto" }}>
        {thinking && (
          <div style={{ padding: "52px 20px", display: "flex", flexDirection: "column", alignItems: "center", gap: 16 }}>
            <div style={{ display: "flex", gap: 8 }}>
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="pulse"
                  style={{ width: 9, height: 9, borderRadius: "50%", background: "var(--orange)", animationDelay: `${i * 0.18}s` }}
                />
              ))}
            </div>
            <span className="mono" style={{ fontSize: 13, color: "var(--fg-dim)" }}>
              Ranking parts…
            </span>
          </div>
        )}

        {error && !thinking && (
          <div style={{ margin: "20px", padding: "14px", borderRadius: 6, background: "rgba(248,113,113,.08)", border: "1px solid rgba(248,113,113,.3)", color: "var(--red)", fontSize: 13 }}>
            {error}
          </div>
        )}

        {!thinking && !error &&
          ordered.map((p) => (
            <button
              key={p.id}
              data-part-id={p.id}
              onClick={() => onSelect(p)}
              style={{
                width: "100%",
                padding: "12px 16px 12px 12px",
                display: "flex",
                alignItems: "center",
                gap: 10,
                background: selected?.id === p.id ? "var(--bg-active)" : "transparent",
                borderBottom: "1px solid var(--border)",
                borderLeft: `3px solid ${selected?.id === p.id ? "var(--orange)" : "transparent"}`,
                textAlign: "left",
                transition: "background .1s",
              }}
            >
              <Star on={isFav(p.id)} onToggle={() => onToggleFavorite(p.id, p.name ?? "")} />
              {!isBrowse && (
                <span className="mono" style={{ fontSize: 12, color: "var(--fg-faint)", width: 16, textAlign: "right", flexShrink: 0 }}>
                  {(results ? results.indexOf(p) : 0) + 1}
                </span>
              )}
              {p.tier && <TierDot t={p.tier} />}
              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  className="mono"
                  style={{ fontSize: 15, fontWeight: 600, marginBottom: p.name ? 3 : 0, color: selected?.id === p.id ? "var(--orange)" : "var(--fg)" }}
                >
                  {p.id}
                </div>
                {p.name && (
                  <div style={{ fontSize: 13, color: "var(--fg-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {p.name}
                  </div>
                )}
              </div>
              <TypeChip t={p.type} />
              {p.confidence != null && p.tier && (
                <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 3, flexShrink: 0 }}>
                  <span className="mono" style={{ fontSize: 15, fontWeight: 700, color: TIER_COLOR[p.tier] }}>
                    {p.confidence}%
                  </span>
                  <span className="mono" style={{ fontSize: 11, color: "var(--fg-faint)" }}>
                    {TIER_LABEL[p.tier]}
                  </span>
                </div>
              )}
            </button>
          ))}

        {!thinking && !error && shown.length === 0 && (
          <div style={{ padding: "60px 20px", color: "var(--fg-faint)", fontSize: 14, textAlign: "center" }}>
            {!indexed
              ? "Index an assembly folder first"
              : source.length === 0
                ? "No parts in this folder"
                : "No parts match the .prt / .asm filter"}
          </div>
        )}
      </div>

      {/* Favorites — pinned at the bottom of the search pane. */}
      <div style={{ borderTop: "1px solid var(--border)", flexShrink: 0 }} />
      <div style={{ padding: "12px 20px 6px", flexShrink: 0 }}>
        <SectionLabel>Favorites{favorites.length ? ` (${favorites.length})` : ""}</SectionLabel>
      </div>
      <div style={{ flexShrink: 0, maxHeight: 160, overflowY: "auto", padding: "0 20px 14px" }}>
        {favorites.length === 0 ? (
          <div style={{ fontSize: 13, color: "var(--fg-faint)", lineHeight: 1.5 }}>
            No favorites yet — tap the ☆ on a part to save it.
          </div>
        ) : (
          favorites.map((fav) => {
            const p = byId.get(fav.id);
            const editing = editingFav === fav.id;
            const commit = () => {
              onRenameFavorite(fav.id, editValue.trim());
              setEditingFav(null);
            };
            return (
              <div key={fav.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "5px 0" }}>
                <Star on onToggle={() => onToggleFavorite(fav.id)} />
                <span
                  className="mono"
                  onClick={() => p && onSelect(p)}
                  title={p ? "Open this part" : undefined}
                  style={{ fontSize: 13, color: "var(--fg)", flexShrink: 0, cursor: p ? "pointer" : "default" }}
                >
                  {fav.id}
                </span>
                {editing ? (
                  <input
                    autoFocus
                    value={editValue}
                    onChange={(e) => setEditValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") commit();
                      else if (e.key === "Escape") setEditingFav(null);
                    }}
                    onBlur={commit}
                    placeholder="Name this part"
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 13,
                      padding: "3px 6px",
                      borderRadius: 4,
                      background: "var(--bg-raised)",
                      border: "1px solid var(--orange-ring)",
                      color: "var(--fg)",
                    }}
                  />
                ) : (
                  <span
                    onClick={() => {
                      setEditValue(fav.name);
                      setEditingFav(fav.id);
                    }}
                    title="Click to edit the name"
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 13,
                      color: fav.name ? "var(--fg-dim)" : "var(--fg-faint)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      cursor: "text",
                      fontStyle: fav.name ? "normal" : "italic",
                    }}
                  >
                    {fav.name || "Name this part…"}
                  </span>
                )}
                {p && <TypeChip t={p.type} />}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

// ─── Right: Part Detail ───────────────────────────────────────────────────────

function DetailPanel({
  part,
  favorites,
  onToggleFavorite,
}: {
  part: Part | null;
  favorites: Favorite[];
  onToggleFavorite: (id: string, name?: string) => void;
}) {
  const [view, setView] = useState(0);
  const [copied, setCopied] = useState(false);
  const [opening, setOpening] = useState(false);
  const [openErr, setOpenErr] = useState<string | null>(null);

  useEffect(() => {
    setView(0);
    setCopied(false);
    setOpening(false);
    setOpenErr(null);
  }, [part?.id]);

  if (!part)
    return (
      <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", flexDirection: "column", gap: 14 }}>
        <div style={{ fontSize: 48, opacity: 0.12 }}>⬡</div>
        <span style={{ fontSize: 15, color: "var(--fg-faint)" }}>Select a part to inspect</span>
      </div>
    );

  const tier = part.tier;
  const tc = tier ? TIER_COLOR[tier] : "var(--fg-dim)";
  const hasViews = part.views.length > 0;
  const viewName = VIEW_NAMES[view] ?? `View ${view + 1}`;

  const copyNumber = async () => {
    try {
      await navigator.clipboard?.writeText(part.id);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard unavailable */
    }
  };

  const openInCreo = async () => {
    setOpening(true);
    setOpenErr(null);
    try {
      const res = await fetch("/api/open-creo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ partNumber: part.id }),
      });
      if (!res.ok) {
        const b = (await res.json().catch(() => ({}))) as { error?: string };
        setOpenErr(b.error ?? "Could not open in Creo.");
      }
    } catch {
      setOpenErr("Could not reach the backend.");
    } finally {
      setOpening(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <PanelTitle>Part Detail</PanelTitle>

      <div style={{ position: "relative", flexShrink: 0 }}>
        <div style={{ height: 340, background: "var(--bg-panel)", overflow: "hidden" }}>
          {hasViews ? (
            <img
              src={part.views[view]}
              alt={`${part.id} — ${viewName}`}
              style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
            />
          ) : (
            <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--fg-faint)", fontSize: 14 }}>
              No screenshot on file for this part
            </div>
          )}
        </div>
        {hasViews && (
          <div style={{ position: "absolute", bottom: 16, left: 18 }}>
            <span className="mono" style={{ fontSize: 12, padding: "5px 10px", borderRadius: 4, background: "rgba(0,0,0,.78)", color: "var(--fg-dim)", border: "1px solid var(--border)" }}>
              {viewName.toUpperCase()} VIEW
            </span>
          </div>
        )}
      </div>

      {hasViews && (
        <div style={{ display: "flex", gap: 10, padding: "12px 18px", borderBottom: "1px solid var(--border)", alignItems: "center", flexShrink: 0 }}>
          <span style={{ fontSize: 13, color: "var(--fg-dim)", fontWeight: 500, marginRight: 4 }}>Views</span>
          {part.views.map((src, i) => (
            <button
              key={i}
              onClick={() => setView(i)}
              style={{
                width: 96,
                height: 66,
                borderRadius: 4,
                overflow: "hidden",
                padding: 0,
                border: `2px solid ${view === i ? "var(--orange)" : "var(--border)"}`,
                opacity: view === i ? 1 : 0.45,
                transition: "opacity .12s, border-color .12s",
                flexShrink: 0,
              }}
            >
              <img src={src} alt={VIEW_NAMES[i] ?? `View ${i + 1}`} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
            </button>
          ))}
          <span className="mono" style={{ fontSize: 12, color: "var(--fg-faint)", marginLeft: "auto" }}>
            {part.fileNames[view] ?? ""}
          </span>
        </div>
      )}

      <div style={{ flex: 1, overflowY: "auto", padding: "18px 20px", display: "flex", flexDirection: "column", gap: 18 }}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
            <span className="mono" style={{ fontSize: 26, fontWeight: 700, color: "var(--orange)", letterSpacing: 0.4 }}>
              {part.id}
            </span>
            <TypeChip t={part.type} />
            <div style={{ marginLeft: "auto" }}>
              <Star on={favorites.some((f) => f.id === part.id)} size={22} onToggle={() => onToggleFavorite(part.id, part.name ?? "")} />
            </div>
          </div>
          {part.name && <div style={{ fontSize: 18, color: "var(--fg)", fontWeight: 500 }}>{part.name}</div>}
        </div>

        {part.confidence != null && tier && (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8 }}>
              <span style={{ fontSize: 14, color: "var(--fg-dim)", fontWeight: 500 }}>Confidence</span>
              <span className="mono" style={{ fontSize: 14, color: tc, fontWeight: 700 }}>
                {part.confidence}% — {TIER_LABEL[tier]}
              </span>
            </div>
            <div style={{ height: 5, background: "var(--bg-active)", borderRadius: 3 }}>
              <div style={{ height: 5, borderRadius: 3, width: `${part.confidence}%`, background: tc, boxShadow: `0 0 8px ${tc}55`, transition: "width .4s ease" }} />
            </div>
          </div>
        )}

        <div style={{ display: "flex", gap: 10 }}>
          <button
            onClick={openInCreo}
            disabled={opening}
            title="Open this part in Creo"
            style={{
              flex: 1,
              padding: "13px",
              borderRadius: 5,
              fontSize: 15,
              fontWeight: 700,
              background: "var(--orange)",
              color: "#111",
              border: "none",
              opacity: opening ? 0.7 : 1,
              cursor: opening ? "default" : "pointer",
            }}
          >
            {opening ? "Opening…" : "Open in Creo"}
          </button>
          <button
            onClick={copyNumber}
            style={{ padding: "13px 18px", borderRadius: 5, fontSize: 14, background: "var(--bg-raised)", border: "1px solid var(--border)", color: "var(--fg-dim)" }}
          >
            {copied ? "Copied ✓" : "Copy #"}
          </button>
        </div>
        {openErr && <div style={{ fontSize: 13, color: "var(--red)", lineHeight: 1.5 }}>{openErr}</div>}
      </div>
    </div>
  );
}

// ─── Root ─────────────────────────────────────────────────────────────────────

// ─── API-key gate ─────────────────────────────────────────────────────────────
// Shown over everything when the backend reports no key configured, so the user
// sets it from the UI instead of editing a file.

function KeyGate({
  mode = "gate",
  onSaved,
  onClose,
}: {
  mode?: "gate" | "settings";
  onSaved: () => void;
  onClose?: () => void;
}) {
  const [key, setKey] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isSettings = mode === "settings";

  const submit = async () => {
    const k = key.trim();
    if (!k || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/config/key", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: k }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(data.error ?? "Could not save the key.");
        setBusy(false);
        return;
      }
      onSaved();
    } catch {
      setError("Could not reach the server. Is the backend running?");
      setBusy(false);
    }
  };

  const disabled = busy || !key.trim();
  return (
    <div
      onClick={isSettings ? onClose : undefined}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,.72)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 100,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 470,
          background: "var(--bg-panel)",
          border: "1px solid var(--border-mid)",
          borderRadius: 8,
          padding: "26px 28px",
          boxShadow: "0 10px 40px rgba(0,0,0,.55)",
        }}
      >
        <div style={{ fontSize: 18, fontWeight: 700, color: "var(--fg)", marginBottom: 10 }}>
          {isSettings ? "Update API key" : "Enter your API key"}
        </div>
        <div style={{ fontSize: 14, color: "var(--fg-dim)", lineHeight: 1.55, marginBottom: 18 }}>
          {isSettings ? (
            <>
              Paste a new SharkNinja AI-gateway key to replace the one currently in use. It's stored
              on this machine only.
            </>
          ) : (
            <>
              PartFinder needs your SharkNinja AI-gateway key to identify parts. Paste your{" "}
              <span className="mono" style={{ color: "var(--fg)" }}>sn_live_…</span> key below — it's
              stored on this machine only, and you won't be asked again.
            </>
          )}
        </div>
        <input
          type={show ? "text" : "password"}
          className="mono"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
          placeholder="sn_live_…"
          autoFocus
          spellCheck={false}
          style={{
            width: "100%",
            boxSizing: "border-box",
            padding: "11px 12px",
            fontSize: 14,
            borderRadius: 5,
            background: "var(--bg)",
            border: "1px solid var(--border-mid)",
            color: "var(--fg)",
          }}
        />
        <label
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
            marginTop: 10,
            fontSize: 13,
            color: "var(--fg-dim)",
            cursor: "pointer",
            width: "fit-content",
          }}
        >
          <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} /> Show key
        </label>
        {error && (
          <div style={{ marginTop: 14, fontSize: 13, color: "var(--red)", lineHeight: 1.5 }}>{error}</div>
        )}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 22 }}>
          {isSettings && (
            <button
              onClick={onClose}
              style={{
                padding: "10px 18px",
                borderRadius: 5,
                fontSize: 14,
                background: "var(--bg-raised)",
                border: "1px solid var(--border)",
                color: "var(--fg-dim)",
                cursor: "pointer",
              }}
            >
              Cancel
            </button>
          )}
          <button
            onClick={submit}
            disabled={disabled}
            style={{
              padding: "10px 20px",
              borderRadius: 5,
              fontSize: 14,
              fontWeight: 700,
              background: disabled ? "var(--bg-raised)" : "var(--orange)",
              color: disabled ? "var(--fg-faint)" : "#111",
              border: "none",
              cursor: disabled ? "default" : "pointer",
            }}
          >
            {busy ? "Checking…" : isSettings ? "Save key" : "Save & continue"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── System check ─────────────────────────────────────────────────────────────
// Plain-language results of the startup self-test (PowerShell, helper component, hidden desktop, Creo,
// folders). Opened from the header; a coloured dot there shows the overall result.

const STATUS_STYLE: Record<CheckStatus, { icon: string; color: string }> = {
  ok: { icon: "✓", color: "var(--green)" },
  warn: { icon: "!", color: "var(--orange)" },
  fail: { icon: "✕", color: "var(--red)" },
  info: { icon: "i", color: "var(--fg-faint)" },
};

function SystemCheckModal({
  result,
  busy,
  onRerun,
  onClose,
}: {
  result: SystemCheck | null;
  busy: boolean;
  onRerun: () => void;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard?.writeText(result?.report ?? "");
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard unavailable */
    }
  };
  const fails = result?.checks.filter((c) => c.status === "fail").length ?? 0;
  const warns = result?.checks.filter((c) => c.status === "warn").length ?? 0;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const summary =
    busy || !result
      ? "Checking this PC…"
      : fails > 0
        ? `${plural(fails, "problem")} found${warns ? `, ${plural(warns, "warning")}` : ""} — indexing may not work until fixed.`
        : warns > 0
          ? `Ready, with ${plural(warns, "warning")}.`
          : "Everything PartFinder needs on this PC looks good.";
  return (
    <div
      onClick={onClose}
      style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.6)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 60 }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{ width: 640, maxWidth: "92vw", maxHeight: "86vh", display: "flex", flexDirection: "column", background: "var(--bg-panel)", border: "1px solid var(--border-mid)", borderRadius: 8, boxShadow: "0 10px 40px rgba(0,0,0,.5)" }}
      >
        <div style={{ padding: "18px 22px 12px" }}>
          <div style={{ fontSize: 16, fontWeight: 700, color: "var(--fg)" }}>System check</div>
          <div style={{ fontSize: 13, color: "var(--fg-dim)", marginTop: 4 }}>{summary}</div>
        </div>
        <div style={{ overflowY: "auto", padding: "0 22px 8px", flex: 1 }}>
          {result?.checks.map((c) => (
            <div key={c.id} style={{ display: "flex", gap: 10, padding: "8px 0", borderTop: "1px solid var(--border)" }}>
              <span className="mono" style={{ width: 16, textAlign: "center", fontWeight: 700, color: STATUS_STYLE[c.status].color }}>
                {STATUS_STYLE[c.status].icon}
              </span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: "var(--fg)" }}>{c.label}</div>
                <div style={{ fontSize: 12, color: c.status === "fail" ? "var(--red)" : "var(--fg-dim)", lineHeight: 1.5, wordBreak: "break-word" }}>{c.detail}</div>
              </div>
            </div>
          ))}
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 10, padding: "14px 22px 18px", borderTop: "1px solid var(--border)" }}>
          <div style={{ display: "flex", gap: 10 }}>
            <button onClick={onRerun} disabled={busy} style={{ padding: "8px 14px", borderRadius: 5, fontSize: 13, background: "var(--bg-raised)", border: "1px solid var(--border)", color: "var(--fg-dim)", opacity: busy ? 0.6 : 1 }}>
              {busy ? "Checking…" : "Run again"}
            </button>
            <button onClick={copy} disabled={!result} style={{ padding: "8px 14px", borderRadius: 5, fontSize: 13, background: "var(--bg-raised)", border: "1px solid var(--border)", color: "var(--fg-dim)" }}>
              {copied ? "Copied ✓" : "Copy report"}
            </button>
          </div>
          <button onClick={onClose} style={{ padding: "8px 16px", borderRadius: 5, fontSize: 13, fontWeight: 700, background: "var(--orange)", color: "#111", border: "none" }}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

export function App() {
  const [needsKey, setNeedsKey] = useState(false);
  const [showKeySettings, setShowKeySettings] = useState(false);
  const [sys, setSys] = useState<SystemCheck | null>(null);
  const [sysOpen, setSysOpen] = useState(false);
  const [sysBusy, setSysBusy] = useState(false);
  const [indexed, setIndexed] = useState(false);
  const [indexCount, setIndexCount] = useState(0);
  const [selected, setSelected] = useState<Part | null>(null);
  const [sessionKey, setSessionKey] = useState(0);
  const [parts, setParts] = useState<Part[]>([]);
  const [favorites, setFavorites] = useState<Favorite[]>([]);
  const [info, setInfoState] = useState<ProductInfo>(EMPTY_INFO);
  const indexedRef = useRef(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // On load, ask the backend whether a key is configured. If not, gate the app
  // behind the key-entry box until one is saved.
  useEffect(() => {
    fetch("/api/health")
      .then((r) => r.json())
      .then((h) => setNeedsKey(!h.hasKey))
      .catch(() => {});
  }, []);

  // System check: run once at startup (cheap, cached by the backend) and on demand.
  const runSystemCheck = (refresh = false) => {
    setSysBusy(true);
    fetch(`/api/selftest${refresh ? "?refresh=1" : ""}`)
      .then((r) => r.json())
      .then((r: SystemCheck) => setSys(r))
      .catch(() => {})
      .finally(() => setSysBusy(false));
  };
  useEffect(() => {
    runSystemCheck();
  }, []);

  // Update product info and persist it to the current folder (debounced). Only
  // saves once a folder is active, so it's always linked to that folder.
  const setInfo = (patch: Partial<ProductInfo>) => {
    setInfoState((prev) => {
      const next = { ...prev, ...patch };
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => {
        if (!indexedRef.current) return;
        fetch("/api/product-info", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(next),
        }).catch(() => {});
      }, 600);
      return next;
    });
  };

  const resetIndex = () => {
    if (saveTimer.current) clearTimeout(saveTimer.current); // cancel a pending save for the old folder
    indexedRef.current = false;
    setIndexed(false);
    setIndexCount(0);
    setSelected(null);
    setParts([]);
    setFavorites([]);
    setInfoState(EMPTY_INFO);
    setSessionKey((k) => k + 1);
  };

  // After a folder is indexed/activated (fully, partially, or declined), load
  // its parts (browse list — includes parts with no screenshot yet), saved
  // favorites, and saved product info. The "indexed" count reflects parts that
  // actually have a screenshot.
  const handleIndexed = async () => {
    let covered = 0;
    try {
      const [pRes, fRes, piRes] = await Promise.all([
        fetch("/api/parts").then((r) => r.json()),
        fetch("/api/favorites").then((r) => r.json()),
        fetch("/api/product-info").then((r) => r.json()),
      ]);
      const loadedParts = ((pRes.parts ?? []) as BrowsePart[]).map(browseToPart);
      setParts(loadedParts);
      setFavorites((fRes.favorites ?? []) as Favorite[]);
      setInfoState({
        description: piRes.description ?? "",
        url: piRes.url ?? "",
        image: piRes.image ?? null,
        bom: piRes.bom ?? null,
      });
      covered = loadedParts.filter((p) => p.views.length > 0).length;
    } catch {
      setParts([]);
      setFavorites([]);
      setInfoState(EMPTY_INFO);
    }
    indexedRef.current = true;
    setIndexed(true);
    setIndexCount(covered);
  };

  const persistFavorites = (next: Favorite[]) => {
    fetch("/api/favorites", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ favorites: next }),
    }).catch(() => {});
  };

  const toggleFavorite = (id: string, name = "") => {
    setFavorites((prev) => {
      const exists = prev.some((f) => f.id === id);
      const next = exists ? prev.filter((f) => f.id !== id) : [...prev, { id, name }];
      persistFavorites(next);
      return next;
    });
  };

  const renameFavorite = (id: string, name: string) => {
    setFavorites((prev) => {
      const next = prev.map((f) => (f.id === id ? { ...f, name } : f));
      persistFavorites(next);
      return next;
    });
  };

  return (
    <div style={{ height: "100vh", display: "flex", flexDirection: "column", background: "var(--bg)", overflow: "hidden" }}>
      {needsKey && <KeyGate onSaved={() => setNeedsKey(false)} />}
      {sysOpen && <SystemCheckModal result={sys} busy={sysBusy} onRerun={() => runSystemCheck(true)} onClose={() => setSysOpen(false)} />}
      {showKeySettings && (
        <KeyGate
          mode="settings"
          onSaved={() => {
            setShowKeySettings(false);
            setNeedsKey(false);
          }}
          onClose={() => setShowKeySettings(false)}
        />
      )}
      <div style={{ height: 46, display: "flex", alignItems: "center", borderBottom: "1px solid var(--border)", background: "var(--bg-panel)", flexShrink: 0 }}>
        <div style={{ flex: 1, display: "flex", alignItems: "center", paddingLeft: 16 }}>
          <button
            onClick={() => setShowKeySettings(true)}
            className="mono"
            title="Change the API key"
            style={{ display: "flex", alignItems: "center", padding: "5px 10px", borderRadius: 4, fontSize: 12, background: "var(--bg-raised)", border: "1px solid var(--border)", color: "var(--fg-dim)", cursor: "pointer" }}
          >
            API Key
          </button>
          <button
            onClick={() => setSysOpen(true)}
            className="mono"
            title="Check that this PC can run PartFinder's indexing"
            style={{ display: "flex", alignItems: "center", gap: 6, marginLeft: 8, padding: "5px 10px", borderRadius: 4, fontSize: 12, background: "var(--bg-raised)", border: "1px solid var(--border)", color: "var(--fg-dim)", cursor: "pointer" }}
          >
            <span
              style={{
                width: 8,
                height: 8,
                borderRadius: "50%",
                background: !sys ? "var(--fg-faint)" : sys.checks.some((c) => c.status === "fail") ? "var(--red)" : sys.checks.some((c) => c.status === "warn") ? "var(--orange)" : "var(--green)",
              }}
            />
            System check
          </button>
        </div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 10 }}>
          <span className="mono" style={{ fontSize: 11, padding: "3px 8px", borderRadius: 3, background: "var(--orange-dim)", color: "var(--orange)", border: "1px solid var(--orange-ring)", letterSpacing: 0.5 }}>
            PartFinder
          </span>
          <span className="mono" style={{ fontSize: 11, color: "var(--fg-faint)", letterSpacing: 0.3 }}>
            v{APP_VERSION}
          </span>
        </div>
        <div style={{ flex: 1, display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 8, paddingRight: 16 }}>
          <div style={{ width: 9, height: 9, borderRadius: "50%", background: indexed ? "var(--green)" : "var(--fg-faint)", boxShadow: indexed ? "0 0 7px var(--green)" : "none" }} />
          <span className="mono" style={{ fontSize: 13, color: indexed ? "var(--fg)" : "var(--fg-dim)" }}>
            {indexed ? `${indexCount} parts indexed` : "No index"}
          </span>
        </div>
      </div>

      <div style={{ flex: 1, display: "flex", overflow: "hidden" }}>
        {/* Left pane FLEXES to absorb window resizing (so the fixed-width right
            pane keeps the part image at a stable, uncropped size). */}
        <div style={{ flex: "1 1 0", minWidth: 360, borderRight: "1px solid var(--border)", background: "var(--bg-panel)", display: "flex", flexDirection: "column", overflow: "hidden" }}>
          <LeftPanel info={info} setInfo={setInfo} onReset={resetIndex} onIndexed={handleIndexed} />
        </div>

        <div style={{ width: 400, flexShrink: 0, borderRight: "1px solid var(--border)", background: "var(--bg)", display: "flex", flexDirection: "column", overflow: "hidden" }}>
          <SearchPanel
            key={sessionKey}
            indexed={indexed}
            info={info}
            parts={parts}
            favorites={favorites}
            onSelect={setSelected}
            onToggleFavorite={toggleFavorite}
            onRenameFavorite={renameFavorite}
            selected={selected}
          />
        </div>

        {/* Right pane is FIXED width so the screenshot isn't re-cropped as the
            window changes size. */}
        <div style={{ width: 480, flexShrink: 0, background: "var(--bg-panel)", display: "flex", flexDirection: "column", overflow: "hidden" }}>
          <DetailPanel part={selected} favorites={favorites} onToggleFavorite={toggleFavorite} />
        </div>
      </div>
    </div>
  );
}
