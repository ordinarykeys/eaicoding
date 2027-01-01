import { z } from 'zod'
import { annotationId, annotationTargetSchema, annotationText, controlTargetSchema, newId, patchSchema, prioritySchema, taskId, treeId } from './records'
import type { Annotation, AnnotationTarget, ControlTarget, Priority, TaskPatch, Tree } from './records'
import { patchTasks, recordTaskHistory, measureAll } from './tasks'
import { pendingControl, controlTargetsOverlap, reconcileControl } from './controls'
import { Checkpoint } from './checkpoint'
import { MAX_ANNOTATIONS } from './policy'
import { getTimeline, updateTimeline, flushTimeline, MAX_TASKS, MAX_TREES } from './storage'
export { getTimeline, subscribeTimeline, setTimelineReportSettings, createTimelineState, validateTimelineState } from './storage'
export { requestTimelineReport, registerTimelineSummarizer } from './reports'
export type * from './types'

const keySchema = z.string().trim().min(1).max(256)
const titleSchema = z.string().trim().min(1).max(120)
const descriptionSchema = z.string().max(320)
export type TimelineTaskPatch = Omit<TaskPatch, 'id' | 'parent'> & { id: string; parent?: string | null; weight?: number }

/** Stable JSON is used only for local retry identity, never as executable instructions. */
export function timelineFingerprint(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(timelineFingerprint).join(',') + ']'
  if (value !== null && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + timelineFingerprint((value as Record<string, unknown>)[key])).join(',') + '}'
  return JSON.stringify(value) ?? 'null'
}
function treeOf(state: ReturnType<typeof getTimeline>, id?: string): Tree {
  const selected = id === undefined ? state.view.activeTreeId : treeId.parse(id)
  const tree = state.view.trees.find(tree => tree.id === selected)
  if (!tree) throw new Error(id === undefined ? 'Start a tree with timeline_tree first' : 'Unknown task tree')
  return tree
}
function retry(state: ReturnType<typeof getTimeline>, id: string | undefined, kind: 'tree' | 'tasks', fingerprint: string): Tree | undefined {
  if (id === undefined) return
  keySchema.parse(id)
  const call = state.calls.find(call => call.id === id)
  if (!call) return
  if (call.kind !== kind || call.fingerprint !== fingerprint) throw new Error('Timeline retry key was already used with different arguments')
  return treeOf(state, call.tree)
}
function withTree(state: ReturnType<typeof getTimeline>, tree: Tree) {
  const at = Date.now()
  const trees = state.view.trees.some(item => item.id === tree.id) ? state.view.trees.map(item => item.id === tree.id ? tree : item) : [...state.view.trees, tree]
  return { ...state, view: { ...state.view, trees, activeTreeId: tree.id, annotations: state.view.annotations.map(note => reconcileControl(note, trees, at)) } }
}

export function createTimelineTree(sessionId: string, input: { title: string; description?: string; idempotencyKey?: string }): Tree {
  const parsed = z.object({ title: titleSchema, description: descriptionSchema.default(''), idempotencyKey: keySchema.optional() }).strict().parse(input)
  const fingerprint = timelineFingerprint({ title: parsed.title, description: parsed.description })
  let created: Tree | undefined
  updateTimeline(sessionId, state => {
    created = retry(state, parsed.idempotencyKey, 'tree', fingerprint)
    if (created) return state
    if (state.view.trees.length >= MAX_TREES) throw new Error('At most ' + MAX_TREES + ' task trees')
    created = { id: treeId.parse(newId('tree')), title: parsed.title, description: parsed.description, tasks: [], createdAt: Date.now() }
    const next = withTree(state, created)
    return parsed.idempotencyKey === undefined ? next : { ...next, calls: [...state.calls, { id: parsed.idempotencyKey, kind: 'tree', tree: created.id, fingerprint }] }
  })
  return created!
}

export function selectTimelineTree(sessionId: string, id: string): Tree {
  let selected: Tree | undefined
  updateTimeline(sessionId, state => { selected = treeOf(state, id); return state.view.activeTreeId === selected.id ? state : { ...state, view: { ...state.view, activeTreeId: selected.id } } })
  return selected!
}

