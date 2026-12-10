/** Paths shared by e-packager projects and the read-only legacy scanner. */
function normalizedPath(path: string): string {
  return path.trim().split(String.fromCharCode(92)).join("/").toLowerCase();
}

export function isECodeModulePath(path: string): boolean {
  return /(?:^|\/)(?:ecom|模块)(?:\/|$)/.test(normalizedPath(path));
}

/** Native round-trip data is retained by snapshots, never treated as source. */
export function isECodeBackendPath(path: string): boolean {
  return /(?:^|\/)(?:\.eagent|\.git)(?:\/|$)|(?:^|\/)project\/\.[^/]+(?:\/|$)/.test(normalizedPath(path));
}

export function isECodeTextSourcePath(path: string): boolean {
  const normalized = normalizedPath(path);
  return !isECodeBackendPath(normalized) && (/(?:^|\/)src\/.+\.txt$/.test(normalized) || normalized.endsWith(".e.txt"));
}

export function isECodeWindowPath(path: string): boolean {
  const normalized = normalizedPath(path);
  return !isECodeBackendPath(normalized) && (/(?:^|\/)src\/.+\.xml$/.test(normalized) || normalized.endsWith(".form.json"));
}
