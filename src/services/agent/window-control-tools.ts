import { invoke } from '@tauri-apps/api/core';
import { withAgentPermission } from '@/services/permissions';
import { invokeHistoryNative } from '@/services/session-history';
import { invokeTask as nativeInvokeTask, throwIfAborted } from '@/services/tauri-task';
import type { ToolParameter } from '@/types/llm';
import type { RegisteredTool } from './tools';

export interface WindowControlSelector { name?: string; native_id?: number }
export type WindowControlOperation =
  | { op: 'set_attributes'; target: WindowControlSelector; attributes: Record<string, string> }
  | { op: 'delete'; target: WindowControlSelector }
  | { op: 'move'; target: WindowControlSelector; before?: WindowControlSelector; after?: WindowControlSelector }
  | { op: 'insert'; parent: WindowControlSelector; before?: WindowControlSelector; after?: WindowControlSelector; xml: string };

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(field + ' 必须是对象。');
  return value as Record<string, unknown>;
}
function fields(value: Record<string, unknown>, allowed: string[], field: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(field + ' 未知字段：' + key);
}
function xmlPath(value: unknown): asserts value is string {
  const portable = typeof value === 'string' ? value.replaceAll(String.fromCharCode(92), '/') : '';
  const absolute = typeof value === 'string' && (value.startsWith('/')
    || /^[a-z]:/i.test(portable) && portable[2] === '/'
    || portable.startsWith('//') && portable.split('/').slice(2, 4).filter(Boolean).length === 2);
  if (typeof value !== 'string' || !value || value !== value.trim() || value.includes(String.fromCharCode(0))
    || !absolute || !/[.]xml$/i.test(value))
    throw new Error('path 必须是窗口 XML 文件的绝对路径。');
}
function selector(value: unknown, field: string): WindowControlSelector {
  const selected = object(value, field);
  fields(selected, ['name', 'native_id'], field);
  if (selected.name !== undefined && (typeof selected.name !== 'string' || !selected.name.trim()))
    throw new Error(field + '.name 必须是非空文本。');
  if (selected.native_id !== undefined && (typeof selected.native_id !== 'number' || !Number.isInteger(selected.native_id)
    || selected.native_id < -2147483648 || selected.native_id > 2147483647))
    throw new Error(field + '.native_id 必须是 int32 整数。');
  if (selected.name === undefined && selected.native_id === undefined) throw new Error(field + ' 不能是空 selector。');
  return structuredClone(selected) as WindowControlSelector;
}

export function windowControlReadNativeArgs(args: Record<string, unknown>) {
  fields(args, ['path', 'selector', 'offset', 'limit'], 'read_window_controls');
  xmlPath(args.path);
  if (args.offset !== undefined && (typeof args.offset !== 'number' || !Number.isSafeInteger(args.offset) || args.offset < 0))
    throw new Error('offset 必须是非负安全整数。');
  if (args.limit !== undefined && (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200))
    throw new Error('limit 必须是 1–200 的整数。');
  return { filePath: args.path, selector: args.selector === undefined ? null : selector(args.selector, 'selector'), offset: args.offset ?? 0, limit: args.limit ?? 100 };
}

// Preserve the entire approved plan; nested snake_case selectors are native data.
export function windowControlEditNativeArgs(args: Record<string, unknown>, forceDryRun = false) {
  fields(args, ['path', 'expected_hash', 'operations', 'dry_run'], 'edit_window_controls');
  xmlPath(args.path);
  if (typeof args.expected_hash !== 'string' || !/^[0-9a-f]{64}$/i.test(args.expected_hash))
    throw new Error('expected_hash 必须是 read_window_controls 返回的 64 位 code_hash。');
  if (args.dry_run !== undefined && typeof args.dry_run !== 'boolean') throw new Error('dry_run 必须是布尔值。');
  if (!Array.isArray(args.operations) || !args.operations.length || args.operations.length > 50)
    throw new Error('operations 必须包含 1–50 项操作。');
  const operations = args.operations.map((value, index) => {
    const field = `operations[${index}]`;
    const operation = object(value, field);
    const allowed: Record<string, string[]> = {
      set_attributes: ['op', 'target', 'attributes'], delete: ['op', 'target'],
      move: ['op', 'target', 'before', 'after'], insert: ['op', 'parent', 'before', 'after', 'xml'],
    };
    if (typeof operation.op !== 'string' || !Object.prototype.hasOwnProperty.call(allowed, operation.op)) throw new Error(field + '.op 无效。');
    fields(operation, allowed[operation.op], field);
    selector(operation.op === 'insert' ? operation.parent : operation.target, field + (operation.op === 'insert' ? '.parent' : '.target'));
    if (operation.op === 'set_attributes') {
      const attributes = object(operation.attributes, field + '.attributes');
      for (const [key, attribute] of Object.entries(attributes)) if (typeof attribute !== 'string') throw new Error(field + '.attributes.' + key + ' 必须是文本。');
    }
    if (operation.op === 'move' || operation.op === 'insert') {
      const count = Number(operation.before !== undefined) + Number(operation.after !== undefined);
      if (count > 1 || operation.op === 'move' && count !== 1) throw new Error(field + ' 的 before/after ' + (operation.op === 'move' ? '必须恰好提供一个。' : '不能同时提供。'));
      if (operation.before !== undefined) selector(operation.before, field + '.before');
      if (operation.after !== undefined) selector(operation.after, field + '.after');
    }
    if (operation.op === 'insert' && (typeof operation.xml !== 'string' || !operation.xml.trim()
      || new TextEncoder().encode(operation.xml).byteLength > 65536 || operation.xml.includes('<!--')))
      throw new Error(field + '.xml 必须是不含 XML 注释且不超过 64 KiB UTF-8 的控件片段。');
    return structuredClone(operation) as WindowControlOperation;
  });
  return { filePath: args.path, expectedHash: args.expected_hash, operations, dryRun: forceDryRun || args.dry_run === true };
}