export function removeTimelineTree(sessionId: string, id: string): boolean {
  treeId.parse(id)
  let removed = false
  updateTimeline(sessionId, state => {
    removed = state.view.trees.some(tree => tree.id === id)
    if (!removed) return state
    const trees = state.view.trees.filter(tree => tree.id !== id)
    return { ...state, view: { ...state.view, trees, activeTreeId: state.view.activeTreeId === id ? (trees.at(-1)?.id ?? null) : state.view.activeTreeId,
      annotations: state.view.annotations.filter(note => note.target.kind === 'report' || note.target.tree !== id) } }
  })
  return removed
}

export function applyTimelinePatch(sessionId: string, input: { tree?: string; tasks: TimelineTaskPatch[]; idempotencyKey?: string }): Tree {
  const parsed = z.object({ tree: treeId.optional(), tasks: z.array(z.unknown()).min(1).max(MAX_TASKS), idempotencyKey: keySchema.optional() }).strict().parse(input)
  const patches = parsed.tasks.map(raw => {
    const value = z.object({ weight: z.number().positive().optional() }).passthrough().parse(raw)
    const { weight, ...patch } = value
    if (weight !== undefined && patch.timeShare !== undefined) throw new Error('Use weight or timeShare, not both')
    return patchSchema.parse({ ...patch, ...(weight === undefined ? {} : { timeShare: weight }) })
  })
  const fingerprint = timelineFingerprint({ tree: parsed.tree ?? null, tasks: patches })
  let edited: Tree | undefined
  updateTimeline(sessionId, state => {
    edited = retry(state, parsed.idempotencyKey, 'tasks', fingerprint)
    if (edited) return state
    const before = treeOf(state, parsed.tree)
    const at = Date.now()
    const tasks = recordTaskHistory(before.tasks, patchTasks(before.tasks, patches, at, MAX_TASKS), at)
    edited = { ...before, tasks, lastTaskUpdate: at }
    const next = withTree(state, edited)
    return parsed.idempotencyKey === undefined ? next : { ...next, calls: [...state.calls, { id: parsed.idempotencyKey, kind: 'tasks', tree: edited.id, fingerprint }] }
  })
  return edited!
}

export function setTimelinePriority(sessionId: string, input: { tree: string; task: string; priority: Priority }): void {
  const parsed = z.object({ tree: treeId, task: taskId, priority: prioritySchema }).strict().parse(input)
  updateTimeline(sessionId, state => {
    const tree = treeOf(state, parsed.tree)
    const task = tree.tasks.find(task => task.id === parsed.task)
    if (!task) throw new Error('Unknown task')
    if (task.priority === parsed.priority) return state
    const at = Date.now()
    const tasks = recordTaskHistory(tree.tasks, tree.tasks.map(task => task.id === parsed.task ? { ...task, priority: parsed.priority, updatedAt: at } : task), at)
    return withTree(state, { ...tree, tasks })
  })
}

function checkTarget(state: ReturnType<typeof getTimeline>, target: AnnotationTarget): void {
  if (target.kind === 'report') { if (!state.view.reports.some(report => report.id === target.report)) throw new Error('Unknown Timeline report') }
  else { const tree = treeOf(state, target.tree); if (target.kind === 'task' && !tree.tasks.some(task => task.id === target.task)) throw new Error('Unknown task') }
}
function duplicateAnnotation(state: ReturnType<typeof getTimeline>, note: Annotation): Annotation | undefined {
  const previous = state.view.annotations.find(item => item.id === note.id)
  if (!previous) return
  if (previous.text !== note.text || timelineFingerprint(previous.target) !== timelineFingerprint(note.target) || previous.control?.action !== note.control?.action) throw new Error('Timeline annotation ID was already used with different arguments')
  return previous
}

export function openTimelineDiscussion(sessionId: string, input: { target: AnnotationTarget; text: string; id?: string }): Annotation {
  const parsed = z.object({ target: annotationTargetSchema, text: annotationText, id: annotationId.optional() }).strict().parse(input)
  let result: Annotation = { id: parsed.id ?? newId('note'), target: parsed.target, text: parsed.text, createdAt: Date.now(), reply: null }
  updateTimeline(sessionId, state => {
    checkTarget(state, result.target)
    const prior = duplicateAnnotation(state, result)
    if (prior) { result = prior; return state }
    if (state.view.annotations.filter(note => note.reply === null).length >= MAX_ANNOTATIONS) throw new Error('Too many open Timeline discussions')
    return { ...state, view: { ...state.view, annotations: [...state.view.annotations, result] } }
  })
  return result
}

