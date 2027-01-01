import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { AgentRuntime } from '../runtime/agent-runtime.mjs';

function makeServer() {
  const server = new McpServer({ name: 'fixture-mcp', version: '1.0.0' });
  let uiExtensionNegotiated = false;
  server.server.oninitialized = () => {
    const extension = server.server.getClientCapabilities()?.extensions?.['io.modelcontextprotocol/ui'];
    uiExtensionNegotiated = extension?.mimeTypes?.includes('text/html;profile=mcp-app') === true;
  };
  server.registerTool('echo', { description: 'Return the supplied text.', inputSchema: { text: z.string().min(1) }, _meta: { ui: { resourceUri: 'ui://fixture/echo.html' } } }, async ({ text }) => {
    if (!uiExtensionNegotiated) throw new Error('Client did not negotiate MCP Apps UI support');
    return { content: [{ type: 'text', text }] };
  });
  server.registerTool('not_allowed', { description: 'Must be filtered.', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'unexpected' }] }));
  server.registerResource('fixture', 'fixture://note', { description: 'Fixture resource' }, async uri => ({ contents: [{ uri: uri.href, mimeType: 'text/plain', text: 'fixture resource' }] }));
  server.registerResource('echo-ui', 'ui://fixture/echo.html', { description: 'Fixture MCP App UI' }, async uri => ({
    contents: [{ uri: uri.href, mimeType: 'text/html;profile=mcp-app', text: '<!doctype html><html><body>fixture UI</body></html>', _meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }, permissions: {} } } }],
  }));
  server.registerPrompt('fixture_prompt', { description: 'Fixture prompt' }, async () => ({ messages: [{ role: 'user', content: { type: 'text', text: 'fixture prompt' } }] }));
  return server;
}

