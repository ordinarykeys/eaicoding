import { z } from 'zod'
import { useChatStore } from '@/stores/chat'
import { flushChatStorage } from '@/stores/chat-storage'
import { activitySchema, viewSchema } from './records'
import { patchTasks } from './tasks'
import { defaultReportCadence } from './policy'
import { reportPeriods, validReportPeriods } from './periods'
import type { TimelineReportSettings, TimelineState } from './types'

export const MAX_TREES = 32
export const MAX_TASKS = 1000
const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
export const reportSettingsSchema = z.object({
  reportsEnabled: z.boolean(),
  intervalMs: z.number().int().positive(),
  rollupFactors: z.array(z.number().finite().gt(1)).max(4),
}).strict().refine(value => validReportPeriods(reportPeriods(value)), { message: 'Report periods must increase, start between one minute and one day, and fit within seven days' })
const stateSchema = z.object({
  version: z.literal(1), revision: counter, view: viewSchema, settings: reportSettingsSchema,
  activity: activitySchema, toolCount: counter, covered: counter, lastReportEnd: z.number().nonnegative().finite(),
  calls: z.array(z.object({ id: z.string().min(1).max(256), kind: z.enum(['tree', 'tasks']), tree: z.string(), fingerprint: z.string() }).strict()).max(10000),
  imports: z.array(z.object({ id: z.string().min(1).max(256), fingerprint: z.string(), tree: z.string(), resume: z.array(z.string()) }).strict()).max(1000),
}).strict()
const emptyBySession = new WeakMap<object, TimelineState>()
const validated = new WeakMap<object, TimelineState>()

export function createTimelineState(at = Date.now()): TimelineState {
  return { version: 1, revision: 0, view: { trees: [], annotations: [], activeTreeId: null, reports: [], error: null },
    settings: { reportsEnabled: false, intervalMs: defaultReportCadence.intervalMs, rollupFactors: [...defaultReportCadence.rollupFactors] },
    activity: { start: at, olderWorkMs: 0, ranges: [], open: null }, toolCount: 0, covered: 0, lastReportEnd: at, calls: [], imports: [] }
}

export function validateTimelineState(input: unknown): TimelineState {
  const state = stateSchema.parse(input)
  if (state.covered > state.toolCount) throw new Error('Report coverage exceeds observed tools')
  if (state.view.trees.length > MAX_TREES || state.view.annotations.length > 10000) throw new Error('Timeline data exceeds session limits')
  const treeIds = new Set<string>()
  for (const tree of state.view.trees) {
    if (treeIds.has(tree.id)) throw new Error('Duplicate Timeline tree')
    treeIds.add(tree.id)
    const parents = new Set(tree.tasks.filter(task => task.status !== 'retired').map(task => task.parent))
    const patches = tree.tasks.map(({ id, parent, title, description, status, done, timeShare, remaining, mode, note, details }) => ({
      id, parent, title, description, timeShare, mode, note, details,
      ...(parents.has(id) ? {} : { status, done, remaining }),
    }))
    if (patches.length) patchTasks([], patches, tree.createdAt, MAX_TASKS, 'checkpoint')
  }
  if (state.view.activeTreeId !== null && !treeIds.has(state.view.activeTreeId)) throw new Error('Unknown active Timeline tree')
  const reportIds = new Set(state.view.reports.map(report => report.id))
  if (reportIds.size !== state.view.reports.length) throw new Error('Duplicate Timeline report')
  for (const report of state.view.reports) if (report.end <= report.start) throw new Error('Invalid report coverage')
  const annotationIds = new Set<string>()
  for (const note of state.view.annotations) {
    if (annotationIds.has(note.id)) throw new Error('Duplicate Timeline annotation')
    annotationIds.add(note.id)
    const target = note.target
    if (target.kind === 'report') { if (!reportIds.has(target.report)) throw new Error('Unknown annotation report') }
    else { const tree = state.view.trees.find(tree => tree.id === target.tree);
      if (!tree || (target.kind === 'task' && !tree.tasks.some(task => task.id === target.task))) throw new Error('Unknown annotation task tree')
    }
  }
  return state
}

export function getTimeline(sessionId: string): TimelineState {
  const session = useChatStore.getState().sessions.find(session => session.id === sessionId)
  if (!session) return EMPTY_TIMELINE
  if (!session.timeline) {
    let empty = emptyBySession.get(session)
    if (!empty) { empty = createTimelineState(session.createdAt); emptyBySession.set(session, empty) }
    return empty
  }
  const raw = session.timeline
  let state = validated.get(raw)
  if (!state) {
    state = validateTimelineState(raw)
    // A persisted open bracket cannot authorize counting work after a process restart.
    if (state.activity.open !== null) state = { ...state, activity: { ...state.activity, open: null } }
    validated.set(raw, state)
  }
  return state
}
const EMPTY_TIMELINE = createTimelineState(0)

export function subscribeTimeline(sessionId: string, listener: () => void): () => void {
  return useChatStore.subscribe((state, previous) => {
    const current = state.sessions.find(session => session.id === sessionId)
    const prior = previous.sessions.find(session => session.id === sessionId)
    if (current?.timeline !== prior?.timeline || Boolean(current) !== Boolean(prior)) listener()
  })
}

/** Synchronous validation and one immutable store write preserve patch atomicity. */
export function updateTimeline(sessionId: string, change: (state: TimelineState) => TimelineState): TimelineState {
  const store = useChatStore.getState()
  if (!store.sessions.some(session => session.id === sessionId)) throw new Error('Unknown Timeline session')
  const previous = getTimeline(sessionId)
  const next = change(previous)
  if (next === previous) return previous
  const checked = validateTimelineState({ ...next, revision: previous.revision + 1 })
  validated.set(checked, checked)
  store.updateSession(sessionId, { timeline: checked })
  return checked
}

/** Requeue the same local snapshot on retries, then wait for the existing split-session write chain. */
export async function flushTimeline(sessionId: string): Promise<void> {
  const store = useChatStore.getState()
  const session = store.sessions.find(session => session.id === sessionId)
  if (!session) throw new Error('Unknown Timeline session')
  if (session.timeline) store.updateSession(sessionId, { timeline: session.timeline })
  await flushChatStorage()
}

export function setTimelineReportSettings(sessionId: string, patch: Partial<TimelineReportSettings>): TimelineReportSettings {
  return updateTimeline(sessionId, state => ({ ...state, settings: reportSettingsSchema.parse({ ...state.settings, ...patch }) })).settings
}
