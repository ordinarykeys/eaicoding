import { invoke } from '@tauri-apps/api/core';
import { withAgentPermission } from '@/services/permissions';
import { invokeHistoryNative } from '@/services/session-history';
import { invokeTask as nativeInvokeTask, throwIfAborted } from '@/services/tauri-task';
import type { RegisteredTool } from './tools';

type BatchOperation = 'update' | 'create' | 'delete' | 'move';
export interface BatchEdit {
  path: string;
  operation: BatchOperation;
  expected_hash?: string;
  content?: string;
  replacements?: { search: string; replace: string }[];
  destination?: string;
  encoding?: 'utf-8' | 'gbk';
}

function requireAbsolutePath(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !value || value !== value.trim()
    || !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]|\/)/i.test(value))
    throw new Error(field + ' 必须是绝对文件路径。');
}

// Keep nested fields identical in model and native payloads: permission approvals
// bind this complete edit plan, including every move destination and replacement.
export function batchEditNativeArgs(args: Record<string, unknown>): { edits: BatchEdit[]; dryRun: boolean } {
  if (!Array.isArray(args.edits) || args.edits.length < 1 || args.edits.length > 50)
    throw new Error('edits 必须包含 1–50 项编辑。');
  if (args.dry_run !== undefined && typeof args.dry_run !== 'boolean')
    throw new Error('dry_run 必须是布尔值。');
  for (const key of Object.keys(args)) if (!['edits', 'dry_run'].includes(key)) throw new Error('未知批量编辑参数：' + key);
  const edits = args.edits.map((value, index) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`edits[${index}] 必须是对象。`);
    const edit = value as Record<string, unknown>;
    const allowed = ['path', 'operation', 'expected_hash', 'content', 'replacements', 'destination', 'encoding'];
    for (const key of Object.keys(edit)) if (!allowed.includes(key)) throw new Error(`edits[${index}] 未知字段：${key}`);
    requireAbsolutePath(edit.path, `edits[${index}].path`);
    if (!['update', 'create', 'delete', 'move'].includes(String(edit.operation))) throw new Error(`edits[${index}] operation 无效。`);
    const operation = edit.operation as BatchOperation;
    if (operation !== 'create' && (typeof edit.expected_hash !== 'string' || !/^[0-9a-f]{64}$/i.test(edit.expected_hash)))
      throw new Error(`edits[${index}] 必须提供 read_file 返回的 expected_hash。`);
    if (operation === 'create' && edit.expected_hash !== undefined) throw new Error('create 不能提供 expected_hash；目标必须不存在。');
    if (edit.content !== undefined && typeof edit.content !== 'string') throw new Error('content 必须是文本。');
    if (edit.encoding !== undefined && !['utf-8', 'gbk'].includes(String(edit.encoding))) throw new Error('encoding 只能为 utf-8 或 gbk。');
    if (edit.replacements !== undefined) {
      if (!Array.isArray(edit.replacements) || !edit.replacements.length || edit.replacements.length > 200) throw new Error('replacements 必须包含 1–200 项。');
      for (const replacement of edit.replacements) {
        if (!replacement || typeof replacement !== 'object' || Array.isArray(replacement)
          || Object.keys(replacement).some(key => !['search', 'replace'].includes(key))
          || typeof replacement.search !== 'string' || !replacement.search.length || typeof replacement.replace !== 'string')
          throw new Error('每项 replacement 必须包含非空 search 与文本 replace。');
      }
    }
    const hasContent = edit.content !== undefined, hasReplacements = edit.replacements !== undefined;
    if (hasContent && hasReplacements) throw new Error('content 与 replacements 不能同时提供。');
    if (operation === 'update' && !hasContent && !hasReplacements) throw new Error('update 必须提供 content 或 replacements。');
    if (operation === 'create' && (!hasContent || hasReplacements)) throw new Error('create 必须提供 content。');
    if (operation === 'delete' && (hasContent || hasReplacements || edit.encoding !== undefined)) throw new Error('delete 不能提供文本修改或 encoding。');
    if (operation === 'move') {
      requireAbsolutePath(edit.destination, `edits[${index}].destination`);
    } else if (edit.destination !== undefined) throw new Error('只有 move 可以提供 destination。');
    // Do not trim, rewrite or silently discard any approved edit content.
    return structuredClone(edit) as unknown as BatchEdit;
  });
  return { edits, dryRun: args.dry_run === true };
}

