import fs from "node:fs/promises";
import path from "node:path";

const IMAGE_EXTENSIONS: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export interface PartImage {
  /** File name on disk, e.g. "1234567_01.png". */
  fileName: string;
  /** URL the frontend can load the image from, e.g. "/screenshots/1234567_01.png". */
  url: string;
  mediaType: string;
}

export interface IndexedPart {
  partNumber: string;
  images: PartImage[];
}

/**
 * Read the screenshot index folder and group files by part number.
 *
 * Naming convention: "<PARTNUMBER>_<view>.<ext>" — everything before the last
 * "_" is the part number, so "1234567_01.png" and "1234567_02.png" belong to
 * part "1234567". Files without a "_" use the whole basename as the part number.
 */
export async function indexScreenshots(dir: string): Promise<IndexedPart[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    throw new Error(
      `Could not read the screenshots folder at "${dir}". Check SCREENSHOTS_DIR in server/.env.`,
    );
  }

  const byPart = new Map<string, PartImage[]>();

  for (const fileName of entries) {
    const ext = path.extname(fileName).toLowerCase();
    const mediaType = IMAGE_EXTENSIONS[ext];
    if (!mediaType) continue; // skip README.md and anything non-image

    const base = path.basename(fileName, ext);
    const lastUnderscore = base.lastIndexOf("_");
    const partNumber = lastUnderscore > 0 ? base.slice(0, lastUnderscore) : base;

    const list = byPart.get(partNumber) ?? [];
    list.push({
      fileName,
      url: `/screenshots/${encodeURIComponent(fileName)}`,
      mediaType,
    });
    byPart.set(partNumber, list);
  }

  return [...byPart.entries()]
    .map(([partNumber, images]) => ({
      partNumber,
      images: images.sort((a, b) => a.fileName.localeCompare(b.fileName)),
    }))
    .sort((a, b) => a.partNumber.localeCompare(b.partNumber));
}

/** Read an image file and return it base64-encoded for the Claude vision API. */
export async function readImageBase64(
  dir: string,
  fileName: string,
): Promise<string> {
  const buffer = await fs.readFile(path.join(dir, fileName));
  return buffer.toString("base64");
}
