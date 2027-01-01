import assert from 'node:assert/strict';
import { importMcpServers } from '../src/lib/mcp-json.ts';

const stdio = importMcpServers(JSON.stringify({ mcpServers: { fs: { command: 'npx', args: ['-y', 'pkg'], env: { A: '1' } } } }), []);
assert.equal(stdio.added, 1);
assert.equal(stdio.servers[0].transport, 'stdio');
assert.equal(stdio.servers[0].name, 'fs');
assert.deepEqual(stdio.servers[0].args, ['-y', 'pkg']);
assert.equal(stdio.servers[0].env.A, '1');
assert.deepEqual(stdio.importedIds, [stdio.servers[0].id]);

const vscode = importMcpServers(JSON.stringify({ servers: { x: { type: 'stdio', command: 'node' } } }), []);
assert.equal(vscode.servers[0].transport, 'stdio');

const http = importMcpServers(JSON.stringify({ url: 'https://example.com/mcp', headers: { Authorization: 'Bearer t' } }), []);
assert.equal(http.servers[0].transport, 'http');
assert.equal(http.servers[0].url, 'https://example.com/mcp');
assert.equal(http.servers[0].headers.Authorization, 'Bearer t');

const array = importMcpServers(JSON.stringify([{ name: 'a', command: 'node' }, { name: 'b', url: 'https://b/mcp' }]), []);
assert.equal(array.added, 2);
assert.equal(array.servers[1].transport, 'http');

const masked = '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022';
const existing = [{ id: 'fs', name: 'fs', enabled: true, transport: 'stdio', command: 'npx', args: [], cwd: '', env: { A: 'old' }, url: '', headers: {}, allowedTools: [], readOnlyTools: [] }];
const updated = importMcpServers(JSON.stringify({ mcpServers: { fs: { command: 'npx', args: ['-y', 'next'], env: { A: masked } } } }), existing);
assert.equal(updated.updated, 1);
assert.equal(updated.added, 0);
assert.equal(updated.servers.length, 1);
assert.equal(updated.servers[0].id, 'fs');
assert.equal(updated.servers[0].env.A, 'old');
assert.deepEqual(updated.servers[0].args, ['-y', 'next']);
assert.deepEqual(updated.importedIds, ['fs']);
const incremental = importMcpServers(JSON.stringify({ name: 'new', command: 'node', args: ['./server.mjs'] }), existing);
assert.deepEqual(incremental.importedIds, [incremental.servers[1].id]);
assert(!incremental.importedIds.includes('fs'), 'untouched servers must not be relocated relative to a new source file');

assert.throws(() => importMcpServers('{oops', []), /JSON 解析失败/);
assert.throws(() => importMcpServers(JSON.stringify({ mcpServers: { broken: { args: [] } } }), []), /没有可导入的服务器/);
assert.throws(() => importMcpServers(JSON.stringify({ hello: 1 }), []), /没有识别到 MCP 服务器/);
console.log('PASS mcp json import: stdio/http shapes, arrays, masked secrets, update-in-place and errors');