export function requestTimelineControl(sessionId: string, input: { target: ControlTarget; intent: 'pause' | 'resume'; text?: string; id?: string }): Annotation {
  const parsed = z.object({ target: controlTargetSchema, intent: z.enum(['pause', 'resume']), text: annotationText.optional(), id: annotationId.optional() }).strict().parse(input)
  let result: Annotation = { id: parsed.id ?? newId('note'), target: parsed.target, text: parsed.text ?? (parsed.intent === 'pause' ? '请暂停这部分工作，并在任务树记录实际状态。' : '请继续这部分工作，并在任务树记录实际状态。'),
    createdAt: Date.now(), reply: null, control: { action: parsed.intent, delivery: 'sending', outcome: null } }
  updateTimeline(sessionId, state => {
    checkTarget(state, result.target)
    const prior = duplicateAnnotation(state, result)
    if (prior) { result = prior; return state }
    if (pendingControl(state.view.annotations, parsed.target, state.view.trees, result.createdAt)) throw new Error('A matching Timeline control request is still awaiting confirmation')
    if (state.view.annotations.filter(note => note.reply === null).length >= MAX_ANNOTATIONS) throw new Error('Too many open Timeline discussions')
    const annotations = state.view.annotations.map(note => note.control !== undefined && (note.control.outcome === null || note.control.outcome.status === 'answered') && controlTargetsOverlap(note.target, result.target, state.view.trees)
      ? { ...note, control: { ...note.control, outcome: { status: 'superseded' as const, at: result.createdAt } } } : note)
    result = reconcileControl(result, state.view.trees, result.createdAt)
    return { ...state, view: { ...state.view, annotations: [...annotations, result] } }
  })
  return result
}

export function setTimelineControlDelivery(sessionId: string, input: { id: string; delivery: 'accepted' | 'unknown' }): void {
  const parsed = z.object({ id: annotationId, delivery: z.enum(['accepted', 'unknown']) }).strict().parse(input)
  updateTimeline(sessionId, state => {
    const note = state.view.annotations.find(note => note.id === parsed.id)
    if (!note?.control) throw new Error('Unknown Timeline control request')
    if (note.control.delivery === 'accepted' || note.control.delivery === parsed.delivery) return state
    return { ...state, view: { ...state.view, annotations: state.view.annotations.map(item => item.id === note.id ? { ...item, control: { ...note.control!, delivery: parsed.delivery } } : item) } }
  })
}

export function replyTimelineDiscussion(sessionId: string, input: { id: string; text: string }): Annotation {
  const parsed = z.object({ id: annotationId, text: annotationText }).strict().parse(input)
  let result: Annotation | undefined
  updateTimeline(sessionId, state => {
    const note = state.view.annotations.find(note => note.id === parsed.id)
    if (!note) throw new Error('Unknown user annotation')
    if (note.reply !== null) { if (note.reply.text !== parsed.text) throw new Error('A saved annotation reply cannot be replaced'); result = note; return state }
    const at = Date.now()
    result = reconcileControl({ ...note, reply: { text: parsed.text, createdAt: at },
      ...(note.control === undefined ? {} : { control: { ...note.control, outcome: note.control.outcome ?? { status: 'answered' as const, at } } }) }, state.view.trees, at)
    return { ...state, view: { ...state.view, annotations: state.view.annotations.map(item => item.id === note.id ? result! : item) } }
  })
  return result!
}

export function exportTimelineCheckpoint(sessionId: string, id?: string): string {
  const state = getTimeline(sessionId)
  return Checkpoint.fromTree(treeOf(state, id), state.view.annotations, Date.now(), sessionId, '0.2.3-alpha.4').toString()
}

