import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { delegate } from './cli-client.mjs';
import { getEventListeners, once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appRoot = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'src-tauri', 'target');
const exe = path.join(appRoot, 'bin', 'eaicoding.exe');
const secret = 'cli-test-secret';
const request = (overrides = {}) => ({ protocolVersion: 1, requestId: 'cli-regression-订单', project: '.', task: '读取测试文件并总结。', ...overrides });

function run(args, { cwd = root, env = {}, input = '', timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd, env: { ...process.env, LOCALAPPDATA: fixture, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = ''; let stderr = ''; let settled = false;
    const timer = setTimeout(() => { child.kill(); finish(new Error(`CLI process exceeded ${timeoutMs}ms`)); }, timeoutMs);
    const finish = (error, result) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(result); };
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => finish(error));
    child.once('close', code => finish(null, { code, stdout, stderr }));
    child.stdin.end(input);
  });
}
const cleanEnv = { EAICODING_BASE_URL: '', EAICODING_MODEL: '', EAICODING_API_KEY: 'unused-fixture-key' };
const pythonHost = path.join(root, 'scripts', 'cli-host-python.py');
function runPythonHost(workspace, env, project = '.', task = request().task, flags = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.PYTHON || 'python', [pythonHost, exe, workspace, project, task, ...flags], {
      // Force the legacy Windows console encoding to protect the JSON output boundary.
      cwd: root, env: { ...process.env, LOCALAPPDATA: fixture, PYTHONIOENCODING: 'cp1252', ...env },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = ''; let stderr = ''; let settled = false;
    const finish = (error, result) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(result); };
    const timer = setTimeout(() => { child.kill(); finish(new Error('Python CLI host timed out')); }, 15000);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => finish(error));
    child.once('close', code => finish(null, { code, stdout, stderr }));
  });
}
function parseStream(response, stages) {
  assertNoSecret(response);
  const events = response.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  const { runId } = events[0];
  assert(runId && events.every(event => event.protocolVersion === 1 && event.runId === runId && event.requestId === request().requestId));
  assert.deepEqual(events.map(event => event.type === 'progress' ? `${event.stage}:${event.state}` : event.type), [
    'start', 'project:started', 'project:passed', 'model:started', ...stages, 'result',
  ]);
  assert(!JSON.stringify(events.slice(0, -1)).includes('A-100'));
  return events.at(-1);
}
function parseResult(runResult) {
  assert.equal(runResult.stdout.trim().split(/\r?\n/).length, 1, `expected one JSON line, got: ${runResult.stdout}`);
  return JSON.parse(runResult.stdout);
}
function assertNoSecret(result) { assert(!result.stdout.includes(secret)); assert(!result.stderr.includes(secret)); }

