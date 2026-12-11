import { withAgentPermission } from '@/services/permissions';
import { invokeTask, throwIfAborted } from '@/services/tauri-task';
import { getRuntimeSettings } from './extensions';
import type { RegisteredTool, ToolExecContext } from './tools';

const DEFAULT_EXECUTABLE = 'powershell.exe';
const MAX_INPUT_BYTES = 64 * 1024;
const text = (description: string) => ({ type: 'string' as const, description });
const terminalIdProperty = text('terminal_open 返回的 Agent 专用 opaque terminal_id；不能引用界面终端。');

function scopeId(ctx: ToolExecContext): string {
  if (!ctx.scopeId) throw new Error('缺少宿主分配的 Agent 终端作用域');
  return ctx.scopeId;
}
function requiredText(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || (key !== 'data' && !value.trim())) throw new Error(`缺少字符串参数 ${key}`);
  return value;
}
function optionalText(args: Record<string, unknown>, key: string): string | null {
  if (args[key] === undefined || args[key] === null) return null;
  return requiredText(args, key);
}
function optionalInteger(args: Record<string, unknown>, key: string, min: number, max: number): number | null {
  const value = args[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${key} 必须是 ${min}–${max} 的整数`);
  return value;
}
async function commandSettings(ctx: ToolExecContext) {
  scopeId(ctx); throwIfAborted(ctx.signal);
  // Always reload native persisted settings; model arguments and inventory snapshots cannot enable commands.
  const settings = await getRuntimeSettings();
  throwIfAborted(ctx.signal);
  if (settings.commandsEnabled !== true) throw new Error('命令执行未启用，Agent 终端不可启动或写入');
  return settings;
}
function terminalInvoke<T = unknown>(command: string, args: Record<string, unknown>, ctx: ToolExecContext): Promise<T> {
  const scope = scopeId(ctx);
  const payload = withAgentPermission({ ...args, scopeId: scope }, ctx.signal);
  const permission = payload.agentPermission as { scopeId?: string; callId?: string } | undefined;
  if (permission?.scopeId !== scope || !permission.callId) throw new Error('缺少本次 Agent 终端调用的原生权限许可');
  return invokeTask<T>(command, payload, ctx.signal);
}

/** Register these as extension tools so readOnly/unconfined metadata reaches the permission runner. */
export const terminalTools: RegisteredTool[] = [
  {
    readOnly: false, unconfined: true,
    definition: {
      name: 'terminal_open',
      description: '创建当前 Agent 作用域独占的交互 PTY，返回 terminal_id、状态和输出字节游标；默认 Windows PowerShell。需要用户启用命令且 executable 在真实设置白名单中，PowerShell 也受名单限制。每作用域最多 3 个、全局最多 6 个终端（已退出记录也需 close 释放）。可写工具没有进程沙箱，工作区权限下须逐次批准。结束、取消或权限改变时宿主会关闭该作用域所有终端。',
      parameters: { type: 'object', properties: {
        executable: text('用户白名单中的 executable；默认 powershell.exe，必须显式加入白名单。'),
        args: { type: 'array', items: { type: 'string' }, description: '参数数组；默认 PowerShell 使用 -NoLogo -NoProfile，其他程序默认空数组。按数据传递。' },
        cwd: text('当前工作区内的目录，默认工作区根；支持相对路径。'),
        cols: { type: 'integer', minimum: 10, maximum: 500, description: '初始列数，默认 100。' },
        rows: { type: 'integer', minimum: 2, maximum: 300, description: '初始行数，默认 30。' },
      }, required: [] },
    },
    executor: async (args, ctx) => {
      if (!ctx.workspaceRoot) throw new Error('请先选择真实工作区');
      const settings = await commandSettings(ctx);
      const executable = optionalText(args, 'executable');
      const selected = executable ?? DEFAULT_EXECUTABLE;
      if (selected.includes('\0') || !Array.isArray(settings.allowedExecutables) || !settings.allowedExecutables.some(value => typeof value === 'string' && value.toLowerCase() === selected.toLowerCase())) {
        throw new Error(`终端程序不在用户白名单中：${selected}`);
      }
      const argv = args.args;
      if (argv !== undefined && (!Array.isArray(argv) || argv.length > 256 || argv.some(value => typeof value !== 'string' || value.includes('\0')))) throw new Error('args 必须是最多 256 项且不含 NUL 的字符串数组');
      return terminalInvoke('agent_terminal_open', {
        workspaceRoot: ctx.workspaceRoot, executable, args: argv ?? null, cwd: optionalText(args, 'cwd'),
        cols: optionalInteger(args, 'cols', 10, 500), rows: optionalInteger(args, 'rows', 2, 300),
      }, ctx);
    },
  },
  {
    readOnly: true, unconfined: false,
    definition: {
      name: 'terminal_read',
      description: '立即读取当前 Agent 终端的已缓冲输出，不等待新输出。输出为 UTF-8，offset/next_offset/base_offset/end_offset 是解码后 UTF-8 字节游标；下次传 next_offset。环形缓冲最多 1 MiB；truncated/dropped_bytes 说明旧内容已丢弃，offset_adjusted 说明游标落在字符中间。检查 status、exitCode、output_complete；进程退出不代表输出已读完。ANSI 控制序列保留。',
      parameters: { type: 'object', properties: {
        terminal_id: terminalIdProperty,
        offset: { type: 'integer', minimum: 0, description: '上次 next_offset；默认 0。超过 end_offset 会报错。' },
        limit: { type: 'integer', minimum: 4, maximum: 65536, description: '本次最多返回的 UTF-8 字节数，默认 16384，字符不会拆开。' },
      }, required: ['terminal_id'] },
    },
    executor: (args, ctx) => terminalInvoke('agent_terminal_read', {
      terminalId: requiredText(args, 'terminal_id'),
      offset: optionalInteger(args, 'offset', 0, Number.MAX_SAFE_INTEGER), limit: optionalInteger(args, 'limit', 4, 65536),
    }, ctx),
  },
  {
    readOnly: false, unconfined: true,
    definition: {
      name: 'terminal_write',
      description: '向当前 Agent 终端发送原样 UTF-8 输入，最多 64 KiB。提交命令时显式以 \r 结尾，Ctrl+C 用 \u0003；不会自动补换行。写入会执行命令，工作区权限下每次都须批准。每次重新检查真实命令开关；关闭命令或从白名单移除终端程序后拒绝继续写入。返回 written_bytes 表示已发送，不代表命令成功；随后读取输出和 exitCode。',
      parameters: { type: 'object', properties: { terminal_id: terminalIdProperty, data: text('原样输入，可包含回车、换行或控制字符。') }, required: ['terminal_id', 'data'] },
    },
    executor: async (args, ctx) => {
      await commandSettings(ctx);
      const data = requiredText(args, 'data');
      if (new TextEncoder().encode(data).byteLength > MAX_INPUT_BYTES) throw new Error('单次终端输入不能超过 64 KiB');
      return terminalInvoke('agent_terminal_write', { terminalId: requiredText(args, 'terminal_id'), data }, ctx);
    },
  },
  {
    readOnly: true, unconfined: false,
    definition: {
      name: 'terminal_list', description: '列出当前 Agent 作用域独占的 PTY 状态、exitCode 和输出范围；包括已退出但尚未 close 的记录。其他 Agent 或用户界面终端不会列出。命令开关关闭或只读模式下仍可读取。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    executor: (_args, ctx) => terminalInvoke('agent_terminal_list', {}, ctx),
  },
  {
    readOnly: false, unconfined: false,
    definition: {
      name: 'terminal_close', description: '关闭当前 Agent 终端，终止其进程树并等待 PTY 读取/退出线程结束，释放配额。关闭命令开关后仍可清理；结束、取消和权限改变也由宿主统一清理。',
      parameters: { type: 'object', properties: { terminal_id: terminalIdProperty }, required: ['terminal_id'] },
    },
    executor: (args, ctx) => terminalInvoke('agent_terminal_close', { terminalId: requiredText(args, 'terminal_id') }, ctx),
  },
];