export async function importTimelineCheckpoint(sessionId: string, content: string, options: { id?: string; copy?: boolean } = {}): Promise<{ tree: Tree; reused: boolean; resume: string[] }> {
  const parsed = z.object({ id: keySchema.optional(), copy: z.boolean().default(false) }).strict().parse(options)
  if (typeof content !== 'string') throw new Error('Timeline checkpoint must be JSON text')
  const checkpoint = Checkpoint.fromString(content)
  const canonical = timelineFingerprint(checkpoint.toJson())
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  const fingerprint = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('')
  const key = parsed.id ?? (parsed.copy ? globalThis.crypto.randomUUID() : fingerprint)
  let result: { tree: Tree; reused: boolean; resume: string[] } | undefined
  updateTimeline(sessionId, state => {
    const previous = state.imports.find(item => item.id === key)
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Error('Timeline import ID was already used with different content')
      const tree = state.view.trees.find(tree => tree.id === previous.tree)
      if (!tree) throw new Error('This imported tree was removed; explicitly import a new copy')
      result = { tree, reused: true, resume: [...previous.resume] }; return state
    }
    if (!parsed.copy) {
      const identical = state.imports.find(item => item.fingerprint === fingerprint && state.view.trees.some(tree => tree.id === item.tree))
      if (identical) {
        result = { tree: treeOf(state, identical.tree), reused: true, resume: [...identical.resume] }
        return { ...state, imports: [...state.imports, { ...identical, id: key }] }
      }
    }
    if (state.view.trees.length >= MAX_TREES) throw new Error('At most ' + MAX_TREES + ' task trees')
    const restored = checkpoint.restore(newId('tree'), Date.now())
    const next = withTree(state, restored.tree)
    result = { tree: restored.tree, reused: false, resume: restored.resume }
    return { ...next, imports: [...state.imports, { id: key, fingerprint, tree: restored.tree.id, resume: restored.resume }],
      view: { ...next.view, annotations: [...next.view.annotations, ...restored.annotations] } }
  })
  await flushTimeline(sessionId)
  return result!
}

/** Environment tools have no task identity, so unresolved pause requests gate the next safe boundary. */
export function getTimelineBoundaryState(sessionId: string): { pauseEnvironment: boolean; pendingControls: Annotation[]; prompt: string } {
  const { view } = getTimeline(sessionId)
  const pendingControls = view.annotations.filter(note => note.control !== undefined && (note.control.outcome === null || note.control.outcome.status === 'answered'))
  const selected = view.trees.find(tree => tree.id === view.activeTreeId)
  // A confirmed branch resume must still lift the older tree pause after it leaves pendingControls.
  const latestBoundaryControl = [...view.annotations].reverse().find(note =>
    note.target.kind !== 'report' && note.target.tree === view.activeTreeId && note.control !== undefined &&
    (note.target.kind === 'tree' || (note.control.action === 'resume' && note.control.outcome?.status === 'applied')))
  const parents = new Set(selected?.tasks.filter(task => task.status !== 'retired').map(task => task.parent) ?? [])
  const unfinished = selected?.tasks.filter(task => !parents.has(task.id) && !['done', 'retired'].includes(task.status)) ?? []
  const resumeRequested = pendingControls.some(note => note.control?.action === 'resume' && note.target.kind !== 'report' && note.target.tree === view.activeTreeId)
  const treePaused = latestBoundaryControl?.control?.action === 'pause' && !['completed', 'unavailable', 'superseded'].includes(latestBoundaryControl.control.outcome?.status ?? '') && !resumeRequested
  const allPaused = unfinished.length > 0 && unfinished.every(task => task.status === 'paused') && !resumeRequested
  const pauseEnvironment = pendingControls.some(note => note.control?.action === 'pause') || Boolean(treePaused) || allPaused
  const prompt = pauseEnvironment ? 'A user Timeline pause is in effect. Before environment work, apply requested pause states to the addressed leaves with timeline_tasks and save the reply with timeline_reply. Keep the paused scope stopped until the user explicitly requests resume. Timeline metadata tools remain available.' : ''
  return { pauseEnvironment, pendingControls, prompt }
}

export function getTimelineProgress(sessionId: string, id?: string) {
  const state = getTimeline(sessionId)
  const tree = state.view.trees.find(tree => tree.id === (id ?? state.view.activeTreeId))
  return tree ? measureAll(tree.tasks, true).get(null) ?? null : null
}
