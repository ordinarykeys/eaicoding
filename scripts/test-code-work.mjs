import assert from 'node:assert/strict';
import { build } from 'esbuild';

const compiled = await build({ entryPoints: ['src/lib/turn-changes.ts'], bundle: true, write: false, format: 'esm', platform: 'node' });
const { turnChanges, comparisonRows, unifiedRows } = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].text).toString('base64'));
const result = (sourceChange, ok = true) => ({ ok, sourceChange });
const trace = { steps: [
  { toolResults: [result({ path: 'D:\\work\\窗口.epl', before: '首行\r\n旧一\r\n旧二\r\n', after: '中间\r\n' })] },
  { toolResults: [result({ path: 'd:/work/窗口.epl', before: '中间\r\n', after: '首行\r\n新一\r\n新二\r\n' }),
    result({ path: 'D:/work/新建.epl', before: null, after: '新建\n' }),
    result({ path: 'D:/work/失败.epl', before: null, after: '不应出现' }, false)] },
] };
const changes = turnChanges(trace);
assert.equal(changes.length, 2, 'case/separator aliases must merge, failures must be excluded');
assert.equal(changes[0].before, '首行\r\n旧一\r\n旧二\r\n');
assert.equal(changes[0].after, '首行\r\n新一\r\n新二\r\n');
assert.equal(changes[1].before, null, 'new files retain an absent baseline');
const rows = comparisonRows(changes[0]);
assert(rows);
assert.deepEqual(rows.map(row => [row.oldLine, row.newLine]), [[1, 1], [2, 2], [3, 3]]);
const unified = unifiedRows(rows);
assert.deepEqual(unified.slice(1).map(row => row.before === undefined ? 'add' : 'del'), ['del', 'del', 'add', 'add']);
for (const change of changes) {
  const view = comparisonRows(change);
  // Reconstruct both actual sources from numbered rows, preserving CRLF text.
  assert.equal(view.filter(row => row.before !== undefined).map(row => row.before).join('\n') + (change.before?.endsWith('\n') ? '\n' : ''), change.before ?? '');
  assert.equal(view.filter(row => row.after !== undefined).map(row => row.after).join('\n') + (change.after.endsWith('\n') ? '\n' : ''), change.after);
}
assert.equal(turnChanges({ steps: [{ toolResults: [result({ path: 'same', before: 'x', after: 'y' }), result({ path: 'same', before: 'y', after: 'x' })] }] }).length, 0, 'reverted files have no net diff');
assert.deepEqual(comparisonRows({ path: 'empty', before: '', after: '' }), []);
console.log('PASS turn-start/end snapshots, path aliases, failed/reverted edits, CRLF line reconstruction and unified/split ordering');

// Batch receipts carry several sourceChanges, including absent after-images for deletion/move.
const batchResult = (sourceChanges, ok = true) => ({ ok, sourceChanges });
const batchChanges = turnChanges({ steps: [
  { toolResults: [batchResult([
    { path: 'D:/work/批量新增.epl', before: null, after: '新增一\r\n' },
    { path: 'D:/work/批量删除.epl', before: '删除一\n删除二\n', after: null },
    { path: 'D:/work/移动前.epl', before: '移动内容\r\n', after: null },
    { path: 'D:/work/移动后.epl', before: null, after: '移动内容\r\n' },
  ])] },
  { toolResults: [batchResult([{ path: 'd:\\work\\批量新增.epl', before: '新增一\r\n', after: '新增二\r\n' }]),
    batchResult([{ path: 'D:/work/批量失败.epl', before: '旧值', after: null }], false)] },
] });
assert.equal(batchChanges.length, 4, 'batch additions/deletions/moves merge path aliases and ignore failed receipts');
assert.deepEqual(batchChanges.map(change => [change.before, change.after]), [
  [null, '新增二\r\n'], ['删除一\n删除二\n', null], ['移动内容\r\n', null], [null, '移动内容\r\n'],
]);
for (const change of batchChanges) {
  const view = comparisonRows(change); assert(view);
  for (const side of ['before', 'after']) {
    const source = change[side];
    assert.equal(view.filter(row => row[side] !== undefined).map(row => row[side]).join('\n') + (source?.endsWith('\n') ? '\n' : ''), source ?? '', 'batch ' + side + ' must reconstruct its real image');
  }
  const kinds = unifiedRows(view).map(row => row.before === undefined ? 'add' : 'del');
  assert(kinds.every(kind => kind === (change.after === null ? 'del' : 'add')), 'create/delete/move sides have correct unified direction');
}
assert.equal(turnChanges({ steps: [{ toolResults: [batchResult([{ path: 'temporary.epl', before: null, after: 'temporary' }]),
  batchResult([{ path: 'temporary.epl', before: 'temporary', after: null }])] }] }).length, 0, 'batch create then delete has no net change');
console.log('PASS batch sourceChanges additions, deletions, move sides, aliases, failed receipts and absent image reconstruction');
