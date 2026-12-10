import { useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { open as openFile } from '@tauri-apps/plugin-dialog';
import { FileArrowUp, X } from '@phosphor-icons/react';
import { Button } from './ui/button';
import { Textarea } from './ui/textarea';
import { importMcpServers } from '@/lib/mcp-json';
import { manageExtensions, type McpServerConfig } from '@/services/agent/extensions';

const EXAMPLE = '{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:/work"]\n    }\n  }\n}';

export function McpJsonImport({ servers, onImport, disabled = false }: {
  servers: McpServerConfig[]; disabled?: boolean;
  onImport: (next: McpServerConfig[], summary: string, sourcePath?: string, importedIds?: string[]) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState('');
  const [sourcePath, setSourcePath] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const selectFile = async () => {
    setBusy(true); setError('');
    try {
      const selected = await openFile({ multiple: false, directory: false, filters: [{ name: 'MCP 配置', extensions: ['json'] }] });
      if (typeof selected !== 'string') return;
      const { result } = await manageExtensions<{ content: string; path: string }>({ action: 'mcp.readSource', path: selected });
      setSource(result.content); setSourcePath(result.path);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  };
  const importServers = async () => {
    setBusy(true); setError('');
    try {
      const result = importMcpServers(source, servers);
      const skipped = result.skipped.length ? '；跳过缺少命令或地址的条目：' + result.skipped.join('、') : '';
      await onImport(result.servers, '已导入 ' + result.added + ' 个、更新 ' + result.updated + ' 个 MCP 服务器，已保存到软件数据目录。' + skipped, sourcePath, result.importedIds);
      setOpen(false); setSource(''); setSourcePath(undefined);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  };
  return (
    <Dialog.Root open={open} onOpenChange={value => { if (!busy) { setOpen(value); setError(''); } }}>
      <Dialog.Trigger asChild><Button variant="outline" disabled={disabled}>导入 MCP 配置</Button></Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="account-signout-overlay" />
        <Dialog.Content className="account-signout-dialog agent-import-dialog" aria-busy={busy}>
          <header>
            <Dialog.Title asChild><h2>导入 MCP 配置</h2></Dialog.Title>
            <Dialog.Close aria-label="关闭导入" disabled={busy}><X size={14} /></Dialog.Close>
          </header>
          <Dialog.Description asChild>
            <p className="agent-import-hint">选择 JSON 文件或粘贴配置，支持 mcpServers、servers、单个服务器和数组。导入后立即保存在本机，删除原配置文件不影响使用。同名服务器会更新。</p>
          </Dialog.Description>
          <div className="agent-import-body">
            <div className="agent-settings-actions"><Button variant="outline" disabled={busy} onClick={() => void selectFile()}><FileArrowUp size={16} />选择 JSON 文件</Button>{sourcePath && <span title={sourcePath}>已读取配置文件</span>}</div>
            <Textarea aria-label="MCP 配置 JSON" rows={12} value={source} disabled={busy} spellCheck={false} placeholder={EXAMPLE} onChange={event => setSource(event.target.value)} />
            <p className="agent-import-hint">本地脚本随导入保存；运行环境和远程服务仍需可用。相对脚本路径请从 JSON 文件导入。</p>
            {error && <p role="alert" className="agent-settings-error">{error}</p>}
          </div>
          <footer>
            <Dialog.Close asChild><button type="button" disabled={busy}>取消</button></Dialog.Close>
            <button type="button" className="account-primary" disabled={busy || !source.trim()} onClick={() => void importServers()}>{busy ? '正在保存…' : '导入并保存'}</button>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
