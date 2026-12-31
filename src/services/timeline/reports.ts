// Report coverage, elapsed thresholds and rollup selection adapted from DSH timeline/reports.ts.
import { useChatStore } from '@/stores/chat'
import type { ChatMessage } from '@/types/llm'
import { newId, reportId, reportSchema } from './records'
import { parseSummary } from './prompt'
import type { IntervalReport, Summary } from './records'
import { activeRanges, mergeRanges, reportPeriods, reportRanges } from './periods'
import { HISTORY_MS, MINUTE_MS } from './policy'
import { getTimeline, updateTimeline, subscribeTimeline, flushTimeline } from './storage'

export interface TimelineSummaryRequest {
  sessionId: string
  draft: IntervalReport
  previous?: Summary
  children: readonly IntervalReport[]
  messages: readonly ChatMessage[]
  signal: AbortSignal
}
export type TimelineSummarizer = (request: TimelineSummaryRequest) => Promise<Summary>
let registered: TimelineSummarizer | undefined
export function registerTimelineSummarizer(summarizer: TimelineSummarizer): () => void {
  registered = summarizer
  return () => { if (registered === summarizer) registered = undefined }
}

/** Exactly one report operation per session, including manual requests. */
const inFlight = new Map<string, Promise<IntervalReport[]>>()
const controllers = new Map<string, AbortController>()

/** Host model/account changes must cancel summaries made with the previous route. */
export function cancelTimelineReports(sessionId?: string, reason: unknown = new Error('Timeline report route changed')): void {
  if (sessionId !== undefined) controllers.get(sessionId)?.abort(reason)
  else for (const controller of controllers.values()) controller.abort(reason)
}

/** Combine unconsumed children once the level's elapsed-time threshold is reached. */
export function rollupBatch(reports: readonly IntervalReport[], level: number, period: number, policy: string, now: number): IntervalReport[] {
  const parents = reports.filter(item => item.level === level && item.policy === policy)
  const used = new Set(parents.flatMap(item => item.children))
  const available = reports.filter(item => item.level === level - 1 && item.policy === policy && Math.max(item.end, item.createdAt ?? item.end) <= now && !used.has(item.id)).sort((a, b) => a.end - b.end)
  const start = parents.length === 0 ? (available[0]?.start ?? now) : parents.reduce((end, item) => Math.max(end, item.end, item.createdAt ?? item.end), 0)
  return now - start >= period ? available : []
}

/** Runtime reports actual public turn brackets and completed-tool totals; no inferred idle work. */
export function recordTimelineActivity(sessionId: string, input: { running: boolean; toolCount?: number; at?: number }): void {
  const at = input.at ?? Date.now()
  if (!Number.isFinite(at) || at < 0) throw new Error('Invalid Timeline activity timestamp')
  updateTimeline(sessionId, state => {
    if (input.toolCount !== undefined && (!Number.isSafeInteger(input.toolCount) || input.toolCount < state.toolCount)) throw new Error('Timeline tool count cannot decrease')
    const toolCount = input.toolCount ?? state.toolCount
    const activity = { ...state.activity }
    if (input.running && activity.open === null) activity.open = at
    if (!input.running && activity.open !== null) {
      if (at < activity.open) throw new Error('Timeline turn ends before it starts')
      activity.ranges = mergeRanges([...activity.ranges, [activity.open, at]])
      activity.open = null
    }
    return { ...state, activity, toolCount }
  })
}

async function boundedSummary(summarizer: TimelineSummarizer, request: TimelineSummaryRequest): Promise<Summary> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  let cancel: (() => void) | undefined
  try {
    const result = await Promise.race([summarizer(request), new Promise<never>((_, reject) => {
      cancel = () => reject(request.signal.reason ?? new Error('Timeline report canceled'))
      request.signal.addEventListener('abort', cancel, { once: true })
      if (request.signal.aborted) cancel()
      timeout = setTimeout(() => reject(new Error('Timeline summary timed out')), 60000)
    })])
    request.signal.throwIfAborted()
    return parseSummary(JSON.stringify(result), undefined)
  } finally { if (timeout !== undefined) clearTimeout(timeout); if (cancel) request.signal.removeEventListener('abort', cancel) }
}

