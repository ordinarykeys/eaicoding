import { lstat, rm, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

async function rejectLinkedOutput(path) {
  try {
    if ((await lstat(path)).isSymbolicLink()) throw new Error(`拒绝清理链接路径：${path}`);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

export async function cleanupInstallerPayload(projectRoot) {
  const root = resolve(projectRoot);
  const target = resolve(root, 'src-tauri', 'target');
  const output = resolve(target, 'installer-ui');
  const staging = resolve(output, 'payload');
  const archive = resolve(output, 'payload.7z');
  if (dirname(output) !== target || dirname(staging) !== output || dirname(archive) !== output) {
    throw new Error('安装器中间文件路径超出预期构建目录');
  }

  const realTarget = await realpath(target);
  const realOutput = await realpath(output).catch(error => {
    if (error?.code === 'ENOENT') return output;
    throw error;
  });
  const outputRelative = relative(realTarget, realOutput);
  if (!outputRelative || outputRelative === '..' || outputRelative.startsWith('..' + sep) || resolve(realTarget, outputRelative) !== realOutput) {
    throw new Error('安装器输出目录解析到 target 之外，拒绝清理');
  }
  await rejectLinkedOutput(staging);
  await rejectLinkedOutput(archive);
  await rm(staging, { recursive: true, force: true });
  await rm(archive, { force: true });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  await cleanupInstallerPayload(projectRoot);
}
