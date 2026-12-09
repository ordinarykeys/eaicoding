import { invoke } from '@tauri-apps/api/core';

/** The user selected this destination in a save dialog; preserve later external edits. */
export async function saveDialogText(filePath: string, content: string, encoding: string): Promise<void> {
  let expectedHash: string | null = null;
  try {
    const current = await invoke<{ code_hash: string }>('read_text_file_for_agent', { filePath, maxChars: 1 });
    if (!/^[a-f0-9]{64}$/.test(current.code_hash)) throw new Error('无法取得目标文件的版本，请重试保存');
    expectedHash = current.code_hash;
  } catch (error) {
    if (!/^not_found:/.test(String(error))) throw error;
  }
  await invoke('write_text_file', { filePath, content, encoding, expectedHash });
}