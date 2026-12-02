import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The Creo build PartFinder's indexing trail was verified against. Anything else is allowed but flagged. */
export const VERIFIED_CREO_VERSION = "9.0.7.0";

const DEFAULT_BIN = `C:\\Program Files\\PTC\\Creo ${VERIFIED_CREO_VERSION}\\Parametric\\bin\\EngineerII.bat`;

export interface CreoInstall {
  bin: string;
  version: string;
}

export interface CreoResolution {
  /** The launcher PartFinder will use. */
  bin: string;
  /** How it was chosen: CREO_BIN setting, auto-discovery, or the built-in default path. */
  source: "env" | "discovered" | "default";
  version?: string;
  /** True only for the build the trail was verified on. */
  verified: boolean;
  /** Every install found on this PC (for the System check screen). */
  installs: CreoInstall[];
}

function versionParts(v: string): number[] {
  return v.split(".").map((n) => Number(n) || 0);
}

function compareVersions(a: string, b: string): number {
  const pa = versionParts(a);
  const pb = versionParts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Look for "Creo X.Y.Z.W" folders under <root>\PTC for the standard Program Files locations. */
export function discoverCreoInstalls(roots?: string[]): CreoInstall[] {
  const candidates =
    roots ??
    [
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
      process.env.ProgramW6432,
      process.env.SystemDrive ? `${process.env.SystemDrive}\\` : undefined,
    ].filter((r): r is string => Boolean(r));
  const found = new Map<string, CreoInstall>();
  for (const root of new Set(candidates)) {
    const ptc = path.join(root, "PTC");
    let names: string[] = [];
    try {
      names = fs.readdirSync(ptc);
    } catch {
      continue; // no PTC folder here
    }
    for (const name of names) {
      const m = name.match(/^Creo\s+(\d+(?:\.\d+)*)$/i);
      if (!m) continue;
      const bin = path.join(ptc, name, "Parametric", "bin", "EngineerII.bat");
      if (fs.existsSync(bin)) found.set(bin.toLowerCase(), { bin, version: m[1] });
    }
  }
  return [...found.values()];
}

/** Prefer the verified build, then the newest 9.x, then the newest of anything. */
export function pickCreo(installs: CreoInstall[]): CreoInstall | undefined {
  const exact = installs.find((i) => i.version === VERIFIED_CREO_VERSION);
  if (exact) return exact;
  const byNewest = [...installs].sort((a, b) => compareVersions(b.version, a.version));
  return byNewest.find((i) => versionParts(i.version)[0] === 9) ?? byNewest[0];
}

/** An explicit CREO_BIN always wins; otherwise discover; otherwise fall back to the default path. */
export function resolveCreo(envBin?: string, roots?: string[]): CreoResolution {
  const installs = discoverCreoInstalls(roots);
  const configured = envBin?.trim();
  if (configured) {
    const v = configured.match(/Creo\s+(\d+(?:\.\d+)*)/i)?.[1];
    return { bin: configured, source: "env", version: v, verified: v === VERIFIED_CREO_VERSION, installs };
  }
  const pick = pickCreo(installs);
  if (pick) {
    return { bin: pick.bin, source: "discovered", version: pick.version, verified: pick.version === VERIFIED_CREO_VERSION, installs };
  }
  return { bin: DEFAULT_BIN, source: "default", version: VERIFIED_CREO_VERSION, verified: false, installs };
}

/** The app version: set by the desktop shell when packaged, read from desktop/package.json in dev. */
export function getAppVersion(): string {
  if (process.env.APP_VERSION) return process.env.APP_VERSION;
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(path.resolve(here, "..", "..", "desktop", "package.json"), "utf8")) as { version?: string };
    if (pkg.version) return pkg.version;
  } catch {
    /* not in the repo layout */
  }
  return "dev";
}
