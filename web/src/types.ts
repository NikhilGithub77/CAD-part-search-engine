export interface MatchImage {
  fileName: string;
  url: string;
}

export interface Match {
  partNumber: string;
  name: string;
  type: "prt" | "asm" | "unknown";
  confidence: number;
  images: MatchImage[];
}

export interface SearchResponse {
  matches: Match[];
  indexedPartCount: number;
}

export interface SearchContext {
  productImageBase64?: string;
  productImageMediaType?: string;
  billOfMaterials?: string;
  productDescription?: string;
  websiteUrl?: string;
}

export type CheckStatus = "ok" | "warn" | "fail" | "info";

export interface SystemCheckItem {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
}

/** Result of the startup self-test (GET /api/selftest). */
export interface SystemCheck {
  appVersion: string;
  generatedAt: string;
  ok: boolean;
  checks: SystemCheckItem[];
  report: string;
}

/** An open Creo session that is NOT PartFinder's own indexing session (POST /api/index/preflight). */
export interface OtherCreoSession {
  pid: number;
  name: string;
  started: string;
  ageMinutes: number;
  hasWindow: boolean;
  openedFromPartFinder: boolean;
}
