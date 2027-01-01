import { z } from 'zod'
import type { ToolDefinition, ToolParameter } from '@/types/llm'
import { createTimelineTree, selectTimelineTree, applyTimelinePatch, replyTimelineDiscussion, getTimeline, getTimelineBoundaryState } from './api'
import { annotationId, annotationText, patchSchema, statuses, taskId, treeId, reportId } from './records'
import { prioritizedTasks, prioritiesOf, measureAll } from './tasks'
import { readableTree } from './readable'
import { timelineToolDescriptions, type ParameterDocumentation } from './tool-definitions'
import defaults from './defaults'
import { flushTimeline } from './storage'

/** Planning rules and the short turn-start preview follow upstream guidance.ts. */
export function renderTimelinePrompt(sessionId: string): string {
  const { view } = getTimeline(sessionId)
  const trees = view.trees.map(tree => {
    const priorities = prioritiesOf(tree.tasks)
    const parents = new Set(tree.tasks.filter(task => task.status !== 'retired').map(task => task.parent))
    const leaves = tree.tasks.filter(task => !parents.has(task.id) && !['done', 'retired'].includes(task.status)).sort((a, b) => (priorities.get(a.id) ?? 'P4').localeCompare(priorities.get(b.id) ?? 'P4'))
    return { id: tree.id, title: tree.title, status: measureAll(tree.tasks).get(null)?.status ?? 'pending', unfinished: leaves.length,
      ...(tree.id !== view.activeTreeId ? {} : { tasks: leaves.slice(0, 12).map(({ id, parent, title, status, done, note }) => ({ id, parent, title, status, done, ...(note ? { note: note.slice(0, 160) } : {}), priority: priorities.get(id) ?? null })) }) }
  })
  const openAnnotations = view.annotations.filter(note => note.reply === null && (note.control === undefined || note.control.outcome === null))
  return [
    'Task planning with Timeline: For substantive multi-step work, keep one plan: reuse the goal tree or start one with timeline_tree, without maintaining a duplicate update_plan plan. Group work by deliverable and split large steps into checkable child tasks. Update leaves with timeline_tasks at meaningful checkpoints and preserve completed work.',
    'Use Timeline tools directly within current permissions; plan metadata does not require user confirmation. timeline_read and timeline_pull return saved state immediately, not instructions to wait, poll, or ask the user. If a call fails, follow its specific correction and change the arguments; do not repeat the same failed call or unchanged query without new evidence.',
    'Before a final answer on planned work, save progress and call timeline_pull for that goal. Continue eligible work in scope and check again after meaningful progress. Recheck blocked dependencies once, record remaining blockers, and report them instead of repeatedly checking. Resume paused work only at the user request. P0 is the highest user priority; children inherit parent priority unless overridden.',
    'Address open discussions at a safe checkpoint. Use timeline_read with annotation set to its ID for the full message or context. Save replies with timeline_reply. Apply pause or continue to the requested leaves before confirming it. A reply alone does not change task state. Interval reports run independently when enabled.',
    'Current Timeline plan (saved state, not a new user request): ' + JSON.stringify({ selectedTree: view.activeTreeId, trees, priorities: prioritizedTasks(view.trees), openAnnotations: openAnnotations.slice(0, 12).map(({ id, target, control }) => ({ id, target, ...(control ? { requestedAction: control.action } : {}) })) }),
    getTimelineBoundaryState(sessionId).prompt,
  ].filter(Boolean).join(String.fromCharCode(10, 10))
}

const treeArguments = z.discriminatedUnion('action', [
  z.object({ action: z.literal('start'), title: z.string().trim().min(1).max(120), description: z.string().max(320).optional() }).strict(),
  z.object({ action: z.literal('select'), id: treeId }).strict(),
])
const startTreeExample = '正确示例：{"action":"start","title":"任务名称"}。新树 ID 由宿主生成，请使用返回的 activeTree。'

const emptyPlaceholder = (value: unknown) => value == null || (typeof value === 'string' && value.trim() === '')

