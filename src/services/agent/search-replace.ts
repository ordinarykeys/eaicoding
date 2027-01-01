export interface SearchReplaceEdit {
  path: string;
  search: string;
  replace: string;
}

export interface SearchReplaceResult {
  path: string;
  changed: boolean;
  replacements: number;
  bytes: number;
}

export function resolveSearchReplaceEdit(args: Record<string, unknown>): SearchReplaceEdit | null {
  const { patch, path, search, replace } = args;
  if (typeof patch !== "string" || !patch.trim()) {
    // An omitted replacement must not silently delete the matched text.
    return typeof path === "string" && path.trim() && typeof search === "string" && search && typeof replace === "string"
      ? { path: path.trim(), search, replace }
      : null;
  }

  // Only complete marker lines delimit the single block. Keep CRLF inside each field.
  const lines = patch.split("\n");
  const markers = ["<<<<<<< SEARCH", "=======", ">>>>>>> REPLACE"];
  const positions: number[] = [];
  for (const [i, raw] of lines.entries()) {
    const line = raw.replace(/\r$/, "");
    if (!markers.includes(line)) continue;
    if (line !== markers[positions.length]) return null;
    positions.push(i);
  }
  if (positions.length !== 3) return null;
  const [start, separator, end] = positions;
  const target = lines.slice(0, start).find(line => /^PATH:/i.test(line))?.slice(5).trim();
  const field = (from: number, to: number) => lines.slice(from + 1, to).join("\n").replace(/\r$/, "");
  const original = field(start, separator);
  return target && original ? { path: target, search: original, replace: field(separator, end) } : null;
}