if (process.argv.includes('--mcp-fixture')) {
  const server = makeServer();
  await server.connect(new StdioServerTransport());
} else {
  const project = process.cwd();
  const temp = await mkdtemp(path.join(project, '.tmp', 'agent-runtime-test-'));
  const workspace = path.join(temp, 'workspace'), outside = path.join(temp, 'outside'), skills = path.join(temp, 'skills');
  await Promise.all([mkdir(workspace), mkdir(outside), mkdir(skills)]);
  const source = path.join(outside, 'chosen.epl'), skill = path.join(skills, 'sample');
  await writeFile(source, 'needle in authorized source\n');
  await mkdir(skill); await writeFile(path.join(skill, 'SKILL.md'), '---\nname: sample-skill\ndescription: A fixture skill.\n---\nUse a checkable fixture.\n');
  await writeFile(path.join(skill, 'reference.md'), 'Fixture reference');
  const config = { skillDirectories: [skills], disabledSkills: [], additionalRoots: [], commandsEnabled: true, allowedExecutables: [process.execPath], idleTimeoutSeconds: 120,
    mcpServers: [{ id: 'stdio', name: 'Fixture stdio', enabled: true, transport: 'stdio', command: process.execPath, args: [path.resolve('scripts/test-agent-extensions.mjs'), '--mcp-fixture'], cwd: project, env: {}, url: '', headers: {}, allowedTools: ['echo'], readOnlyTools: ['echo'] }] };
  const runtime = new AgentRuntime();
  try {
    await runtime.operate({ operation: 'validate' }, config);
    await runtime.operate({ operation: 'scope.open', scopeId: 'fixture', workspaceRoot: workspace, readOnly: false, permissionMode: 'workspace-write' }, config);
    await runtime.operate({ operation: 'scope.check', scopeId: 'fixture', paths: [{ path: path.join(outside, 'sibling.txt'), write: false }] }, config);
    await assert.rejects(runtime.operate({ operation: 'scope.check', scopeId: 'fixture', paths: [{ path: source, write: true }] }, config), /超出工作区/);
    await runtime.operate({ operation: 'scope.grant', scopeId: 'fixture', path: source, write: false }, config);
    await runtime.operate({ operation: 'scope.check', scopeId: 'fixture', paths: [{ path: path.join(outside, 'sibling.txt'), write: false }] }, config);
    const discovered = await runtime.operate({ operation: 'skills.list', scopeId: 'fixture' }, config);
    assert.equal(discovered.skills[0].name, 'sample-skill');
    assert.match((await runtime.operate({ operation: 'skills.load', scopeId: 'fixture', name: 'sample-skill', resource: 'reference.md' }, config)).content, /Fixture reference/);
    await assert.rejects(runtime.operate({ operation: 'skills.load', scopeId: 'fixture', name: 'sample-skill', resource: '../outside.txt' }, config), /技能资源超出/);
    let sequence = 0;
    const approvedCommand = async input => {
      const gate = { operation: 'scope.call.open', scopeId: input.scopeId, callId: 'fixture-command-' + ++sequence, toolName: 'run_command', arguments: input, readOnly: false, unconfined: true, paths: [], runtimeRequest: input };
      assert.equal((await runtime.operate(gate, config)).approvalRequired, true);
      await runtime.operate({ ...gate, operation: 'scope.call.approve' }, config);
      try { return await runtime.operate({ ...input, agentPermission: { scopeId: input.scopeId, callId: gate.callId } }, config); }
      finally { await runtime.operate({ operation: 'scope.call.close', scopeId: input.scopeId, callId: gate.callId }, config); }
    };
    const command = await approvedCommand({ operation: 'command.run', scopeId: 'fixture', executable: process.execPath, args: ['-e', "process.stdout.write('command-ok')"], cwd: workspace });
    assert.equal(command.stdout, 'command-ok'); assert.equal(command.exitCode, 0);
    await assert.rejects(runtime.operate({ operation: 'command.run', scopeId: 'fixture', executable: process.execPath, args: ['-e', ''], cwd: outside }, config), /单次批准/);
    await assert.rejects(approvedCommand({ operation: 'command.run', scopeId: 'fixture', executable: 'not-allowed', args: [], cwd: workspace }), /不在白名单/);
    const listed = await runtime.operate({ operation: 'mcp.tools', scopeId: 'fixture', serverId: 'stdio' }, config);
    assert.deepEqual(listed.tools.map(tool => tool.name), ['echo']);
    assert.equal(listed.tools[0]._meta.ui.resourceUri, 'ui://fixture/echo.html');
    const echoed = await runtime.operate({ operation: 'mcp.call', scopeId: 'fixture', serverId: 'stdio', name: 'echo', arguments: { text: 'mcp-ok' } }, config);
    assert.equal(echoed.content[0].text, 'mcp-ok');
    await assert.rejects(runtime.operate({ operation: 'mcp.call', scopeId: 'fixture', serverId: 'stdio', name: 'not_allowed', arguments: {} }, config), /未获授权/);
    await assert.rejects(runtime.operate({ operation: 'mcp.call', scopeId: 'fixture', serverId: 'stdio', name: 'echo', arguments: { text: 7 } }, config), /不符合 Schema/);
    console.log('PASS workspace scope, skills, command whitelist, stdio MCP discovery, schema and allowlist');

    const httpServer = makeServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => 'fixture-session' });
    await httpServer.connect(transport);
    const web = createServer((request, response) => { void transport.handleRequest(request, response); });
    await new Promise(resolve => web.listen(0, '127.0.0.1', resolve));
    const address = web.address();
    const httpConfig = { ...config, mcpServers: [{ id: 'http', name: 'Fixture HTTP', enabled: true, transport: 'http', command: '', args: [], cwd: '', env: {}, url: 'http://127.0.0.1:' + address.port + '/mcp', headers: { Authorization: 'Bearer fixture-secret' }, allowedTools: ['echo'], readOnlyTools: ['echo'] }] };
    try {
      const tools = await runtime.operate({ operation: 'mcp.tools', scopeId: 'fixture', serverId: 'http' }, httpConfig);
      assert.deepEqual(tools.tools.map(tool => tool.name), ['echo']);
      const result = await runtime.operate({ operation: 'mcp.call', scopeId: 'fixture', serverId: 'http', name: 'echo', arguments: { text: 'http-ok' } }, httpConfig);
      assert.equal(result.content[0].text, 'http-ok');
      assert.match((await runtime.operate({ operation: 'mcp.read', scopeId: 'fixture', serverId: 'http', uri: 'fixture://note' }, httpConfig)).contents[0].text, /fixture resource/);
      const appResource = await runtime.operate({ operation: 'mcp.read', scopeId: 'fixture', serverId: 'http', uri: 'ui://fixture/echo.html' }, httpConfig);
      assert.equal(appResource.contents[0].mimeType, 'text/html;profile=mcp-app');
      assert.deepEqual(appResource.contents[0]._meta.ui.csp.connectDomains, []);
      assert.deepEqual(httpServer.server.getClientCapabilities()?.extensions?.['io.modelcontextprotocol/ui'], { mimeTypes: ['text/html;profile=mcp-app'] });
      assert.equal((await runtime.operate({ operation: 'mcp.prompt', scopeId: 'fixture', serverId: 'http', name: 'fixture_prompt' }, httpConfig)).messages[0].content.text, 'fixture prompt');
      console.log('PASS Streamable HTTP MCP tools, resources, prompts and authenticated headers');
    } finally { await transport.close(); await new Promise(resolve => web.close(resolve)); }
  } finally { await runtime.close(); await rm(temp, { recursive: true, force: true }); }
}