function parseTreeArguments(args: Record<string, unknown>) {
  const input = { ...args }
  // Providers may fill optional fields with empty placeholders; they are not IDs.
  if (input.action === 'start') {
    if (!emptyPlaceholder(input.id)) throw new Error('创建任务树时请删除 id 字段，不要填写自定义 ID。' + startTreeExample)
    delete input.id
    if (emptyPlaceholder(input.title)) throw new Error('创建任务树需要非空 title。' + startTreeExample)
    if (input.description == null) delete input.description
  } else if (input.action === 'select') {
    if (emptyPlaceholder(input.id)) throw new Error('选择任务树需要已有任务树的 id，请使用 timeline_tree 或 timeline_read 返回的真实 ID。创建新树应省略 id：' + startTreeExample)
    for (const field of ['title', 'description']) {
      if (!emptyPlaceholder(input[field])) throw new Error('选择任务树只接受 action 和已有树的 id，请删除 title 和 description；创建新树使用 action=start。')
      delete input[field]
    }
  }
  return parseArguments(treeArguments, input)
}
const publicPatch = patchSchema.omit({ timeShare: true, remaining: true, mode: true }).extend({ weight: z.number().positive().optional() }).strict()
const tasksArguments = z.object({ tree: treeId.optional(), tasks: z.array(publicPatch).min(1).max(1000) }).strict()
const pullArguments = z.object({ tree: treeId.optional(), limit: z.number().int().min(1).max(1000).default(12) }).strict()
const readArguments = z.object({ tree: treeId.optional(), task: taskId.optional(), report: reportId.optional(), annotation: annotationId.optional(), status: z.enum(['unfinished', ...statuses]).optional(), limit: z.number().int().min(1).max(50).optional() }).strict()
const readModelArguments = z.union([
  z.object({ tree: treeId.optional() }).strict(),
  z.object({ tree: treeId.optional(), task: taskId }).strict(),
  z.object({ tree: treeId.optional(), status: z.enum(['unfinished', ...statuses]), limit: z.number().int().min(1).max(50).optional() }).strict(),
  z.object({ tree: treeId.optional(), limit: z.number().int().min(1).max(50) }).strict(),
  z.object({ annotation: annotationId }).strict(),
  z.object({ report: reportId }).strict(),
])
const replyArguments = z.object({ id: annotationId, text: annotationText }).strict()

const argumentSchemas = { timeline_tree: treeArguments, timeline_tasks: tasksArguments, timeline_pull: pullArguments, timeline_read: readModelArguments, timeline_reply: replyArguments }

function documentParameter(schema: ToolParameter, documentation?: ParameterDocumentation): ToolParameter {
  if (!documentation) return schema
  return {
    ...schema,
    ...(documentation.description === undefined ? {} : { description: documentation.description }),
    ...(schema.properties === undefined ? {} : { properties: Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, documentParameter(value, documentation.properties?.[key])])) }),
    ...(schema.items === undefined ? {} : { items: Array.isArray(schema.items) ? schema.items.map(item => documentParameter(item, documentation.items)) : documentParameter(schema.items, documentation.items) }),
  }
}

function argumentSchema(schema: z.ZodType, documentation: ParameterDocumentation): ToolDefinition['parameters'] {
  const generated = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' })
  delete generated.$schema
  const exported = generated as ToolParameter
  // Keep each strict action branch; expose their fields at the root for tool adapters.
  const alternatives = exported.oneOf ?? exported.anyOf
  if (exported.properties === undefined && alternatives) {
    const names = new Set(alternatives.flatMap(branch => Object.keys(branch.properties ?? {})))
    exported.properties = Object.fromEntries([...names].map(name => {
      const choices = alternatives.flatMap(branch => branch.properties?.[name] === undefined ? [] : [branch.properties[name]])
      return [name, choices.length === 1 ? choices[0] : { anyOf: choices }]
    }))
  }
  const described = documentParameter(exported, documentation)
  return { ...described, type: 'object', properties: described.properties ?? {} }
}

export const TIMELINE_TOOL_DEFINITIONS: ToolDefinition[] = timelineToolDescriptions.map(tool => ({
  name: tool.name,
  description: tool.description + (tool.name === 'timeline_tasks' ? ['', '', 'Task writing guidance:', defaults.taskPrompt].join(String.fromCharCode(10)) : ''),
  parameters: argumentSchema(argumentSchemas[tool.name], tool.parameters),
}))