const applyBatchEdit: RegisteredTool = {
  readOnly: false,
  unconfined: false,
  definition: {
    name: 'apply_batch_edit',
    description: '一次预检并批量修改 1–50 个文本文件，支持 update/create/delete/move。已有源文件必须提供最近 read_file 的 code_hash 为 expected_hash。update 使用 content 或多个 replacements；每个 search 在修改前原文中必须唯一且彼此不重叠，全部替换同时应用。create/move 的目标必须不存在，父目录必须已存在；同一路径不能重复或与其他源/目标重叠。默认保留已有 UTF-8/GBK 编码及 CRLF；拒绝二进制 .e/.ec、工程身份元数据、符号链接和危险路径。dry_run 仅验证并预览，不写文件或写入历史。提交失败会尝试按哈希回滚；success=false 时请查看 errors、partial 和 files 的实际状态后重新读取，不能假定整批成功或回滚完成。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        edits: {
          type: 'array', minItems: 1, maxItems: 50,
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              path: { type: 'string', description: '源文件绝对路径；create 为新文件路径。' },
              operation: { type: 'string', enum: ['update', 'create', 'delete', 'move'] },
              expected_hash: { type: 'string', description: 'update/delete/move 必填：read_file 返回的原始字节 SHA-256。create 不得提供。' },
              content: { type: 'string', description: '完整新文本；与 replacements 互斥。create 必填。' },
              replacements: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'object', additionalProperties: false, properties: { search: { type: 'string', description: '在原文中唯一出现且非空的片段。' }, replace: { type: 'string' } }, required: ['search', 'replace'] } },
              destination: { type: 'string', description: '仅 move：尚不存在的目标绝对路径。' },
              encoding: { type: 'string', enum: ['utf-8', 'gbk'], description: '可选输出编码；默认沿用已有编码，新文件默认 UTF-8（.epl 默认 GBK）。' },
            },
            required: ['path', 'operation'],
          },
        },
        dry_run: { type: 'boolean', description: 'true 仅预检和预览，默认 false。' },
      },
      required: ['edits'],
    },
  },
  executor: async (args, ctx) => {
    const nativeArgs = batchEditNativeArgs(args);
    throwIfAborted(ctx.signal);
    const permission = withAgentPermission({}, ctx.signal);
    if (nativeArgs.dryRun) return nativeInvokeTask('apply_batch_edit_for_agent', { ...nativeArgs, ...permission }, ctx.signal);
    // A dispatched protected transaction must finish before history records final bytes.
    // Preserve structured failures, especially partial rollback information, for the runner.
    return invokeHistoryNative('apply_batch_edit_for_agent', nativeArgs, ctx.signal, (resolved, protectedWrite) => protectedWrite
      ? invoke('apply_batch_edit_for_agent', { ...resolved, ...permission })
      : nativeInvokeTask('apply_batch_edit_for_agent', { ...resolved, ...permission }, ctx.signal));
  },
};

export const batchEditTools: RegisteredTool[] = [applyBatchEdit, {
  readOnly: true,
  unconfined: false,
  definition: {
    ...applyBatchEdit.definition,
    name: 'preview_batch_edit',
    description: '只读预检和预览一整批文本编辑；支持计划/只读模式。edits 规则与 apply_batch_edit 相同，始终使用 dry_run=true，不写文件或写入历史。预检成功只表示当前计划可应用；实际应用仍须使用原始 expected_hash 重新验证。',
  },
  executor: async (args, ctx) => {
    const nativeArgs = batchEditNativeArgs({ ...args, dry_run: true });
    throwIfAborted(ctx.signal);
    return nativeInvokeTask('apply_batch_edit_for_agent', { ...nativeArgs, ...withAgentPermission({}, ctx.signal) }, ctx.signal);
  },
}];
