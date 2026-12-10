import { invoke } from "@tauri-apps/api/core";

export interface EasyLanguageLibraryInfo {
  name: string;
  fne_path: string;
  help_dir: string | null;
  command_doc_count: number;
  has_const_doc: boolean;
}

export interface EasyLanguageModuleInfo {
  name: string;
  path: string;
  bytes: number;
}

export interface EasyLanguageToolInfo {
  name: string;
  path: string;
  exists: boolean;
}

export interface EasyLanguageEnvCounts {
  support_library_files: number;
  module_files: number;
  sample_e_files: number;
  help_html_files: number;
}

export interface EasyLanguageEnvScan {
  root: string;
  /** bundled | override | missing */
  root_source?: string;
  exists: boolean;
  is_compile_ready: boolean;
  e_exe: string | null;
  el_exe: string | null;
  help_dir: string | null;
  lib_dir: string | null;
  ecom_dir: string | null;
  sdk_dir: string | null;
  tools_dir: string | null;
  linker_dir: string | null;
  static_lib_dir: string | null;
  tools: EasyLanguageToolInfo[];
  support_libraries: EasyLanguageLibraryInfo[];
  modules: EasyLanguageModuleInfo[];
  counts: EasyLanguageEnvCounts;
  counts_complete?: boolean;
  warnings: string[];
}

export async function scanEasyLanguageEnv(rootPath?: string | null) {
  return invoke<EasyLanguageEnvScan>("scan_easy_language_env", {
    rootPath: rootPath?.trim() ? rootPath.trim() : null,
  });
}

/** Cheap environment facts (key tools plus directory counts) for prompt injection. */
export interface EasyLanguageEnvProbe {
  root: string;
  /** bundled | override | missing */
  root_source: string;
  exists: boolean;
  is_compile_ready: boolean;
  tools: EasyLanguageToolInfo[];
  lib_dir: string | null;
  ecom_dir: string | null;
  static_lib_dir: string | null;
  support_library_files: number;
  module_files: number;
  warnings: string[];
  /** Last merge from the local installation into the bundled tree. */
  sync_source: string | null;
  sync_finished_at_ms: number | null;
  sync_copied_files: number | null;
}

export async function probeEasyLanguageEnv(rootPath?: string | null) {
  return invoke<EasyLanguageEnvProbe>("probe_easy_language_env", {
    rootPath: rootPath?.trim() ? rootPath.trim() : null,
  });
}

/** Result of one merge from the local installation into the bundled tree. */
export interface EnvSyncReport {
  /** running | done | skipped | failed */
  state: string;
  source: string | null;
  target: string;
  copied_files: number;
  copied_bytes: number;
  kept_files: number;
  skipped_files: number;
  warnings: string[];
  message: string | null;
  finished_at_ms: number;
}

/** Merge `sourcePath` (empty clears the choice) into the bundled environment. */
export async function syncEasyLanguageEnv(sourcePath?: string | null) {
  return invoke<EnvSyncReport>("sync_easy_language_env", {
    sourcePath: sourcePath == null ? null : sourcePath.trim(),
  });
}

export async function easyLanguageSyncStatus() {
  return invoke<EnvSyncReport | null>("easy_language_sync_status");
}

/** Re-extract e.zip and merge the saved local source again. */
export async function resetBundledEroot(sourcePath?: string | null) {
  return invoke<EnvSyncReport>("reset_bundled_eroot", {
    sourcePath: sourcePath == null ? null : sourcePath.trim(),
  });
}