function parseArguments<Schema extends z.ZodType>(schema: Schema, args: unknown): z.output<Schema> {
  const parsed = schema.safeParse(args)
  if (parsed.success) return parsed.data
  const issues = parsed.error.issues
  const paths = issues.slice(0, 5).map(issue => {
    const path = issue.path.reduce<string>((value, part) => typeof part === 'number' ? value + '[' + part + ']' : value + (value ? '.' : '') + String(part), '') || '$'
    return path + ' [' + issue.code + ']: ' + issue.message
  })
  if (issues.length > 5) paths.push('另有 ' + (issues.length - 5) + ' 项错误')
  if (issues.some(issue => issue.path[0] === 'tasks' && issue.path.at(-1) === 'parent')) paths.push('parent 必须是树内 1–80 字符的任务 ID 或 null；新建根任务或保留已有父级时省略 parent，移到根级时用 null。空字符串和 / 都不是根标记。请先用 timeline_read 核对任务 ID。')
  if (issues.some(issue => issue.path[0] === 'annotation' || (schema as z.ZodType) === replyArguments && issue.path[0] === 'id')) paths.push('请从 timeline_read 复制完整讨论 ID：UUID 或 note- 后接 16 位小写十六进制字符；未使用的读取过滤字段应省略。')
  throw new Error('Timeline 参数无效：' + paths.join('; '))
}

function withoutEmptyPlaceholders(args: Record<string, unknown>, fields: readonly string[]) {
  const input = { ...args }
  // Only explicitly listed optional selectors have no clearing or reparenting meaning.
  for (const field of fields) if (emptyPlaceholder(input[field])) delete input[field]
  return input
}

function parseReadArguments(args: Record<string, unknown>) {
  return parseArguments(readArguments, withoutEmptyPlaceholders(args, Object.keys(readArguments.shape)))
}

