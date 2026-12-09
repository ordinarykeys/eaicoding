import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const eRoot = path.resolve(process.argv[2] || path.join(root, '.tmp/yi-fixes/exui/eroot'));
const evidence = path.join(root, 'out/yi-fixes');
const fixture = path.join(root, '.tmp/yi-fixes/exui/production-' + crypto.randomUUID());
fs.mkdirSync(evidence, { recursive: true });
const utf8 = new TextDecoder('utf-8', { fatal: true });
function text(bytes) { try { return utf8.decode(bytes); } catch { return new TextDecoder('gbk').decode(bytes); } }
function run(name, exe, args, cwd = root, env = process.env, accepted = [0]) {
  const result = spawnSync(exe, args, { cwd, env, windowsHide: true, timeout: 180000, maxBuffer: 16 * 1024 * 1024 });
  const stdout = text(result.stdout || Buffer.alloc(0)), stderr = text(result.stderr || Buffer.alloc(0));
  fs.writeFileSync(path.join(evidence, name + '.stdout.bin'), result.stdout || Buffer.alloc(0));
  fs.writeFileSync(path.join(evidence, name + '.stderr.bin'), result.stderr || Buffer.alloc(0));
  fs.writeFileSync(path.join(evidence, name + '.log'), stdout + String.fromCharCode(10) + stderr);
  if (result.error || !accepted.includes(result.status)) throw new Error(name + ': status=' + result.status + ' ' + (result.error?.message || '') + String.fromCharCode(10) + stderr + stdout);
  return { stdout, stderr, status: result.status };
}
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
assert(fs.existsSync(path.join(eRoot, 'lib/ExuiKrnln.fne')), 'EXUI runtime is required');
run('exui-production-cargo', 'cargo', ['test', '--offline', '--lib', 'gui_project::tests::exui_gui_fixture', '--', '--ignored', '--exact'], path.join(root, 'src-tauri'), { ...process.env, EAICODING_EXUI_SMOKE_DIR: fixture, EAICODING_EXUI_SMOKE_E_ROOT: eRoot });
const binding = JSON.parse(fs.readFileSync(path.join(fixture, 'exui-binding.json'), 'utf8'));
assert.equal(binding.file_sha256, hash(path.join(eRoot, 'lib/ExuiKrnln.fne')));
assert(!binding.key.endsWith('.'), 'library key must not have a trailing dot');
const converter = path.join(root, 'src-tauri/resources/eagent-tools/e2txt/e2txt.exe');
const source = fixture + '.e', roundtrip = fixture + '-roundtrip', exe = fixture + '.exe';
const baseArgs = ['-log', '-enc', 'UTF-8', '-ns', '2', '-e'];
const badLog = value => /\[(?:错误|ERROR|FATAL)\]|^(?:ERR|ERROR|FATAL):/mi.test(value);
for (const [mode, input, output] of [['t2e', fixture, source], ['e2t', source, roundtrip]]) {
  const result = run('exui-production-' + mode, converter, [...baseArgs, '-src', input, '-dst', output, '-mode', mode], path.dirname(converter));
  assert(!badLog(result.stdout + result.stderr), 'e2txt parser error; inspect exui-production-' + mode + '.log');
  assert((result.stdout + result.stderr).includes('SUCC:'), 'e2txt success marker absent');
}
const json = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const form = json(path.join(roundtrip, '窗口/_启动窗口.form.json'));
const flatten = values => values.flatMap(value => [value, ...flatten(value.Children || [])]);
const types = flatten(form.Controls).map(value => value.DataType);
for (const type of ['窗口', '窗口EX', '按钮EX', '编辑框EX']) assert(types.includes(type), 'roundtrip lost ' + type);
assert(!types.some(type => /未知/.test(type)), 'unknown support library type');
const code = fs.readFileSync(path.join(roundtrip, '代码/窗口程序集__启动窗口.form.e.txt'), 'utf8');
for (const item of ['标题', '内容', '鼠标左键单击, 整数型', '.参数 坐标x, 整数型', '.参数 保留参数2, 整数型', '_启动窗口.标题', '返回 (0)']) assert(code.includes(item), 'roundtrip lost ' + item);
const entry = fs.readFileSync(path.join(roundtrip, '代码/程序集1.static.e.txt'), 'utf8');
assert(entry.includes('载入 (_启动窗口, , 真)'), 'GUI startup lost');
const compiled = run('exui-production-ecl', path.join(root, 'src-tauri/resources/eagent-tools/ecl/ecl.exe'), ['make', source, exe, '-epath', path.join(eRoot, 'e.exe'), '-nologo', '-d'], path.join(root, 'src-tauri/resources/eagent-tools/ecl'), process.env, [0, 1]);
assert(fs.existsSync(exe), 'compiler did not create this invocation output');
const pe = fs.readFileSync(exe);
assert(pe.length >= 64 && pe.readUInt16LE(0) === 0x5a4d, 'missing MZ');
const peOffset = pe.readUInt32LE(60);
assert(peOffset + 4 <= pe.length && pe.readUInt32LE(peOffset) === 0x4550, 'missing PE signature');
const runtimeExe = path.join(eRoot, 'lib', path.basename(exe));
fs.copyFileSync(exe, runtimeExe);
const result = { passed: true, fixture, source, source_sha256: hash(source), executable: exe, executable_sha256: hash(exe), runtime_executable: runtimeExe, bytes: pe.length, binding, types, compiler_exit: compiled.status, runtime_verified: false };
fs.writeFileSync(path.join(evidence, 'exui-production-result.json'), JSON.stringify(result, null, 2));
console.log('PASS production EXUI generator, production FNE binding, converter roundtrip and PE compile');
console.log(JSON.stringify(result, null, 2));