export function generateTimelineReports(sessionId: string, summarizer: TimelineSummarizer, options: { now?: number; force?: boolean; signal?: AbortSignal } = {}): Promise<IntervalReport[]> {
  const pending = inFlight.get(sessionId)
  if (pending) return pending
  const operation = Promise.resolve().then(async () => {
    const initial = getTimeline(sessionId)
    if (!initial.settings.reportsEnabled && !options.force) return []
    const session = useChatStore.getState().sessions.find(session => session.id === sessionId)
    if (!session) throw new Error('Unknown Timeline session')
    if (session.archivedAt !== undefined) throw new Error('会话已归档，请先恢复后再生成时间线报告。')
    const now = options.now ?? Date.now()
    if (!Number.isFinite(now) || now < 0) throw new Error('Invalid report time')
    const settings = initial.settings
    const policy = JSON.stringify([settings.intervalMs, ...settings.rollupFactors])
    const settingsKey = JSON.stringify(settings)
    const controller = new AbortController()
    controllers.set(sessionId, controller)
    const forwardAbort = () => controller.abort(options.signal?.reason)
    options.signal?.addEventListener('abort', forwardAbort, { once: true })
    if (options.signal?.aborted) forwardAbort()
    const unsubscribe = useChatStore.subscribe((state, previous) => {
      if (state.sessions === previous.sessions) return
      const current = state.sessions.find(session => session.id === sessionId)
      if (!current || current.archivedAt !== undefined || JSON.stringify(getTimeline(sessionId).settings) !== settingsKey) controller.abort(new Error('Timeline report settings changed'))
    })
    const signal = controller.signal
    const results: IntervalReport[] = []
    const messages = structuredClone(session.messages.flatMap(message => {
      if (!message.isStreaming) return [message]
      const completed = message.agentTrace?.steps.filter(step => step.endedAt > 0) ?? []
      if (!message.agentTrace || completed.length === 0) return []
      return [{ ...message, content: completed.map(step => step.assistantText).filter(Boolean).join(String.fromCharCode(10)),
        reasoningContent: completed.map(step => step.reasoningContent ?? '').filter(Boolean).join(String.fromCharCode(10)),
        providerMessage: undefined, activeToolCallId: undefined, toolCalls: completed.flatMap(step => step.toolCalls),
        agentTrace: { ...message.agentTrace, steps: completed, finalAnswer: '' } }]
    }))
    const capturedTools = new Set(messages.flatMap(message => [
      ...(message.role === 'tool' && message.toolCallId ? [message.toolCallId] : []),
      ...(message.agentTrace?.steps.flatMap(step => step.toolResults.map(result => result.toolCallId)) ?? []),
    ]))
    const save = async (draft: IntervalReport, children: IntervalReport[]) => {
      signal.throwIfAborted()
      const previous = [...getTimeline(sessionId).view.reports].reverse().find(report => report.level === 0 && report.end <= draft.start)?.summary
      const summary = draft.source === 'no-activity' ? draft.summary : await boundedSummary(summarizer, { sessionId, draft, children, messages, previous, signal })
      signal.throwIfAborted()
      const report = reportSchema.parse({ ...draft, summary, createdAt: now })
      const beforeCommit = getTimeline(sessionId)
      updateTimeline(sessionId, state => {
        signal.throwIfAborted()
        if (JSON.stringify(state.settings) !== settingsKey) throw new Error('Timeline report settings changed')
        if (state.view.reports.some(item => item.id === report.id)) return state
        const reports = [...state.view.reports, report].filter(item => item.end >= now - HISTORY_MS)
        const reportIds = new Set(reports.map(report => report.id))
        return { ...state, covered: report.level === 0 ? Math.max(state.covered, report.covered) : state.covered,
          lastReportEnd: report.level === 0 ? Math.max(state.lastReportEnd, report.end) : state.lastReportEnd,
          activity: report.level === 0 ? { ...state.activity, olderWorkMs: 0 } : state.activity,
          view: { ...state.view, reports, error: null, annotations: state.view.annotations.filter(note => note.target.kind !== 'report' || reportIds.has(note.target.report)) } }
      })
      try { await flushTimeline(sessionId) }
      catch (error) {
        updateTimeline(sessionId, state => ({ ...state, covered: beforeCommit.covered, lastReportEnd: beforeCommit.lastReportEnd,
          activity: { ...state.activity, olderWorkMs: state.activity.olderWorkMs + beforeCommit.activity.olderWorkMs },
          view: { ...state.view, reports: state.view.reports.filter(item => item.id !== report.id),
            annotations: state.view.annotations.filter(note => note.target.kind !== 'report' || note.target.report !== report.id) } }))
        throw error
      }
      results.push(report)
    }
    try {
      signal.throwIfAborted()
      const start = initial.toolCount === 0 && initial.view.reports.length === 0
        ? (initial.activity.ranges[0]?.[0] ?? initial.activity.open ?? initial.lastReportEnd)
        : initial.lastReportEnd
      const last = initial.view.reports.reduce((end, report) => report.level === 0 ? Math.max(end, report.createdAt ?? report.end) : end, start)
      const ranges = activeRanges(initial.activity, start, now)
      const hasActivity = initial.toolCount > initial.covered || initial.activity.olderWorkMs > 0 || ranges.length > 0
      const completeContext = !session.messages.some(message => message.isStreaming) || capturedTools.size >= initial.toolCount
      if (now > start && (options.force || now - last >= settings.intervalMs) && hasActivity && completeContext) {
        await save({ id: reportId.parse(newId('report')), level: 0, start, end: now, policy, children: [],
          source: initial.toolCount === initial.covered ? 'no-activity' : 'model', toolCount: Math.max(0, initial.toolCount - initial.covered), covered: initial.toolCount, contextSeq: messages.length,
          workMs: ranges.reduce((sum, [from, to]) => sum + to - from, initial.activity.olderWorkMs), ranges,
          summary: { progress: ['无工具活动。'], uncertainties: [], userActions: [] } }, [])
      }
      for (const [level, period] of reportPeriods(settings).entries()) {
        if (level === 0) continue
        const state = getTimeline(sessionId)
        const children = rollupBatch(state.view.reports, level, period, policy, now)
        const first = children[0], last = children.at(-1)
        if (!first || !last) continue
        const childRanges = children.map(child => reportRanges(child, state.activity))
        const ranges = childRanges.every(value => value !== undefined) ? mergeRanges(childRanges.flat()) : undefined
        await save({ id: reportId.parse(newId('report')), level, start: first.start, end: last.end, policy, children: children.map(item => item.id),
          source: children.every(item => item.source === 'no-activity') ? 'no-activity' : 'model', toolCount: children.reduce((sum, item) => sum + item.toolCount, 0), covered: last.covered, contextSeq: last.contextSeq,
          workMs: children.reduce((sum, item) => sum + (item.workMs ?? 0), 0), ...(ranges === undefined ? {} : { ranges }),
          summary: { progress: ['无工具活动。'], uncertainties: [], userActions: [] } }, children)
      }
      return results
    } catch (error) {
      if (!signal.aborted) updateTimeline(sessionId, state => ({ ...state, view: { ...state.view, error: error instanceof Error ? error.message : String(error) } }))
      throw error
    } finally { unsubscribe(); options.signal?.removeEventListener('abort', forwardAbort); controller.abort(); if (controllers.get(sessionId) === controller) controllers.delete(sessionId) }
  }).finally(() => { if (inFlight.get(sessionId) === operation) inFlight.delete(sessionId) })
  inFlight.set(sessionId, operation)
  return operation
}

export function requestTimelineReport(sessionId: string): Promise<IntervalReport[]> {
  if (!registered) return Promise.reject(new Error('Timeline report summarizer is unavailable'))
  return generateTimelineReports(sessionId, registered, { force: true })
}

/** The runtime owns this lifecycle. Idle sessions do not retain timers. */
export function startTimelineReportScheduler(sessionId: string, summarizer: TimelineSummarizer, options: { signal?: AbortSignal; onError?: (error: unknown) => void } = {}): () => void {
  const controller = new AbortController()
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true; clearInterval(timer); unsubscribe(); options.signal?.removeEventListener('abort', stop); controller.abort(new Error('Timeline scheduler stopped'))
  }
  const tick = () => {
    const state = getTimeline(sessionId)
    if (stopped || !state.settings.reportsEnabled || state.activity.open === null) return
    void generateTimelineReports(sessionId, summarizer, { signal: controller.signal }).catch(error => { if (!controller.signal.aborted) options.onError?.(error) })
  }
  const timer = setInterval(tick, MINUTE_MS)
  const unsubscribe = subscribeTimeline(sessionId, tick)
  options.signal?.addEventListener('abort', stop, { once: true })
  if (options.signal?.aborted) stop(); else tick()
  return stop
}
