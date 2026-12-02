import dotenv from "dotenv";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { getAppVersion, resolveCreo } from "./creo.js";

// override: true so values in .env win over any ambient env vars of the same
// name (e.g. an ANTHROPIC_BASE_URL inherited from the surrounding shell).
// CONFIG_DIR lets the packaged desktop app point at a .env outside the app
// bundle (e.g. %APPDATA%\PartFinder\.env), so the key survives updates and is
// never shipped inside the installer. Unset in dev → dotenv's default (./.env).
dotenv.config({
  override: true,
  path: process.env.CONFIG_DIR ? path.join(process.env.CONFIG_DIR, ".env") : undefined,
});

// Strip inherited web-proxy vars: this backend only calls the internal SharkNinja
// gateway (ai.sn-labs.dev), which is reachable directly. If an HTTPS_PROXY is
// inherited (e.g. a machine/corporate MITM proxy), the Anthropic SDK routes the
// gateway's TLS through that proxy, whose certificate Node doesn't trust →
// "Connection error" (UNABLE_TO_GET_ISSUER_CERT_LOCALLY). Going direct avoids it.
// (The packaged app strips these in main.cjs too; doing it here covers dev.)
for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
  delete process.env[k];
}

// Trust the OS certificate store (Windows) in addition to Node's bundled CAs, so
// TLS to the gateway succeeds behind corporate SSL inspection (e.g. Zscaler):
// its root lives in the Windows store but NOT Node's bundled list, so a plain
// Node backend otherwise fails with UNABLE_TO_GET_ISSUER_CERT_LOCALLY.
try {
  const t = tls as unknown as {
    getCACertificates?: (type: string) => string[];
    setDefaultCACertificates?: (certs: string[]) => void;
  };
  if (t.getCACertificates && t.setDefaultCACertificates) {
    t.setDefaultCACertificates([...t.getCACertificates("bundled"), ...t.getCACertificates("system")]);
  }
} catch {
  /* older Node without these APIs — fall back to --use-system-ca / NODE_EXTRA_CA_CERTS */
}

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..");

// The .env file the key is read from and written back to. In the packaged app
// this is %APPDATA%\PartFinder\.env (via CONFIG_DIR); in dev it's the
// server folder's own .env (dotenv's default, resolved from the cwd).
export const configEnvPath = process.env.CONFIG_DIR
  ? path.join(process.env.CONFIG_DIR, ".env")
  : path.resolve(process.cwd(), ".env");

/** True when a non-empty API key is currently configured in the process. */
export function hasApiKey(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.trim());
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing required environment variable "${name}". Copy server/.env.example to server/.env and fill it in.`,
    );
  }
  return value;
}

// Creo launcher: an explicit CREO_BIN wins; otherwise the install is discovered (verified build first).
const creo = resolveCreo(process.env.CREO_BIN);

export const config = {
  port: Number(process.env.PORT ?? 8787),
  claudeModel: process.env.CLAUDE_MODEL ?? "claude-opus-5",
  // Creo launcher used by the indexing script (see resolveCreo: CREO_BIN > discovered > default).
  creoBin: creo.bin,
  creoInfo: creo,
  appVersion: getAppVersion(),
  // Subfolder created inside the selected assembly folder where indexed
  // screenshots are written and where search reads them from.
  indexSubfolder: "00_INDEX_SCREENSHOTS",
  // Optional custom endpoint (e.g. the SharkNinja AI gateway). Undefined =
  // the SDK's default public Anthropic API.
  baseURL: process.env.ANTHROPIC_BASE_URL || undefined,
  // Resolve the screenshots dir relative to the server folder so a relative
  // path in .env behaves the same no matter where "npm run dev" is launched.
  screenshotsDir: path.resolve(
    projectRoot,
    process.env.SCREENSHOTS_DIR ?? "../sample-screenshots",
  ),
  // Read lazily via this getter so the server can boot (and serve /health)
  // even before a key is configured.
  get anthropicApiKey(): string {
    return required("ANTHROPIC_API_KEY");
  },
};
