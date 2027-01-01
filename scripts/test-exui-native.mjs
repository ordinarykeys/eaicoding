import fs from 'node:fs';
const file = process.argv[2];
if (!file) throw new Error('usage: node test-exui-native.mjs <metadata.json>');
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
if (data.schemaVersion !== 1 || data.entrypoint !== 'GetNewInf') throw new Error('invalid metadata identity');
if (!data.guid || !data.version || !Number.isInteger(data.version.major)) throw new Error('missing binary version');
if (!data.counts || data.commands.length > data.counts.commands || data.dataTypes.length > data.counts.dataTypes) throw new Error('invalid coverage counts');
if (data.coverage && data.coverage.extraction_complete !== true) throw new Error('metadata extraction is incomplete');
const names = new Set(data.dataTypes.filter(x => x.kind === 'component').map(x => x.name));
const expected = ['窗口EX', '按钮EX', '标签EX', '编辑框EX'];
if (data.name?.includes('EXUI++') && expected.some(name => !names.has(name))) throw new Error('expected EXUI++ component absent');
for (const command of data.commands) { if (!Array.isArray(command.parameters) || command.parameters.length > command.parameterCount) throw new Error('invalid command signature'); for (const parameter of command.parameters) { if (typeof parameter.dataType !== 'number' || typeof parameter.state !== 'number') throw new Error('incomplete ARG_INFO fields'); } }
console.log(JSON.stringify({ guid:data.guid, name:data.name, version:data.version, counts:data.counts, componentCount:names.size }));