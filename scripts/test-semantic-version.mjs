import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const project = process.cwd();
await mkdir(path.join(project, '.tmp'), { recursive: true });
const temp = await mkdtemp(path.join(project, '.tmp/semantic-version-'));
try {
  const outfile = path.join(temp, 'semantic-version.mjs');
  await build({
    stdin: {
      contents: "export { compareVersions } from './src/lib/semantic-version';",
      resolveDir: project,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
  });
  const { compareVersions } = await import(pathToFileURL(outfile).href);
  for (const [current, latest, expected] of [
    ['0.3.2', 'v0.3.3', 'older'],
    ['v0.3.2', '0.3.2', 'current'],
    ['0.4.0', 'v0.3.9', 'newer'],
    ['1.0.0-alpha.1', '1.0.0-alpha.2', 'older'],
    ['1.0.0-beta', '1.0.0-alpha', 'newer'],
    ['1.0.0', '1.0.0-rc.1', 'newer'],
    ['9007199254740993.0.0', '9007199254740992.0.0', 'newer'],
    ['not-a-version', 'v1.2.3', 'invalid'],
    ['1.2.3', 'v01.2.3', 'invalid'],
    ['1.2.3', 'v1.2.3-01', 'invalid'],
  ]) assert.equal(compareVersions(current, latest), expected, `${current} vs ${latest}`);
  console.log('PASS semantic release comparison for newer, current, older, prerelease, large versions and invalid tags');
} finally {
  const tempRoot = path.resolve(project, '.tmp');
  const relative = path.relative(tempRoot, path.resolve(temp));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Refusing to remove unexpected test directory');
  await rm(temp, { recursive: true, force: true });
}
