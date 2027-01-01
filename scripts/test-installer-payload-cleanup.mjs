import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { cleanupInstallerPayload } from './cleanup-installer-payload.mjs';

const tempRoot = resolve('.tmp');
await mkdir(tempRoot, { recursive: true });
const fixture = await mkdtemp(join(tempRoot, 'installer-cleanup-'));
try {
  const output = join(fixture, 'src-tauri', 'target', 'installer-ui');
  const staging = join(output, 'payload');
  const external = join(fixture, 'user-data');
  await mkdir(staging, { recursive: true });
  await mkdir(external, { recursive: true });
  await writeFile(join(staging, 'fixture.bin'), 'build-owned');
  await writeFile(join(output, 'payload.7z'), 'compressed');
  await writeFile(join(output, 'window-frame.dll'), 'keep-installer-resource');
  await writeFile(join(external, 'keep.txt'), 'user-data');

  await cleanupInstallerPayload(fixture);
  await assert.rejects(readFile(join(staging, 'fixture.bin')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(output, 'payload.7z')), { code: 'ENOENT' });
  assert.equal(await readFile(join(output, 'window-frame.dll'), 'utf8'), 'keep-installer-resource');
  assert.equal(await readFile(join(external, 'keep.txt'), 'utf8'), 'user-data');

  await writeFile(join(external, 'outside-payload'), 'must survive');
  let symlinkCreated = false;
  try {
    await symlink(external, staging, process.platform === 'win32' ? 'junction' : 'dir');
    symlinkCreated = true;
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES' && error?.code !== 'ENOTSUP') throw error;
  }
  if (symlinkCreated) {
    await assert.rejects(cleanupInstallerPayload(fixture), /拒绝清理链接路径/);
    assert.equal(await readFile(join(external, 'outside-payload'), 'utf8'), 'must survive');
  }
  console.log('PASS installer cleanup removes only owned staging and archive, preserves installer resources and rejects linked output');
} finally {
  const ownedRelative = relative(tempRoot, fixture);
  if (!ownedRelative || ownedRelative.startsWith('..') || resolve(tempRoot, ownedRelative) !== fixture) throw new Error('拒绝清理测试目录之外的路径');
  await rm(fixture, { recursive: true, force: true });
}
