import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectBuildInfo } from './create-build-info.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const builtAt = new Date('2026-12-14T00:00:00.000Z');
const info = await collectBuildInfo(root, builtAt);
assert.equal(info.schemaVersion, 1);
assert.match(info.applicationVersion, /^\d+\.\d+\.\d+$/);
assert.match(info.sourceRevision, /^[a-f0-9]{40}$/);
assert.match(info.sourceChangesSha256, /^[a-f0-9]{64}$/);
assert.equal(info.builtAt, builtAt.toISOString());
assert.equal(typeof info.sourceDirty, 'boolean');
const second = await collectBuildInfo(root, builtAt);
assert.deepEqual(info, second, 'same source tree and build time must have stable identity');
const tempRoot = path.join(root, '.tmp');
await mkdir(tempRoot, { recursive: true });
const fixture = await mkdtemp(path.join(tempRoot, 'build-info-'));
try {
  await mkdir(path.join(fixture, 'src-tauri'), { recursive: true });
  await writeFile(path.join(fixture, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  await writeFile(path.join(fixture, 'src-tauri', 'tauri.conf.json'), JSON.stringify({ version: '1.2.3' }));
  await writeFile(path.join(fixture, 'src-tauri', 'Cargo.toml'), '[package]\nversion = "1.2.3"\n');
  const source = path.join(fixture, 'source.ts');
  await writeFile(source, 'const value = 1;\n');
  const git = (...args) => execFileSync('git', args, { cwd: fixture, stdio: 'ignore' });
  git('init', '--quiet');
  git('add', '.');
  git('-c', 'user.name=Build Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'fixture');
  const clean = await collectBuildInfo(fixture, builtAt);
  assert.equal(clean.sourceDirty, false);
  await writeFile(source, 'const value = 2;\n');
  const trackedChange = await collectBuildInfo(fixture, builtAt);
  assert.equal(trackedChange.sourceDirty, true);
  assert.notEqual(trackedChange.sourceChangesSha256, clean.sourceChangesSha256);
  await writeFile(path.join(fixture, 'untracked.ts'), 'export const extra = true;\n');
  const untrackedChange = await collectBuildInfo(fixture, builtAt);
  assert.equal(untrackedChange.sourceDirty, true);
  assert.notEqual(untrackedChange.sourceChangesSha256, trackedChange.sourceChangesSha256);
} finally {
  const relative = path.relative(tempRoot, fixture);
  if (!relative || relative.startsWith('..') || path.resolve(tempRoot, relative) !== fixture) throw new Error('Refusing to clean outside build-info fixture');
  await rm(fixture, { recursive: true, force: true });
}
console.log('PASS build identity binds version, Git revision, dirty source fingerprint and build time');
