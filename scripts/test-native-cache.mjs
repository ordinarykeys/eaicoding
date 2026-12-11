import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const generated = path.join(root, ".tmp", "native-cache-tests");
const target = process.env.EAICODING_NATIVE_TEST_TARGET || path.join(root, ".tmp", "native-tests-target");
const args = process.argv.slice(2);
assert(args.every(arg => arg === "--prepare" || arg === "--run"), "Use --prepare (default) or --run");
assert(!(args.includes("--prepare") && args.includes("--run")), "Choose one mode");

const read = name => fs.readFileSync(path.join(root, "src-tauri", "src", name), "utf8").replaceAll(String.fromCharCode(13), "");
const between = (source, begin, end) => {
  const first = source.indexOf(begin);
  assert(first >= 0, "Missing extraction start: " + begin);
  const last = source.indexOf(end, first + begin.length);
  assert(last > first, "Missing extraction end: " + end);
  return source.slice(first, last);
};

// These are the production implementations and their production unit tests. Only the Tauri
// command envelope is omitted, so no application data directory or frontend is reachable.
const cacheSource = read("cache_maintenance.rs");
const cacheCommand = cacheSource.indexOf("#[tauri::command]");
assert(cacheCommand > 0);
const cacheTestStart = cacheSource.indexOf("#[cfg(test)]\nmod tests {", cacheCommand);
assert(cacheTestStart > cacheCommand);
const cache = (cacheSource.slice(0, cacheCommand) + cacheSource.slice(cacheTestStart))
  .replace("use tauri::{AppHandle, Manager};\n", "");

const localSource = read("local_files.rs");
const localHash = between(localSource, "fn code_hash(", "fn decode_source(");
const localAtomic = between(localSource, "struct TemporaryWritePath(", "async fn write_text_file_inner(");
const localTests = between(localSource, "#[cfg(test)]\nmod source_tests {", "    #[test]\n    fn native_mutations_capture_exact_before_and_after(") + "}\n";
const supportSource = read("support_library.rs");
const supportCache = between(supportSource, "const METADATA_CACHE_CAPACITY:", "static CACHE:");
const supportTests = between(supportSource, "#[cfg(test)]\nmod tests {", "    #[test]\n    #[ignore =") + "}\n";
const pathsSource = read("history_paths.rs");
const efilePaths = read("efile_paths.rs");
const pathsCommand = pathsSource.indexOf("#[tauri::command]");
const pathsTests = pathsSource.indexOf("#[cfg(test)]\nmod tests {", pathsCommand);
assert(pathsCommand > 0 && pathsTests > pathsCommand, "Missing native path planner test boundary");
const historyPaths = (pathsSource.slice(0, pathsCommand) + pathsSource.slice(pathsTests)).replace("use tauri::{AppHandle, Manager};\n", "");
const pathConstants = between(read("eagent_tools.rs"), "pub(crate) const EXUI_VERSION_DIR:", "pub(crate) const EXUI_SHA256:");

const snapshotSource = read("project_snapshot.rs");
const snapshotShell = snapshotSource.indexOf("struct SnapshotCancellation(");
assert(snapshotShell > 0, "Missing project snapshot command envelope");
const snapshotTestStart = snapshotSource.indexOf("#[cfg(test)]\nmod tests {", snapshotShell);
assert(snapshotTestStart > snapshotShell, "Missing project snapshot core tests");
let snapshot = (snapshotSource.slice(0, snapshotShell) + snapshotSource.slice(snapshotTestStart))
  .split("\n").filter(line => !line.startsWith("use tauri::")).join("\n");
// This single queue/cancellation test exercises the omitted Tauri command envelope.
// Keep every filesystem/Git core test unchanged and leave that one to the full crate suite.
const queuedTestStart = snapshot.indexOf("    #[test]\n    fn queued_snapshot_cancellation_never_runs_the_worker(");
if (queuedTestStart >= 0) {
  const queuedTestEnd = snapshot.indexOf("\n    }\n", queuedTestStart);
  assert(queuedTestEnd > queuedTestStart, "Missing queued snapshot test boundary");
  snapshot = snapshot.slice(0, queuedTestStart) + snapshot.slice(queuedTestEnd + "\n    }\n".length);
}
assert(!snapshot.includes("tauri::") && !snapshot.includes("AppHandle"), "Tauri reference outside project snapshot command envelope");

const manifest = [
  "[package]",
  'name = "eaicoding-native-cache-tests"',
  'version = "0.0.0"',
  'edition = "2021"',
  "publish = false",
  "",
  "[workspace]",
  "",
  "[dependencies]",
  'serde = { version = "1", features = ["derive"] }',
  'serde_json = "1"',
  'rand = "0.8"',
  'sha2 = "0.10"',
  'base64 = "0.22"',
  'encoding_rs = "0.8"',
  "",
  "[target.'cfg(windows)'.dependencies]",
  'windows-sys = { version = "0.59", features = ["Win32_Storage_FileSystem"] }',
  "",
].join("\n");
const historyPath = path.join(root, "src-tauri", "src", "session_history", "core.rs");
assert(fs.existsSync(historyPath), "Project snapshots require the real session history core");
const historyForwards = between(read("session_history.rs"), "pub(crate) fn snapshot_repository_path(", "#[derive(Deserialize)]");
const historyModule = [
  "#[path = " + JSON.stringify(historyPath.replaceAll("\\", "/")) + "]",
  "mod session_history_core;",
  "mod session_history {",
  "use crate::session_history_core as core;",
  historyForwards,
  "}",
].join("\n");
const source = [
  "#![allow(dead_code)]",
  historyModule,
  "mod eagent_tools {", pathConstants, "}",
  "mod history_paths {", historyPaths, "}",
  "mod efile_paths {", efilePaths, "}",
  "mod cache_maintenance {", cache, "}",
  "mod local_files {",
  "use sha2::{Digest, Sha256};",
  "use std::path::{Path, PathBuf};",
  localHash, localAtomic, localTests, "}",
  "mod support_library {",
  "use serde_json::{json, Value};",
  "use std::collections::VecDeque;",
  supportCache, supportTests, "}",
  "mod project_snapshot {", snapshot, "}",
  "",
].join("\n");
fs.mkdirSync(path.join(generated, "src"), { recursive: true });
fs.writeFileSync(path.join(generated, "Cargo.toml"), manifest);
fs.writeFileSync(path.join(generated, "src", "lib.rs"), source);
const cargoArgs = ["test", "--offline", "--manifest-path", path.join(generated, "Cargo.toml"), "--target-dir", target, "--", "--test-threads=1"];
console.log("Prepared native cache tests: " + generated);
console.log("Test command: cargo " + cargoArgs.map(arg => /[\s]/.test(arg) ? JSON.stringify(arg) : arg).join(" "));
if (args.includes("--run")) {
  const result = spawnSync("cargo", cargoArgs, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