/** Returns the model-facing JSON payload. The runner supplies callId for durable tree/task retries. */
export async function executeTimelineTool(name: string, args: Record<string, unknown>, sessionId: string, callId?: string): Promise<unknown> {
  if (callId !== undefined) z.string().min(1).max(256).parse(callId)
  if (name === 'timeline_tree') {
    const input = parseTreeArguments(args)
    if (input.action === 'start') {
      createTimelineTree(sessionId, { title: input.title, description: input.description, idempotencyKey: callId })
    } else {
      selectTimelineTree(sessionId, input.id)
    }
    await flushTimeline(sessionId)
    const { view } = getTimeline(sessionId)
    return { activeTree: view.activeTreeId, trees: view.trees.map(({ id, title }) => ({ id, title })) }
  }
  if (name === 'timeline_tasks') {
    const input = parseArguments(tasksArguments, withoutEmptyPlaceholders(args, ['tree']))
    let tree
    try {
      tree = applyTimelinePatch(sessionId, { ...input, idempotencyKey: callId })
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Unknown parent ')) throw new Error(error.message + '。请先用 timeline_read 核对树结构，引用已有父任务或将父子任务放在同一批次；省略 parent 保留已有父级，使用 null 移到根级。/ 只有作为真实任务 ID 时才能引用。')
      if (error instanceof Error && error.message === 'Task tree contains a cycle') throw new Error(error.message + '。请先用 timeline_read 核对父子关系；parent 不能是任务自身或其后代。省略 parent 保留已有父级，使用 null 移到根级后再重试。')
      throw error
    }
    await flushTimeline(sessionId)
    return { tree: tree.id, progress: readableTree(tree).progress, priorities: prioritizedTasks(getTimeline(sessionId).view.trees) }
  }
  if (name === 'timeline_reply') {
    const note = replyTimelineDiscussion(sessionId, parseArguments(replyArguments, args))
    await flushTimeline(sessionId)
    return { annotation: note.id, ...(note.control === undefined ? { resolved: true } : { replied: true, planState: note.control.outcome?.status ?? 'unconfirmed' }) }
  }
  if (name !== 'timeline_pull' && name !== 'timeline_read') throw new Error('Unknown Timeline tool: ' + name)
  const { view } = getTimeline(sessionId)
  if (name === 'timeline_pull') {
    const input = parseArguments(pullArguments, withoutEmptyPlaceholders(args, ['tree', 'limit']))
    const tree = view.trees.find(tree => tree.id === (input.tree ?? view.activeTreeId))
    if (input.tree !== undefined && !tree) throw new Error('Unknown task tree')
    const readable = tree ? readableTree(tree) : null
    const leaves = readable?.tasks.filter(task => task.kind === 'leaf' && task.status !== 'retired') ?? []
    const counts = { active: 0, pending: 0, blocked: 0, paused: 0, done: 0 }
    for (const task of leaves) if (task.status !== 'retired') counts[task.status]++
    const work = leaves.filter(task => task.status === 'active' || task.status === 'pending')
    const blocked = leaves.filter(task => task.status === 'blocked')
    const candidates = (work.length ? work : blocked).sort((a, b) => (a.effectivePriority ?? 'P4').localeCompare(b.effectivePriority ?? 'P4') || Number(b.status === 'active') - Number(a.status === 'active'))
    return { tree: readable ? { id: readable.id, title: readable.title, progress: readable.progress } : null,
      next: work.length ? 'work' : blocked.length ? 'recheck-blocked' : counts.paused ? 'paused' : leaves.length ? 'done' : 'plan', counts,
      tasks: candidates.slice(0, input.limit).map(({ id, parent, title, status, done, note, effectivePriority }) => ({ id, parent, title, status, done, note, priority: effectivePriority })),
      total: candidates.length, hasMore: candidates.length > input.limit, ...(view.error === null ? {} : { error: view.error }) }
  }
  const input = parseReadArguments(args)
  if (input.annotation !== undefined || input.report !== undefined) {
    if ([input.tree, input.task, input.status, input.limit].some(value => value !== undefined) || (input.annotation !== undefined && input.report !== undefined)) {
      throw new Error('Read one report or discussion using exactly one field: {"report":"<report ID>"} or {"annotation":"<discussion ID>"}. Do not include tree, task, status, or limit.')
    }
    if (input.annotation !== undefined) {
      const annotation = view.annotations.find(note => note.id === input.annotation)
      if (!annotation) throw new Error('Unknown user annotation')
      const target = annotation.target
      const tree = target.kind === 'report' ? undefined : view.trees.find(tree => tree.id === target.tree)
      const context = target.kind === 'report' ? view.reports.find(report => report.id === target.report) : !tree ? undefined : target.kind === 'tree' ? readableTree(tree) : readableTree(tree).tasks.find(task => task.id === target.task)
      return { annotation, context }
    }
    const report = view.reports.find(report => report.id === input.report)
    if (!report) throw new Error('Unknown Timeline report')
    return { report, annotations: view.annotations.filter(note => note.target.kind === 'report' && note.target.report === report.id) }
  }
  const tree = view.trees.find(tree => tree.id === (input.tree ?? view.activeTreeId))
  if (input.tree !== undefined && !tree) throw new Error('Unknown task tree')
  const readable = tree ? readableTree(tree) : null
  if (input.status !== undefined || input.limit !== undefined) {
    if (input.task !== undefined) throw new Error('Use either {"tree":"<tree ID>","task":"<task ID>"} for task details or a status/limit leaf query. Do not combine task with status or limit.')
    const status = input.status ?? 'unfinished', limit = input.limit ?? 12
    const tasks = readable?.tasks.filter(task => task.kind === 'leaf' && (status === 'unfinished' ? !['done', 'retired'].includes(task.status) : task.status === status)).sort((a, b) => (a.effectivePriority ?? 'P4').localeCompare(b.effectivePriority ?? 'P4')) ?? []
    return { tree: readable ? { id: readable.id, title: readable.title, progress: readable.progress } : null,
      tasks: tasks.slice(0, limit).map(({ id, parent, title, status, done, note, priority, effectivePriority }) => ({ id, parent, title, status, done, note, priority, effectivePriority, openAnnotations: view.annotations.filter(note => note.reply === null && note.target.kind === 'task' && note.target.tree === tree?.id && note.target.task === id).length })),
      total: tasks.length, hasMore: tasks.length > limit }
  }
  const task = input.task === undefined ? undefined : readable?.tasks.find(task => task.id === input.task)
  if (input.task !== undefined && !task) throw new Error('Unknown task')
  return { tree: task === undefined ? readable : { id: tree?.id, title: tree?.title, progress: readable?.progress }, ...(task ? { task } : {}),
    trees: view.trees.map(({ id, title }) => ({ id, title })), reports: { total: view.reports.length, recent: view.reports.slice(-3) },
    annotations: view.annotations.filter(note => note.target.kind !== 'report' && note.target.tree === tree?.id && (input.task === undefined || (note.target.kind === 'task' && note.target.task === input.task))), error: view.error }
}
