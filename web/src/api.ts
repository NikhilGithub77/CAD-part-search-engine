import type { SearchContext, SearchResponse } from "./types";

/** Call the backend to identify a part from a plain-language description.
 * `types` restricts the search to part files, assembly files, or both. */
export async function searchParts(
  description: string,
  context: SearchContext,
  types?: ("prt" | "asm")[],
  views?: number,
  model?: string,
  effort?: "low" | "medium" | "high",
  signal?: AbortSignal,
): Promise<SearchResponse> {
  const res = await fetch("/api/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ description, context, types, views, model, effort }),
    signal,
  });

  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `Request failed (${res.status}).`);
  }

  return (await res.json()) as SearchResponse;
}

/** Read a File as a base64 string (without the data: prefix) for the API. */
export function fileToBase64(
  file: File,
): Promise<{ base64: string; mediaType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const base64 = result.split(",")[1] ?? "";
      resolve({ base64, mediaType: file.type });
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
