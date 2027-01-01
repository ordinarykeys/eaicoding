import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function git(root, args, encoding = 'utf8') {
  const result = spawnSync('git', args, { cwd: root, encoding, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${String(result.stderr || '').trim()}`);
  return result.stdout;
}

export async function collectBuildInfo(root, builtAt = new Date()) {
  root = resolve(root);
  const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const tauriConfig = JSON.parse(await readFile(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const cargo = await readFile(join(root, 'src-tauri', 'Cargo.toml'), 'utf8');
  const cargoVersion = cargo.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  if (tauriConfig.version !== packageJson.version || cargoVersion !== packageJson.version) {
    throw new Error('package.json、Tauri 与 Cargo 版本不一致，不能记录构建身份');
  }
  const revision = git(root, ['rev-parse', 'HEAD']).trim();
  const status = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], 'buffer');
  const diff = git(root, ['diff', '--binary', 'HEAD'], 'buffer');
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z'], 'buffer')
    .toString('utf8').split('\0').filter(Boolean).sort();
  const digest = createHash('sha256').update(diff);
  for (const file of untracked) {
    digest.update(file).update('\0').update(await readFile(join(root, file)));
  }
  return {
    schemaVersion: 1,
    applicationVersion: packageJson.version,
    sourceRevision: revision,
    sourceDirty: status.length > 0,
    sourceChangesSha256: digest.digest('hex'),
    builtAt: builtAt.toISOString(),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const output = join(root, 'src-tauri', 'target', 'build-info.json');
  const target = resolve(root, 'src-tauri', 'target');
  if (dirname(output) !== target) throw new Error('Build info output escaped the Tauri target directory');
  await mkdir(target, { recursive: true });
  const info = await collectBuildInfo(root);
  await writeFile(output, JSON.stringify(info, null, 2) + '\n', 'utf8');
  console.log(`Prepared build identity ${info.sourceRevision.slice(0, 12)}${info.sourceDirty ? ' with local changes' : ''}`);
}