const selectorSchema: ToolParameter = {
  type: 'object', additionalProperties: false,
  properties: { name: { type: 'string', minLength: 1 }, native_id: { type: 'integer', minimum: -2147483648, maximum: 2147483647 } },
  anyOf: [{ required: ['name'] }, { required: ['native_id'] }],
  description: '按控件名或原生 int32 ID 唯一匹配；同时提供时必须指向同一控件。不得为空。',
};
const anchors = { before: selectorSchema, after: selectorSchema };
const operationSchema: ToolParameter = { oneOf: [
  { type: 'object', additionalProperties: false, properties: { op: { const: 'set_attributes' }, target: selectorSchema, attributes: { type: 'object', additionalProperties: { type: 'string' }, properties: {} } }, required: ['op', 'target', 'attributes'] },
  { type: 'object', additionalProperties: false, properties: { op: { const: 'delete' }, target: selectorSchema }, required: ['op', 'target'] },
  { type: 'object', additionalProperties: false, properties: { op: { const: 'move' }, target: selectorSchema, ...anchors }, required: ['op', 'target'], oneOf: [{ required: ['before'] }, { required: ['after'] }] },
  { type: 'object', additionalProperties: false, properties: { op: { const: 'insert' }, parent: selectorSchema, ...anchors, xml: { type: 'string', minLength: 1, maxLength: 65536, description: '最多 64 KiB UTF-8 的新控件片段，不含 XML 注释；后端递归移除原生 ID。' } }, required: ['op', 'parent', 'xml'], not: { required: ['before', 'after'] } },
] };
const editParameters: RegisteredTool['definition']['parameters'] = {
  type: 'object', additionalProperties: false, properties: {
    path: { type: 'string', description: '窗口 XML 文件绝对路径。' },
    expected_hash: { type: 'string', pattern: '^[0-9a-fA-F]{64}$', description: '最近 read_window_controls.code_hash，绑定原始 UTF-8/BOM 字节。' },
    operations: { type: 'array', minItems: 1, maxItems: 50, items: operationSchema },
    dry_run: { type: 'boolean', description: 'true 仅验证和预览，不写文件或历史；默认 false。' },
  }, required: ['path', 'expected_hash', 'operations'],
};

export const windowControlTools: RegisteredTool[] = [{
  readOnly: true, unconfined: false,
  definition: {
    name: 'read_window_controls',
    description: '分页读取原生或 EXUI 窗口 XML 的控件树、属性及原始字节 code_hash，隐藏 base64 等不透明负载。可按 name/native_id 唯一选择；不修改 XML。controls 中的 next_offset 非空时使用相同 path/selector 继续读取。',
    parameters: { type: 'object', additionalProperties: false, properties: {
      path: { type: 'string', description: '窗口 XML 文件绝对路径。' }, selector: selectorSchema,
      offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: '非负分页偏移，默认 0。' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: '每页控件数，默认 100。' },
    }, required: ['path'] },
  },
  executor: (args, ctx) => {
    const nativeArgs = windowControlReadNativeArgs(args);
    throwIfAborted(ctx.signal);
    return nativeInvokeTask('read_window_controls_for_agent', { ...nativeArgs, ...withAgentPermission({}, ctx.signal) }, ctx.signal);
  },
}, {
  readOnly: true, unconfined: false,
  definition: {
    name: 'preview_window_control_edit',
    description: '只读预检并预览窗口控件编辑，参数同 edit_window_controls；始终 dry_run=true，不写文件或历史。保留 UTF-8/BOM 和未改区域字节，不返回原始 XML/base64。实际提交仍须重新验证原始 expected_hash。',
    parameters: editParameters,
  },
  executor: (args, ctx) => {
    const nativeArgs = windowControlEditNativeArgs(args, true);
    throwIfAborted(ctx.signal);
    return nativeInvokeTask('edit_window_controls_for_agent', { ...nativeArgs, ...withAgentPermission({}, ctx.signal) }, ctx.signal);
  },
}, {
  readOnly: false, unconfined: false,
  definition: {
    name: 'edit_window_controls',
    description: '按 expected_hash 精准编辑原生/EXUI 窗口 XML，最多 50 项 set_attributes/delete/move/insert。move 只排序同父兄弟，before/after 恰一；坐标使用 set_attributes，不支持跨父或选择夹页迁移。insert 最多 64 KiB UTF-8，递归移除新控件原生 ID，拒绝非空私有扩展数据复制；已有原生ID和扩展属性数据不可改写。禁止 XML 注释。保留 UTF-8/BOM 与未改区域字节。删除或重命名前先检索代码引用，本工具不重写代码；pack/unpack/compile 须单独验证。默认提交并记录历史；dry_run=true 只预检。返回结构摘要与哈希，不重传 XML/base64。',
    parameters: editParameters,
  },
  executor: (args, ctx) => {
    const nativeArgs = windowControlEditNativeArgs(args);
    throwIfAborted(ctx.signal);
    const permission = withAgentPermission({}, ctx.signal);
    if (nativeArgs.dryRun) return nativeInvokeTask('edit_window_controls_for_agent', { ...nativeArgs, ...permission }, ctx.signal);
    // A protected write must finish before history captures final bytes, including cancellation.
    return invokeHistoryNative('edit_window_controls_for_agent', nativeArgs, ctx.signal, (resolved, protectedWrite) => protectedWrite
      ? invoke('edit_window_controls_for_agent', { ...resolved, ...permission })
      : nativeInvokeTask('edit_window_controls_for_agent', { ...resolved, ...permission }, ctx.signal));
  },
}];
