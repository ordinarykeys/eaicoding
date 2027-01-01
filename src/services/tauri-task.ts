import { invoke } from "@tauri-apps/api/core";

const AGENT_PERMISSION_COMMANDS = new Set([
  "summarize_ecode_project_for_agent",
  "read_project_snapshot",
  "diff_project_snapshot",
  "read_text_file_for_agent",
  "list_workspace_directory",
  "scan_easy_language_env",
  "probe_easy_language_env",
  "prepare_agent_context",
  "search_jingyi_module_rust",
  "parse_efile",
  "inspect_support_library",
  "snapshot_project",
  "restore_project_snapshot",
  "write_text_file",
  "apply_text_patch_for_agent",
  "export_efile_to_ecode",
  "generate_efile_from_ecode",
  "generate_efile_from_code",
  "generate_gui_project",
  "compile_efile",
]);

export function abortError(): Error {
  return new DOMException("操作已取消", "AbortError");
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

export async function bindAgentNativeCommand(
  command: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  if (!AGENT_PERMISSION_COMMANDS.has(command)) return args;
  const permission = args.agentPermission;
  if (!permission || typeof permission !== "object" || Array.isArray(permission)) return args;
  const { scopeId, callId } = permission as Record<string, unknown>;
  if (typeof scopeId !== "string" || typeof callId !== "string") return args;
  throwIfAborted(signal);

  const {
    agentPermission: _permission,
    commandId: _commandId,
    requestId: _requestId,
    request_id: _request_id,
    ...payload
  } = args;
  const response = await invoke<{ commandId: string }>("agent_runtime_request", {
    input: {
      operation: "scope.command.open",
      scopeId,
      callId,
      command,
      payload,
    },
  });
  throwIfAborted(signal);
  if (!response?.commandId) throw new Error("原生命令许可签发失败");
  return {
    ...args,
    commandId: response.commandId,
    agentPermission: { ...(permission as Record<string, unknown>), commandId: response.commandId },
  };
}

export async function abortable<T>(promise: Promise<T>, signal?: AbortSignal, onCancel?: () => void): Promise<T> {
  let cancel = () => {};
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      cancel = () => { onCancel?.(); reject(abortError()); };
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
    })]);
  } finally { signal?.removeEventListener("abort", cancel); }
}

/** Cancel the backend task as well as the caller's wait. Late replies are ignored. */
export async function invokeTask<T>(
  command: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  const authorizedArgs = await bindAgentNativeCommand(command, args, signal);
  throwIfAborted(signal);
  if (!signal) return invoke<T>(command, authorizedArgs);
  const requestId = crypto.randomUUID();
  let onAbort: () => void = () => {};
  try {
    const request = invoke<T>(command, { ...authorizedArgs, requestId });
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => {
        void invoke("cancel_agent_task", { requestId }).catch(() => {});
        reject(abortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    return await Promise.race([request, cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
