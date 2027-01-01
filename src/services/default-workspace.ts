import { invoke } from "@tauri-apps/api/core";

let defaultWorkspaceRequest: Promise<string> | undefined;
let resolvedDefaultWorkspace: string | undefined;

export function peekDefaultWorkspace(): string | undefined {
  return resolvedDefaultWorkspace;
}

export function getDefaultWorkspace(): Promise<string> {
  if (!defaultWorkspaceRequest) {
    defaultWorkspaceRequest = invoke<string>("default_workspace")
      .then(workspace => {
        resolvedDefaultWorkspace = workspace;
        return workspace;
      })
      .catch(error => {
        defaultWorkspaceRequest = undefined;
        throw error;
      });
  }
  return defaultWorkspaceRequest;
}