const fixtureRoot = path.join(root, '.tmp');
await mkdir(fixtureRoot, { recursive: true });
const fixture = await mkdtemp(path.join(fixtureRoot, 'cli-regression-'));
const project = path.join(fixture, '工作区 示例');
await mkdir(path.join(project, 'src'), { recursive: true });
const sourcePath = path.join(project, 'src', '订单.txt');
const sourceText = '订单编号：A-100\n状态：待提交\n只读回归标记：绿灯';
await writeFile(sourcePath, sourceText, 'utf8');
const before = await readFile(sourcePath);
const proposal = '仅提交了提案，未落盘，也未编译。';
let mode = 'success'; let calls = 0; let server;
const modelHit = Promise.withResolvers();
const bothStarted = Promise.withResolvers();
let parallelRequests = 0;
try {
  server = createServer(async (req, res) => {
    calls++; req.setEncoding('utf8');
    let body = ''; for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    assert.equal(req.url, '/v1/chat/completions');
    assert(req.headers.authorization?.endsWith(secret), 'model authorization missing');
    assert.equal(payload.model, 'cli-regression-model');
    if (mode === 'error') { res.writeHead(401); res.end(secret); return; }
    if (mode === 'ungrounded') {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '未读取源码' }, finish_reason: 'stop' }] }));
      return;
    }
    if (mode === 'search-empty' && payload.messages.some(message => message.role === 'tool')) {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '在已检查的快照中没有匹配项。' }, finish_reason: 'stop' }] }));
      return;
    }
    if (mode === 'timeout') { setTimeout(() => { if (!res.destroyed) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'late' }, finish_reason: 'stop' }] })); } }, 1800); return; }
    const replies = payload.messages.filter(message => message.role === 'tool');
    if (mode === 'cancel') { modelHit.resolve(res); return; }
    if (mode === 'parallel' && !replies.length) {
      // Neither model may advance until both processes have sent a request.
      if (++parallelRequests === 2) bothStarted.resolve();
      await bothStarted.promise;
    }
    assert(payload.tools.some(tool => tool.function.name === 'search_project'));
    if (mode.startsWith('native-')) {
      const repair = mode === 'native-repair';
      assert.equal(payload.tools.some(tool => tool.function.name === 'edit_file'), repair);
      const action = !replies.length ? ['read_file', { path: 'src/订单.txt' }]
        : repair && replies.length === 1 ? ['edit_file', { path: 'src/订单.txt', oldText: '返回 (“类型错误”)', newText: '返回 (0)' }] : null;
      const message = action ? { role: 'assistant', content: null, tool_calls: [{ id: action[0], type: 'function',
        function: { name: action[0], arguments: JSON.stringify(action[1]) } }] } : { role: 'assistant', content: repair ? proposal : '已检查启动子程序。' };
      res.end(JSON.stringify({ choices: [{ message, finish_reason: action ? 'tool_calls' : 'stop' }] }));
      return;
    }
    if (mode.startsWith('edit')) {
      const exposed = payload.tools.some(tool => tool.function.name === 'edit_file');
      assert.equal(exposed, mode !== 'edit-readonly');
      if (replies.length === 1) {
        const args = { path: mode === 'edit-other' ? 'src/旁路.txt' : 'src/订单.txt', oldText: '待提交', newText: '已确认' };
        const fn = { name: 'edit_file', arguments: JSON.stringify(args) };
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'edit-1', type: 'function', function: fn }] }, finish_reason: 'tool_calls' }] }));
        return;
      }
      if (replies.length === 2) {
        assert.deepEqual(await readFile(sourcePath), before, 'edits must stay staged until completion');
        if (mode === 'edit-error') { res.writeHead(500); res.end('model unavailable'); return; }
        if (mode === 'edit-conflict') await writeFile(sourcePath, '外部修改');
        if (mode === 'edit-locked') {
          mode = 'edit';
          const concurrent = await writeOrder();
          assert.equal(concurrent.code, 5, concurrent.stdout);
          assert.equal(parseResult(concurrent).error.code, 'project_busy');
        }
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: proposal }, finish_reason: 'stop' }] }));
        return;
      }
    }
    const prior = payload.messages.find(message => message.role === 'tool' && String(message.content).includes('只读回归标记：绿灯'));
    let answer;
    if (!prior) {
      const fn = mode === 'search' || mode === 'search-empty'
        ? { name: 'search_project', arguments: JSON.stringify({ query: mode === 'search' ? '回归标记' : '不存在的标记' }) }
        : { name: 'read_file', arguments: JSON.stringify({ path: mode === 'boundary' ? '../outside.txt' : 'src/订单.txt', offset: 1, limit: 10 }) };
      answer = { choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-read-order', type: 'function', function: fn }] }, finish_reason: 'tool_calls' }] };
    } else {
      const order = prior.content.includes('B-200') ? 'B-200' : 'A-100';
      answer = { choices: [{ index: 0, message: { role: 'assistant', content: `文件包含订单编号 ${order}、待提交状态和只读回归标记绿灯。` }, finish_reason: 'stop' }] };
    }
    res.writeHead(200, { 'content-type': payload.stream ? 'text/event-stream' : 'application/json', 'cache-control': 'no-cache' });
    if (!payload.stream || mode === 'search') { res.end(JSON.stringify(answer)); return; }
    for (const choice of answer.choices) res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta: choice.message, finish_reason: choice.finish_reason }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();
  const configured = { EAICODING_BASE_URL: `http://127.0.0.1:${port}/v1`, EAICODING_MODEL: 'cli-regression-model', EAICODING_API_KEY: 'cli-test-secret' };

  const beforeDoctor = calls;
  const doctor = await run(['doctor', '--json'], { env: { ...cleanEnv, ...configured } });
  assert.equal(doctor.code, 0);
  const doctorJson = JSON.parse(doctor.stdout);
  assert(doctorJson && typeof doctorJson === 'object');
  assert.equal(calls, beforeDoctor, 'doctor must not contact the model endpoint');
  assertNoSecret(doctor);

  const profileDir = path.join(fixture, 'com.eaicoding.desktop');
  await mkdir(profileDir);
  await writeFile(path.join(profileDir, 'cli.json'), JSON.stringify({ baseUrl: configured.EAICODING_BASE_URL, model: configured.EAICODING_MODEL }));
  const profileEnv = { ...configured, LOCALAPPDATA: fixture, EAICODING_BASE_URL: undefined, EAICODING_MODEL: undefined };
  const fromFile = await run(['doctor', '--json'], { env: profileEnv });
  assert.equal(parseResult(fromFile).ready, true);
  const incomplete = await run(['doctor', '--json'], { env: { ...profileEnv, EAICODING_MODEL: configured.EAICODING_MODEL } });
  assert.equal(parseResult(incomplete).ready, false);
  assert.equal(calls, beforeDoctor, 'profile checks must be offline');

  const missing = await run(['exec', '--workspace', project, '--json'], { env: cleanEnv, input: JSON.stringify(request()) });
  assert.equal(missing.code, 3, missing.stdout + missing.stderr); assertNoSecret(missing);
  const invalid = await run(['exec', '--workspace', project, '--json'], { env: { ...cleanEnv, ...configured }, input: '{invalid' });
  assert.equal(invalid.code, 2, invalid.stdout + invalid.stderr);

  assert.equal(doctorJson.protocolVersion, 1);
  assert.equal(doctorJson.ready, true);
  assert.equal(doctorJson.capabilities.write, true);
  const invoke = (overrides = {}) => run(['exec', '--workspace', project, '--json'], { env: configured, cwd: fixture, input: JSON.stringify(request(overrides)) });
  const beforeValidation = calls;
  assert.equal((await run(['exec', '--workspace', project, '--allow-write', '--json'], { env: configured })).code, 2);
  for (const options of [{ protocolVersion: 2 }, { baseUrl: configured.EAICODING_BASE_URL }, { task: ' ' }]) {
    const rejected = await invoke(options);
    assert.equal(rejected.code, 2);
    assert.equal(parseResult(rejected).error.code, 'invalid_request');
  }
  const outside = await invoke({ project: '../outside.txt' });
  assert.equal(outside.code, 4);
  assert.equal(parseResult(outside).status, 'denied');
  const link = path.join(project, 'src', 'linked');
  await symlink(fixture, link, 'junction');
  try {
    assert.equal((await invoke()).code, 4, 'must reject a nested junction');
  } finally { await unlink(link); }
  assert.equal(calls, beforeValidation, 'invalid or denied input must never reach a model');

  mode = 'success';
  const success = await run(['exec', '--workspace', project, '--timeout-seconds', '8', '--json'], { env: configured, input: JSON.stringify(request()) });
  assert.equal(success.code, 0, success.stdout + success.stderr);
  const result = parseResult(success);
  assert.equal(result.protocolVersion, 1); assert.equal(result.requestId, 'cli-regression-订单');
  assert.equal(result.status, 'succeeded'); assert.match(result.summary, /订单编号/);
  assert.equal(result.modelSummary, undefined);
  assert(Array.isArray(result.evidence)); assert.deepEqual(result.changedFiles, []);
  assertNoSecret(success);
  assert.deepEqual(await readFile(sourcePath), before, 'read-only delegation changed the source file');

  assert.deepEqual(result.evidence, [{ path: 'src/订单.txt', line: 1, endLine: 3 }]);
  assert.deepEqual(result.checks, { parse: 'not_run', pack: 'not_run', compile: 'not_run' });
  assert.equal(calls - beforeValidation, 2);

  const jsonlArgs = ['exec', '--workspace', project, '--jsonl'];
  assert.equal((await run(['exec', '--workspace', project, '--json', '--jsonl'], { env: configured })).code, 2);
  assert.equal((await run(['doctor', '--jsonl'], { env: configured })).code, 2);
  const invalidStream = await run(jsonlArgs, { env: configured, input: '{}\n' });
  assert.equal(invalidStream.code, 2);
  assert.equal(parseResult(invalidStream).type, 'result');
  assert.equal(parseResult(invalidStream).requestId, null);
  const wrongCancel = { type: 'cancel', requestId: result.requestId, runId: result.runId };
  const stream = await run(jsonlArgs, { env: configured, input: JSON.stringify(request()) + '\r\n' + JSON.stringify(wrongCancel) + '\n' });
  assert.equal(stream.code, 0, stream.stdout + stream.stderr);
  const final = parseStream(stream, ['model:passed']);
  assert.notEqual(final.runId, result.runId);
  assert.deepEqual(final, { ...result, runId: final.runId, type: 'result' });

  const tool = JSON.parse(await readFile(path.join(root, 'docs', 'cli-tool.json'), 'utf8')).function;
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['project', 'task']);
  assert.equal(tool.parameters.additionalProperties, false);
  const other = path.join(fixture, '工作区 B');
  await mkdir(path.join(other, 'src'), { recursive: true });
  await writeFile(path.join(other, 'src', '订单.txt'), sourceText.replace('A-100', 'B-200'));
  const env = process.env;
  try {
    process.env = { ...env, ...configured, LOCALAPPDATA: fixture };
    const options = { cliPath: exe, workspace: project, project: '.', task: request().task };
    mode = 'success';
    const nodeHostResult = await delegate(options);
    assert.equal(nodeHostResult.status, 'succeeded');
    assert(nodeHostResult.requestId && nodeHostResult.runId);
    const pythonSuccess = await runPythonHost(project, configured);
    assert.equal(pythonSuccess.code, 0, pythonSuccess.stderr);
    const pythonResult = JSON.parse(pythonSuccess.stdout);
    assert.equal(pythonResult.status, 'succeeded');
    assert(pythonResult.requestId && pythonResult.runId);
    assert(pythonResult.evidence.some(item => item.path === 'src/订单.txt'), 'Python host must preserve Unicode JSON output');
    const observer = new AbortController();
    const badClient = { ...options, signal: observer.signal };
    await assert.rejects(delegate({ ...badClient, cliPath: path.join(fixture, 'missing.exe') }), { code: 'ENOENT' });
    await assert.rejects(delegate({ ...badClient, onProgress() { throw new Error('callback failed'); } }), /callback failed/);
    assert.equal(getEventListeners(observer.signal, 'abort').length, 0);
    const denied = await delegate({ ...options, project: '../outside' });
    assert.equal(denied.status, 'denied');
    mode = 'cancel';
    const controller = new AbortController();
    const progress = [];
    const cancelled = await delegate({ ...options, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
      onProgress(event) {
        progress.push(event);
        if (event.stage === 'model' && event.state === 'started') modelHit.promise.then(() => controller.abort());
      },
    });
    assert(controller.signal.aborted, 'expected live model progress before cancellation');
    assert.equal(cancelled.status, 'cancelled');
    const pending = await modelHit.promise;
    if (!pending.closed) await once(pending, 'close', { signal: AbortSignal.timeout(3000) });
    mode = 'cancel';
    const pythonCancel = await runPythonHost(project, configured, '.', request().task, ['--cancel']);
    assert.equal(pythonCancel.code, 0, pythonCancel.stdout + pythonCancel.stderr);
    const pythonCancelled = JSON.parse(pythonCancel.stdout);
    assert.equal(pythonCancelled.status, 'cancelled');
    assert(pythonCancelled.requestId && pythonCancelled.runId);
    assert.equal(progress[0].type, 'start');
    assert(progress.every(event => event.runId === cancelled.runId && event.requestId === cancelled.requestId));

    mode = 'parallel';
    const [left, right] = await Promise.all([project, other].map(workspace =>
      delegate({ ...options, workspace, signal: AbortSignal.timeout(10000) })));
    assert.equal(parallelRequests, 2);
    assert.equal(left.status, 'succeeded'); assert.equal(right.status, 'succeeded');
    assert.notEqual(left.runId, right.runId); assert.notEqual(left.requestId, right.requestId);
    assert.match(left.summary, /A-100/); assert.match(right.summary, /B-200/);
  } finally { process.env = env; }

  mode = 'search';
  const search = await invoke({ task: '检索只读回归标记。' });
  assert.equal(search.code, 0, search.stdout);
  assert.deepEqual(parseResult(search).evidence, [{ path: 'src/订单.txt', line: 3 }]);

  mode = 'search-empty';
  const emptySearch = await invoke({ task: '检索不存在的标记。' });
  assert.equal(emptySearch.code, 0, emptySearch.stdout);
  assert.deepEqual(parseResult(emptySearch).evidence, [], 'a completed zero-hit search is a valid grounded result');
  assert.equal(parseResult(emptySearch).truncated, false);

  mode = 'ungrounded';
  const ungrounded = await invoke();
  assert.equal(ungrounded.code, 5);
  assert.deepEqual(parseResult(ungrounded).evidence, []);
  mode = 'error';
  const error = await invoke();
  assert.equal(error.code, 5);
  assertNoSecret(error);

  mode = 'boundary';
  const denied = await run(['exec', '--workspace', project, '--json'], { env: configured, input: JSON.stringify(request({ requestId: 'cli-boundary' })) });
  assert.equal(denied.code, 4, denied.stdout + denied.stderr);
  assert.equal(parseResult(denied).status, 'denied'); assertNoSecret(denied);

  mode = 'timeout';
  const timed = await run(['exec', '--workspace', project, '--timeout-seconds', '1', '--json'], { env: configured, input: JSON.stringify(request({ requestId: 'cli-timeout' })), timeoutMs: 10000 });
  assert.equal(timed.code, 6, timed.stdout + timed.stderr);
  assert.equal(parseResult(timed).status, 'timed_out'); assertNoSecret(timed);
  const timedStream = await run([...jsonlArgs, '--timeout-seconds', '1'], { env: configured, input: JSON.stringify(request()) });
  assert.equal(timedStream.code, 6);
  assert.equal(parseStream(timedStream, []).status, 'timed_out');
  mode = 'timeout';
  const savedEnv = process.env;
  let nodeTimed;
  try {
    process.env = { ...savedEnv, ...configured, LOCALAPPDATA: fixture };
    nodeTimed = await delegate({ cliPath: exe, workspace: project, project: '.', task: request().task, timeoutSeconds: 1 });
  } finally { process.env = savedEnv; }
  assert.equal(nodeTimed.status, 'timed_out');
  assert(nodeTimed.requestId && nodeTimed.runId);
  const pythonTimed = await runPythonHost(project, configured, '.', request().task, ['--timeout-seconds', '1']);
  assert.equal(pythonTimed.code, 0, pythonTimed.stdout + pythonTimed.stderr);
  const pythonTimedResult = JSON.parse(pythonTimed.stdout);
  assert.equal(pythonTimedResult.status, 'timed_out');
  assert(pythonTimedResult.requestId && pythonTimedResult.runId);
  assert.deepEqual(await readFile(sourcePath), before, 'timed-out read-only delegation changed the source file');
  const projectConfig = path.join(project, 'project');
  await mkdir(projectConfig);
  const file = 'src/订单.txt';
  const untouched = path.join(project, 'src', '旁路.txt');
  await writeFile(untouched, before);
  const sourceFiles = [file, 'src/旁路.txt'].map(relativePath => ({ relativePath, logicalName: path.basename(relativePath, '.txt') }));
  const meta = JSON.stringify({ formatVersion: 8, sourceFileKind: 'e', sourceFiles, formFiles: [] });
  await writeFile(path.join(projectConfig, '_meta.json'), meta);
  await writeFile(path.join(projectConfig, '.module.json'), JSON.stringify({ projectName: '订单', dependencies: [] }));
  await writeFile(path.join(project, 'info.json'), JSON.stringify({ version: 1, sourceFileKind: 'e', sourceFileName: '订单.e' }));
  const authorized = (...flags) => run(['exec', '--workspace', project, ...flags, '--json'], { env: configured, input: JSON.stringify(request({ task: '确认订单。' })) });
  function writeOrder() { return authorized('--allow-write', 'src\\订单.txt'); }
  const policy = path.join(profileDir, 'cli-policy.json');
  const beforeGrants = calls;
  for (const bad of ['project/_meta.json', '../escape.txt', 'info.json', 'src/*.txt']) {
    const rejected = await authorized('--allow-write', bad);
    assert.equal(rejected.code, 4, rejected.stdout);
  }
  await writeFile(policy, JSON.stringify({ allowWrite: false, allowBuild: false }));
  assert.equal((await writeOrder()).code, 4);
  assert.equal((await authorized('--build')).code, 4);
  const restricted = parseResult(await run(['doctor', '--json'], { env: configured }));
  assert.equal(restricted.capabilities.write, false);
  assert.equal(restricted.capabilities.build, false);
  await writeFile(policy, '{bad');
  assert.equal((await writeOrder()).code, 4);
  await unlink(policy);
  assert.equal(calls, beforeGrants, 'policy and grant failures cannot reach the model');
  for (const [scenario, code] of [['edit-readonly', 4], ['edit-other', 4], ['edit-error', 5], ['edit-conflict', 5]]) {
    mode = scenario;
    const failed = mode === 'edit-readonly' ? await invoke() : await writeOrder();
    const receipt = parseResult(failed);
    assert.equal(failed.code, code, scenario + failed.stdout);
    assert.deepEqual(receipt.changedFiles, []);
    if (mode !== 'edit-readonly') {
      assert.match(receipt.summary, /未写入文件/);
      assert(receipt.summary.includes(receipt.error.message));
    }
    if (mode === 'edit-conflict') {
      assert.equal(receipt.error.code, 'write_conflict');
      assert.equal(await readFile(sourcePath, 'utf8'), '外部修改');
      await writeFile(sourcePath, before);
    }
    assert.deepEqual(await readFile(sourcePath), before);
  }
  mode = 'success';
  const noEdit = parseResult(await writeOrder());
  assert.equal(noEdit.status, 'succeeded');
  assert.match(noEdit.summary, /未写入文件/);
  assert.match(noEdit.modelSummary, /订单编号/);
  mode = 'edit-locked';
  const written = await writeOrder();
  assert.equal(written.code, 0, written.stdout);
  assert.equal(mode, 'edit', 'missing concurrency check');
  const saved = parseResult(written);
  assert.deepEqual(saved.changedFiles, [file]);
  assert.equal(saved.checks.compile, 'not_run');
  assert.match(saved.summary, /已写入 1 个文件.*编译未执行/);
  assert.equal(saved.modelSummary, proposal);
  assert(!saved.summary.includes('未落盘'));
  assert.equal(await readFile(sourcePath, 'utf8'), sourceText.replace('待提交', '已确认'));
  assert.deepEqual(await readFile(untouched), before);
  assert.equal(await readFile(path.join(projectConfig, '_meta.json'), 'utf8'), meta);
  assertNoSecret(written);
  if (doctorJson.capabilities.build) {
    await writeFile(path.join(projectConfig, '.module.json'), JSON.stringify({ dependencies: [{ path: 'missing.ec' }] }));
    await writeFile(sourcePath, before);
    const missingDep = await authorized('--allow-write', file, '--build');
    const receipt = parseResult(missingDep);
    assert.equal(missingDep.code, 5, missingDep.stdout);
    assert.equal(receipt.error.code, 'missing_dependency');
    assert.equal(receipt.diagnostics[0].code, 'missing_dependency');
    assert.deepEqual(receipt.checks, { parse: 'not_run', pack: 'not_run', compile: 'not_run' });
    assert.deepEqual(receipt.changedFiles, [file]);
    assert.match(receipt.summary, /已写入 1 个文件.*回包未执行.*编译未执行/);
    assert(receipt.summary.includes(receipt.error.message));
    assert.deepEqual(receipt.artifacts, []);
    assert.equal(await readFile(sourcePath, 'utf8'), sourceText.replace('待提交', '已确认'));
  }
  if (process.env.EAICODING_CLI_NATIVE === '1') {
    assert(doctorJson.capabilities.build, 'bundled build tools unavailable');
    const key = 'class:订单';
    const projectMeta = { formatVersion: 8, sourceFileKind: 'e', projectSubsystem: 'console',
      programTextFormat: 'ide-literals-v1', programIdentityFormat: 'native-views-v1', programCallFormat: 'provenance-v1',
      constantTextFormat: 'ide-long-text-v1', folderAllocatedKey: 0, folders: [], rootChildKeys: [key], formFiles: [], windowBindings: [],
      sourceFiles: [{ key, relativePath: file, logicalName: '订单', literalFormat: 'ide', callBindings: false, identityBindings: false }],
      systemInfo: { compileMajor: 5, compileMinor: 6, compileType: 1, extensionBytes: [], fileType: 1, reserved: Array(8).fill(0),
        unknown1: 1, unknown2: 1, unknown3: 0, unknownType: 458753 } };
    const moduleInfo = { projectName: '订单', versionText: '1.7', sourcePath: '', dependencies: [{ kind: 'elib', name: '系统核心支持库',
      fileName: 'krnln', guid: 'd09f2340818511d396f6aaf844c7e325', versionText: '5.7', path: '', reExport: false,
      localWorkspace: 'elib/系统核心支持库.txt', resolvedPath: path.join(fixture, '原导出环境', 'lib', 'krnln.fne') }] };
    for (const name of ['.source_identity.json', '.call_bindings.json']) {
      await writeFile(path.join(projectConfig, name), JSON.stringify({ formatVersion: 1, pages: {} }));
    }
    const modulePath = path.join(projectConfig, '.module.json');
    const exportedModule = '\ufeff' + JSON.stringify(moduleInfo);
    await writeFile(modulePath, exportedModule);
    await mkdir(path.join(project, 'elib'));
    await writeFile(path.join(project, moduleInfo.dependencies[0].localWorkspace), '系统核心支持库');
    for (const kind of ['image', 'audio', 'text']) {
      await mkdir(path.join(project, kind));
      const list = kind === 'text' ? { formatVersion: 1, constants: [] } : { items: [] };
      await writeFile(path.join(project, kind, 'list.json'), JSON.stringify(list));
    }
    for (const name of ['全局变量', '数据类型', 'DLL声明', '常量']) {
      await writeFile(path.join(project, 'src', '.' + name + '.txt'), '\ufeff');
    }
    await unlink(untouched);
    const broken = '\ufeff.版本 2\r\n.程序集 订单\r\n.子程序 _启动子程序, 整数型\r\n返回 (“类型错误”)\r\n';
    await writeFile(sourcePath, broken);
    const build = async (scenario, expected, pack, compile) => {
      mode = 'native-' + scenario;
      const args = scenario === 'repair' ? ['--allow-write', file] : [];
      const response = await run(['exec', '--workspace', fixture, ...args, '--build', '--timeout-seconds', '180', scenario === 'pack' ? '--json' : '--jsonl'], {
        env: { ...configured, TMP: fixture, TEMP: fixture }, timeoutMs: 190000,
        input: JSON.stringify(request({ project: path.basename(project), task: '检查启动程序，按授权修复返回值类型。' })),
      });
      assertNoSecret(response);
      const receipt = scenario === 'pack' ? parseResult(response) : parseStream(response, [
        'model:passed', ...(scenario === 'repair' ? ['write:started', 'write:passed'] : []),
        'pack:started', 'pack:passed', 'compile:started', `compile:${compile}`,
      ]);
      assert.equal(await readFile(modulePath, 'utf8'), exportedModule, 'build changed the exported dependency manifest');
      assert.equal(response.code, expected ? 5 : 0, response.stdout);
      assert.equal(receipt.error?.code, expected, response.stdout);
      assert.deepEqual(receipt.checks, { parse: 'not_run', pack, compile });
      assert.deepEqual(receipt.changedFiles, scenario === 'repair' ? [file] : []);
      if (expected) {
        assert.equal(receipt.diagnostics[0].code, expected);
        assert.match(receipt.summary, scenario === 'pack' ? /回包失败.*编译未执行/ : /回包通过.*编译失败/);
      } else {
        assert.match(receipt.summary, /已写入 1 个文件.*回包通过.*编译通过/);
        assert.equal(receipt.modelSummary, proposal);
        assert(!receipt.summary.includes('未落盘'));
      }
      assert.deepEqual(receipt.artifacts.map(a => a.kind), ['pack', 'compile'].filter(k => receipt.checks[k] === 'passed'));
      for (const artifact of receipt.artifacts) {
        assert.equal(path.dirname(artifact.path), path.join(fixture, 'eaicoding-build-' + receipt.runId));
        assert((await readFile(artifact.path)).length > 0);
      }
    };
    await writeFile(path.join(projectConfig, '_meta.json'), JSON.stringify({ ...projectMeta, sourceFiles: [{ relativePath: 'src/缺失.txt' }] }));
    await build('pack', 'pack_failed', 'failed', 'not_run');
    await writeFile(path.join(projectConfig, '_meta.json'), JSON.stringify(projectMeta));
    await build('compile', 'compile_failed', 'passed', 'failed');
    assert.equal(await readFile(sourcePath, 'utf8'), broken);
    await build('repair', undefined, 'passed', 'passed');
    assert.equal(await readFile(sourcePath, 'utf8'), broken.replace('“类型错误”', '0'));
    process.stdout.write('Native CLI pack failure, compile failure, authorized repair and rebuild passed.\n');
  }
  process.stdout.write('CLI regression tests passed (native CLI plus Node/Python host calls, cancellation, terminal status, timeout).\n');
} finally {
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await rm(fixture, { recursive: true, force: true });
}
