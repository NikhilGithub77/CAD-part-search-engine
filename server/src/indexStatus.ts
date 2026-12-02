import fs from "node:fs";

// Mirrors Index-CreoParts.ps1 / Validate-Index.ps1: family-table generics that
// a trail can't open reliably are skipped and don't count as "missing".
const SKIP_MODELS = new Set(["1119950"]);

export interface IndexStatus {
  state: "none" | "partial" | "full";
  models: number; // non-skipped .prt/.asm part numbers found in the folder
  covered: number; // how many of those have at least one screenshot
  missing: string[]; // part numbers with no screenshot
  screenshots: number; // screenshot files present in the index folder
}

/** Part numbers of versioned .prt/.asm files (e.g. 1234567.prt.3 -> 1234567). */
function modelPartNumbers(targetFolder: string): string[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(targetFolder);
  } catch {
    return [];
  }
  const set = new Set<string>();
  for (const f of files) {
    const m = f.match(/^(.+)\.(?:prt|asm)\.\d+$/i);
    if (m) set.add(m[1]);
  }
  return [...set].filter((p) => !SKIP_MODELS.has(p));
}

/** Part numbers that already have a screenshot, plus the total file count. */
function coveredPartNumbers(indexDir: string): { covered: Set<string>; files: number } {
  const covered = new Set<string>();
  let files = 0;
  try {
    for (const f of fs.readdirSync(indexDir)) {
      const m = f.match(/^(.+)_\d{2}\.png$/i);
      if (m) {
        covered.add(m[1]);
        files++;
      }
    }
  } catch {
    /* index folder doesn't exist yet */
  }
  return { covered, files };
}

/** Map each part number in the folder to its type (prt or asm). */
export function partTypeMap(targetFolder: string): Map<string, "prt" | "asm"> {
  const map = new Map<string, "prt" | "asm">();
  let files: string[] = [];
  try {
    files = fs.readdirSync(targetFolder);
  } catch {
    return map;
  }
  for (const f of files) {
    const m = f.match(/^(.+)\.(prt|asm)\.\d+$/i);
    if (m && !map.has(m[1])) map.set(m[1], m[2].toLowerCase() as "prt" | "asm");
  }
  return map;
}

export function computeIndexStatus(targetFolder: string, indexDir: string): IndexStatus {
  const models = modelPartNumbers(targetFolder);
  const { covered, files } = coveredPartNumbers(indexDir);
  const missing = models.filter((p) => !covered.has(p));
  let state: IndexStatus["state"];
  if (files === 0) state = "none";
  else if (missing.length === 0) state = "full";
  else state = "partial";
  return {
    state,
    models: models.length,
    covered: models.length - missing.length,
    missing,
    screenshots: files,
  };
}
