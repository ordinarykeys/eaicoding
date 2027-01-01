import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
for (const [program, args] of [
  ['cargo', ['test', '--offline', '--manifest-path', path.join(root, 'src-tauri/Cargo.toml'), '--lib', 'project_snapshot::']],
  [process.execPath, [path.join(root, 'scripts/test-closed-loop-identity.mjs')]],
]) {
  const result = spawnSync(program, args, { cwd: root, env: process.env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log('PASS production Rust snapshot/restore tests and production TS orchestration with mock IPC');
