import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { CreoResolution } from "./creo.js";
import { VERIFIED_CREO_VERSION } from "./creo.js";

/** Absolute path to Windows PowerShell, so a PC with an unusual PATH still finds it. */
export function powershellExe(): string {
  const root = process.env.SystemRoot || process.env.windir;
  if (root) {
    const p = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    if (fs.existsSync(p)) return p;
  }
  return "powershell.exe";
}

export type CheckStatus = "ok" | "warn" | "fail" | "info";
export interface Check {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
}
export interface SelfTestResult {
  appVersion: string;
  generatedAt: string;
  /** true when nothing failed (warnings are allowed). */
  ok: boolean;
  checks: Check[];
  /** Plain-text version of the same results, for copy/paste to support. */
  report: string;
}

const PS_TIMEOUT_MS = 60_000;

interface Options {
  scriptsDir: string;
  creo: CreoResolution;
  appVersion: string;
}

function runPowerShellCheck(o: Options): Promise<{ checks?: Check[]; failure?: string }> {
  return new Promise((resolve) => {
    const script = path.join(o.scriptsDir, "Test-Environment.ps1");
    if (!fs.existsSync(script)) {
      resolve({ failure: `The check script is missing (${script}). The install may be incomplete.` });
      return;
    }
    const ps = spawn(
      powershellExe(),
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-CreoBin", o.creo.bin, "-AppVersion", o.appVersion],
      { windowsHide: true },
    );
    let out = "";
    let err = "";
    let done = false;
    const finish = (r: { checks?: Check[]; failure?: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try {
        ps.kill();
      } catch {
        /* already gone */
      }
      finish({ failure: `The check did not finish within ${PS_TIMEOUT_MS / 1000} seconds.` });
    }, PS_TIMEOUT_MS);
    ps.stdout.on("data", (d) => (out += d.toString()));
    ps.stderr.on("data", (d) => (err += d.toString()));
    ps.on("error", (e) => finish({ failure: `PowerShell could not be started: ${e.message}` }));
    ps.on("exit", (code) => {
      setTimeout(() => {
        const start = out.indexOf("{");
        const end = out.lastIndexOf("}");
        if (start >= 0 && end > start) {
          try {
            const parsed = JSON.parse(out.slice(start, end + 1)) as { checks?: Check[] };
            if (Array.isArray(parsed.checks)) {
              finish({ checks: parsed.checks });
              return;
            }
          } catch {
            /* fall through to the failure message */
          }
        }
        const firstLine = (err || out).split(/\r?\n/).find((l) => l.trim()) ?? "";
        finish({
          failure:
            `PowerShell ran but the check produced no result (exit ${code}). ${firstLine.trim()}`.trim() +
            " A Windows security policy (execution policy, AppLocker or WDAC) may be blocking PartFinder's scripts.",
        });
      }, 200);
    });
  });
}

export async function runSelfTest(o: Options): Promise<SelfTestResult> {
  const checks: Check[] = [];

  // --- checks that need no PowerShell ---
  checks.push(
    process.platform === "win32"
      ? { id: "platform", label: "Operating system", status: "ok", detail: "Running on Windows." }
      : { id: "platform", label: "Operating system", status: "fail", detail: `PartFinder's indexing only works on Windows (this is ${process.platform}).` },
  );
  const psPath = powershellExe();
  checks.push(
    fs.existsSync(psPath)
      ? { id: "powershell", label: "Windows PowerShell", status: "ok", detail: psPath }
      : { id: "powershell", label: "Windows PowerShell", status: "fail", detail: "Windows PowerShell was not found. PartFinder's indexer needs it." },
  );
  const c = o.creo;
  const found = c.installs.map((i) => `Creo ${i.version}`).join(", ") || "none found in Program Files";
  checks.push({
    id: "creo-discovery",
    label: "Creo installs on this PC",
    status: c.installs.length > 1 ? "info" : c.installs.length === 1 ? "ok" : "warn",
    detail:
      (c.source === "env" ? `Using the launcher set in the PartFinder settings file (${c.bin}). ` : c.source === "discovered" ? `Using Creo ${c.version} (found automatically). ` : "No Creo found automatically; trying the standard path. ") +
      `Installs: ${found}.` +
      (c.installs.length > 1 && c.source === "discovered" ? ` PartFinder prefers ${VERIFIED_CREO_VERSION}, then the newest 9.x.` : ""),
  });

  // --- checks that run in PowerShell (language mode, helper, hidden desktop, Creo, folders...) ---
  if (process.platform === "win32" && fs.existsSync(psPath)) {
    const r = await runPowerShellCheck(o);
    if (r.checks) checks.push(...r.checks);
    else
      checks.push({
        id: "powershell-run",
        label: "Running PartFinder's PowerShell scripts",
        status: "fail",
        detail: r.failure ?? "Unknown failure.",
      });
  }

  const ok = !checks.some((x) => x.status === "fail");
  const mark: Record<CheckStatus, string> = { ok: "OK  ", warn: "WARN", fail: "FAIL", info: "INFO" };
  const generatedAt = new Date().toISOString();
  const report = [
    `PartFinder system check - version ${o.appVersion} - ${generatedAt}`,
    ...checks.map((x) => `[${mark[x.status]}] ${x.label}: ${x.detail}`),
  ].join("\n");
  return { appVersion: o.appVersion, generatedAt, ok, checks, report };
}
