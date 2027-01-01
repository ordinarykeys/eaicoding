import { spawn } from 'node:child_process';
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('CLI build requires Windows x64.');
const root = fileURLToPath(new URL('../', import.meta.url));
const run = (command, args, cwd = root) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { cwd, stdio: 'inherit', windowsHide: true });
  child.once('error', reject);
  child.once('exit', code => code === 0 ? resolve() : reject(new Error(`${command} failed: ${code}`)));
});
await run(process.execPath, ['scripts/prepare-model-runtime.mjs']);
const tauri = join(root, 'src-tauri');
const release = process.argv.includes('--release');
await run('cargo', ['build', '--locked', ...(release ? ['--release'] : []), '--example', 'eaicoding', '--target-dir', 'target'], tauri);
const bin = join(tauri, 'target', 'bin');
await mkdir(bin, { recursive: true });
await copyFile(join(tauri, 'target', release ? 'release' : 'debug', 'examples', 'eaicoding.exe'), join(bin, 'eaicoding.exe'));
console.log('Built standalone CLI at src-tauri/target/bin/eaicoding.exe');
