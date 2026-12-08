import { useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from '@phosphor-icons/react';
import { Button } from './ui/button';
import { Textarea } from './ui/textarea';
import { importMcpServers } from '@/lib/mcp-json';
import type { McpServerConfig } from '@/services/agent/extensions';

const EXAMPLE = '{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:/work"]\n    }\n  }\n}';

export function McpJsonImport({ servers, onImport }: { servers: McpServerConfig[]; onImport: (next: McpServerConfig[], summary: string) => void }) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState('');
  const [error, setError] = useState('');
  const importServers = () => {
    try {
      const result = importMcpServers(source, servers);
      onImport(result.servers, '已导入 ' + result.added + ' 个、更新 ' + result.updated + ' 个 MCP 服务器，保存设置后生效。');
      setOpen(false);
      setSource('');
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  return (
    <Dialog.Root open={open} onOpenChange={value => { setOpen(value); if (!value) setError(''); }}>
      <Dialog.Trigger asChild>
        <Button variant="outline">从 JSON 导入</Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="account-signout-overlay" />
        <Dialog.Content className="account-signout-dialog agent-import-dialog">
          <header>
            <Dialog.Title asChild><h2>导入 MCP 配置</h2></Dialog.Title>
            <Dialog.Close aria-label="关闭导入"><X size={14} /></Dialog.Close>
          </header>
          <Dialog.Description asChild>
            <p className="agent-import-hint">
              粘贴 MCP 配置 JSON，支持 {'{"mcpServers": {...}}'}、{'{"servers": {...}}'}、单个服务器对象或数组。同名服务器会更新，其余新增。
            </p>
          </Dialog.Description>
          <div className="agent-import-body">
            <Textarea aria-label="MCP 配置 JSON" rows={12} value={source} spellCheck={false} placeholder={EXAMPLE} onChange={event => setSource(event.target.value)} />
            {error && <p role="alert" className="agent-settings-error">{error}</p>}
          </div>
          <footer>
            <Dialog.Close asChild><button type="button">取消</button></Dialog.Close>
            <button type="button" className="account-primary" disabled={!source.trim()} onClick={importServers}>导入</button>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
