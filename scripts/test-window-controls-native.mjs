import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const generated = path.join(root, ".tmp", "window-controls-native-tests");
const target = process.env.EAICODING_NATIVE_TEST_TARGET || path.join(root, ".tmp", "native-tests-target");
const args = process.argv.slice(2);
assert(args.every(arg => ["--prepare", "--run", "--real-fixture"].includes(arg)), "Use --prepare, --run, or --real-fixture");
const read = name => fs.readFileSync(path.join(root, "src-tauri", "src", name), "utf8").replaceAll("\r", "");
function between(source, begin, end) {
  const start = source.indexOf(begin), finish = source.indexOf(end, start + begin.length);
  assert(start >= 0 && finish > start, "Missing production extraction boundary: " + begin);
  return source.slice(start, finish);
}
const local = read("local_files.rs");
const batch = read("batch_edit.rs");
const commands = read("window_controls.rs");
const history = read("history_paths.rs");
const constants = between(read("eagent_tools.rs"), "pub(crate) const EXUI_VERSION_DIR:", "pub(crate) const EXUI_SHA256:");
const productionPath = name => JSON.stringify(path.join(root, "src-tauri", "src", name).replaceAll("\\", "/"));
const manifest = [
  "[package]",
  'name = "eaicoding-window-controls-native-tests"',
  'version = "0.0.0"',
  'edition = "2021"',
  "publish = false", "", "[workspace]", "", "[dependencies]",
  'serde = { version = "1", features = ["derive"] }',
  'serde_json = "1"',
  'quick-xml = "0.39.4"',
  'rand = "0.8"',
  'sha2 = "0.10"',
  'base64 = "0.22"',
  'encoding_rs = "0.8"',
  'tokio = { version = "1", features = ["sync"] }',
  "", "[target.'cfg(windows)'.dependencies]",
  'windows-sys = { version = "0.59", features = ["Win32_Storage_FileSystem"] }',
  "",
].join("\n");
// Use the production implementations; omit only Tauri dispatch wrappers.
const source = [
  "#![allow(dead_code)]",
  "#[path = " + productionPath("window_xml.rs") + "] mod window_xml;",
  "mod local_files {",
  "use serde::{Deserialize, Serialize}; use sha2::{Digest,Sha256}; use std::path::{Path,PathBuf};",
  "pub(crate) static FILE_WRITE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());",
  between(local, "fn code_hash(", "fn decode_source("),
  between(local, "#[derive(Debug, Clone, Serialize, Deserialize)]\npub struct SourceChange", "fn should_use_crlf("),
  between(local, "struct TemporaryWritePath(", "async fn write_text_file_inner("),
  "}",
  "mod batch_edit {",batch.slice(0, batch.indexOf("#[tauri::command]")),"}",
  "mod window_controls {",commands.slice(0, commands.indexOf("#[tauri::command]")).replace("{atomic_write_bytes_checked, FILE_WRITE_LOCK}", "atomic_write_bytes_checked"),commands.slice(commands.indexOf("#[cfg(test)]")),"}",
  "mod agent_terminal { pub(crate) fn open_scope(_: &str) -> Result<(),String> { Ok(()) } pub(crate) fn close_scope(_: &str) -> Result<(),String> { Ok(()) } }",
  "#[path = " + productionPath("session_permissions.rs") + "] mod session_permissions;",
  "mod eagent_tools {", constants, "}",
  "#[path = " + productionPath("efile_paths.rs") + "] mod efile_paths;",
  "mod history_paths {",
  (history.slice(0, history.indexOf("#[tauri::command]")) + history.slice(history.indexOf("#[cfg(test)]"))).replace("use tauri::{AppHandle, Manager};\n", ""),
  "}", "",
].join("\n");
fs.mkdirSync(path.join(generated, "src"), { recursive: true });
fs.writeFileSync(path.join(generated, "Cargo.toml"), manifest);
fs.writeFileSync(path.join(generated, "src", "lib.rs"), source);
// Keep the production dependency versions, including cached versions later yanked
// from the registry. An isolated test crate must not resolve a different Tokio tree.
fs.copyFileSync(path.join(root, "src-tauri", "Cargo.lock"), path.join(generated, "Cargo.lock"));
const cargoArgs = ["test", "--offline", "--manifest-path", path.join(generated, "Cargo.toml"), "--target-dir", target];
if (args.includes("--real-fixture")) cargoArgs.push("real_form_matches_the_validated_deletion_without_writing", "--", "--ignored", "--test-threads=1");
else cargoArgs.push("--", "--test-threads=1");
console.log("Prepared production window XML engine, protected file commit, permissions, and history tests.");
if (args.includes("--run") || args.includes("--real-fixture")) {
  const result = spawnSync("cargo", cargoArgs, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
