/* Adapted from DeepSeek Harness da0d984, experimental/timeline (MIT © 2026 DeepSeek). See UPSTREAM.md. */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { X, TreeStructure } from '@phosphor-icons/react'
import { useTranslation } from 'react-i18next'
import { useChatStore } from '@/stores/chat'
import { controlTargetsOverlap, latestControl } from '@/services/timeline/controls'
import { getTimeline, subscribeTimeline, setTimelinePriority, openTimelineDiscussion, requestTimelineControl, setTimelineControlDelivery, importTimelineCheckpoint, removeTimelineTree } from '@/services/timeline/api'
import type { Annotation, AnnotationTarget, Task, Tree } from '@/services/timeline/records'
import { measureAll } from '@/services/timeline/tasks'
import { Progress, formatProgress } from './Progress'
import { TaskTree } from './TaskTree'
import { Details } from './Details'
import { Schedule } from './Schedule'
import { DiscussionHistory } from './Annotations'
import { emptyDraft, createViewState } from './store'
import type { ViewState } from './store'
import type { DetailTarget } from './navigation'
import type { AnnotationRequest, ImportRequest, PriorityRequest, TaskRequest } from './actions'
import { Button } from './primitives'
import { translateTimeline } from './locales'
import { TaskEditor } from './TaskEditor'
import type { EditorTarget } from './TaskEditor'
import { ReportSettings } from './ReportSettings'
import '@/styles/timeline.css'

export type TimelineContinue = (text: string, controlId?: string) => void | Promise<void>
export function useTimeline(sessionId: string) {
  const subscribe = useCallback((listener: () => void) => subscribeTimeline(sessionId, listener), [sessionId])
  const snapshot = useCallback(() => getTimeline(sessionId), [sessionId])
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

/** Composer progress uses exactly the same acknowledged weighted tree as the panel. */
export function TimelineProgress({ sessionId, onOpen }: { sessionId: string; onOpen: () => void }) {
  const { view } = useTimeline(sessionId)
  const { i18n } = useTranslation()
  const t = useMemo(() => translateTimeline(i18n.language || 'zh-CN'), [i18n.language])
  const tree = view.trees.find(item => item.id === view.activeTreeId)
  const overall = useMemo(() => measureAll(tree?.tasks ?? [], true).get(null), [tree])
  if (!tree || !overall) return null
  return <div className="timeline-dock timeline-host-dock" data-status={overall.status}>
    <button type="button" className="timeline-dock-open" aria-label="打开任务进度" onClick={onOpen}><TreeStructure size={16} /><span>{tree.title}</span><strong>{formatProgress(overall.progress)}%</strong></button>
    <Progress value={overall.progress} status={overall.status} label={tree.title + ' 进度'} parts={overall.parts} t={t} />
  </div>
}

export function TimelinePanel(props: { sessionId: string; onClose: () => void; onContinue?: TimelineContinue }) { return <SessionPanel key={props.sessionId} {...props} /> }
function SessionPanel({ sessionId, onClose, onContinue }: { sessionId: string; onClose: () => void; onContinue?: TimelineContinue }) {
  const timeline = useTimeline(sessionId), view = timeline.view
  const running = useChatStore(state => state.sessions.find(session => session.id === sessionId)?.messages.some(message => message.isStreaming) ?? false)
  const { i18n } = useTranslation(), id = useId()
  const locale = i18n.language || 'zh-CN'
  const t = useMemo(() => translateTimeline(locale), [locale])
  const [state, setState] = useState<ViewState>(createViewState)
  const [editor, setEditor] = useState<EditorTarget | null>(null)
  const [now, setNow] = useState(Date.now)
  const container = useRef<HTMLElement>(null)
  const restore = useRef<{ scrollTop: number; target: DetailTarget | null } | null>(null)
  const lastAction = useRef(onClose); lastAction.current = onClose
  const update = useCallback((patch: Partial<ViewState>) => setState(current => ({ ...current, ...patch })), [])
  const pages = state.details[state.tab], page = pages.at(-1)
  const draftKey = JSON.stringify(page?.target)
  const playback = { annotations: view.annotations, trees: view.trees, now, running }
  const selectedTree = view.trees.find(tree => tree.id === (state.tree ?? view.activeTreeId))
  const detailTarget = page?.target
  const detailTree = detailTarget?.kind === 'task' ? view.trees.find(tree => tree.id === detailTarget.tree) : undefined
  const selectedTask = detailTarget?.kind === 'task' ? detailTree?.tasks.find(task => task.id === detailTarget.task) : undefined
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 15000); return () => clearInterval(timer) }, [])
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    container.current?.querySelector<HTMLButtonElement>('[data-timeline-close]')?.focus({ preventScroll: true })
    return () => { if (previous?.isConnected && !container.current?.contains(previous)) previous.focus({ preventScroll: true }) }
  }, [])
  useLayoutEffect(() => {
    const root = container.current, location = restore.current
    if (!root || !location) return
    restore.current = null
    const target = location.target
    const control = target === null ? root.querySelector<HTMLButtonElement>('[data-detail-back]') : Array.from(root.querySelectorAll<HTMLButtonElement>('[data-task-id],[data-report-id]')).find(button => target.kind === 'task' ? button.dataset.taskId === target.task && button.dataset.treeId === target.tree : button.dataset.reportId === target.report)
    control?.closest('details')?.setAttribute('open', '')
    ;(root.querySelector<HTMLElement>('.timeline-detail-scroll') ?? root).scrollTop = location.scrollTop
    ;(control ?? root.querySelector<HTMLElement>('[role=tabpanel]'))?.focus({ preventScroll: true })
  }, [pages])
  const open = useCallback((target: DetailTarget) => {
    const root = container.current; restore.current = { scrollTop: 0, target: null }
    setState(current => ({ ...current, details: { ...current.details, [current.tab]: [...current.details[current.tab], { target, scrollTop: (root?.querySelector<HTMLElement>('.timeline-detail-scroll') ?? root)?.scrollTop ?? 0 }] } }))
  }, [])
  const back = () => { if (!page) return; restore.current = page; update({ details: { ...state.details, [state.tab]: pages.slice(0, -1) } }) }
  const describe = (annotation: Annotation): string => {
    const target = annotation.target
    const reference = target.kind === 'report' ? '报告：' + target.report : '任务树：' + target.tree + (target.kind === 'task' ? '\n任务：' + target.task : '')
    return [reference, '讨论引用：' + annotation.id, annotation.text, '请使用 timeline_read 检查相关范围，并通过 timeline_reply 回复此讨论。'].join('\n')
  }
  const annotate = async (request: AnnotationRequest) => {
    const annotation = openTimelineDiscussion(sessionId, request)
    if (!onContinue) return { notified: false }
    try { await onContinue(describe(annotation)); return { notified: true } } catch { return { notified: false } }
  }
  const requestTask = async (request: TaskRequest) => {
    const target = request.task ? { kind: 'task' as const, tree: request.tree.id, task: request.task.id } : { kind: 'tree' as const, tree: request.tree.id }
    const current = getTimeline(sessionId).view
    const receipt = current.annotations.find(note => note.id === request.controlId && controlTargetsOverlap(note.target, target, current.trees))
    const previous = receipt ?? latestControl(current.annotations, target)
    const retry = previous?.control?.action === request.action && (previous.control.outcome === null || previous.control.outcome.status === 'answered')
    const annotation = retry ? previous : requestTimelineControl(sessionId, { target, intent: request.action })
    try {
      if (onContinue) { await onContinue(describe(annotation), annotation.id); setTimelineControlDelivery(sessionId, { id: annotation.id, delivery: 'accepted' }) }
      else setTimelineControlDelivery(sessionId, { id: annotation.id, delivery: 'unknown' })
    } catch (error) { setTimelineControlDelivery(sessionId, { id: annotation.id, delivery: 'unknown' }); throw error }
  }
  const setPriority = async (request: PriorityRequest) => {
    setTimelinePriority(sessionId, request)
    if (request.priority === 'P0' && onContinue) await onContinue('用户将任务优先级设为 P0。任务树：' + request.tree + '；任务：' + request.task + '。请在安全节点读取 timeline_read 并调整工作顺序，保留暂停与阻塞状态。')
  }
  const importTree = async (request: ImportRequest) => {
    const result = await importTimelineCheckpoint(sessionId, request.content, { id: request.id, copy: request.copy })
    let notified = false
    if (request.continue && onContinue) { try { await onContinue('用户导入了任务树 ' + result.tree.id + '，请读取 timeline_read 并继续剩余工作。\n' + result.resume.join('\n')); notified = true } catch { /* The committed import remains visible; the transfer reports uncertain delivery. */ } }
    return { tree: result.tree.id, notified }
  }
  const removeTree = async (tree: Tree['id']) => { removeTimelineTree(sessionId, tree); return { removed: true, notified: true } }
  const tabIds = ['tasks', 'timeline'] as const
  return <section className="dsh-timeline timeline-panel" role="dialog" aria-label="任务时间线" ref={container} data-detail={page?.target.kind} onKeyDown={event => { if (event.key === 'Escape' && !editor && !event.defaultPrevented && event.currentTarget.contains(event.target as Node)) { event.preventDefault(); event.stopPropagation(); lastAction.current() } }}>
    <header className="timeline-panel-header"><span><strong>时间线</strong><small>任务树与定时报告</small></span><Button className="timeline-icon-button" data-timeline-close aria-label="关闭时间线" onClick={onClose}><X size={18} /></Button></header>
    <div className="timeline-tabs" role="tablist" aria-label="时间线">{tabIds.map((tab, index) => <button type="button" key={tab} id={id + '-' + tab} role="tab" data-tab={tab} aria-selected={state.tab === tab} aria-controls={id + '-content'} tabIndex={state.tab === tab ? 0 : -1} onClick={() => update({ tab })} onKeyDown={event => { const next = event.key === 'Home' ? tabIds[0] : event.key === 'End' ? tabIds[1] : event.key === 'ArrowRight' || event.key === 'ArrowLeft' ? tabIds[(index + 1) % 2] : undefined; if (!next) return; event.preventDefault(); update({ tab: next }); event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('[data-tab=' + next + ']')?.focus() }}>{t(tab === 'tasks' ? 'tasks' : 'reports')}{tab === 'timeline' && <span className="timeline-tab-count">{view.reports.filter(report => report.source !== 'no-activity').length}</span>}</button>)}</div>
    <div role="tabpanel" id={id + '-content'} aria-labelledby={id + '-' + state.tab} tabIndex={0}>
      {page ? <><div className="timeline-edit-actions">{page.target.kind === 'task' && <Button disabled={running || !selectedTask} onClick={() => { if (detailTree && selectedTask) setEditor({ kind: 'task', tree: detailTree, task: selectedTask }) }}>编辑任务</Button>}</div><Details view={view} locale={locale} target={page.target} decimals={2} back={back} open={open} requestTask={requestTask} playback={playback} setPriority={setPriority} annotate={annotate} annotationDraft={{ draft: state.drafts[draftKey] ?? emptyDraft, update: patch => setState(current => ({ ...current, drafts: { ...current.drafts, [draftKey]: { ...emptyDraft, ...current.drafts[draftKey], ...patch } } })) }} t={t} /></> : state.tab === 'tasks' ? <>
        <div className="timeline-edit-actions"><Button disabled={running} onClick={() => setEditor({ kind: 'tree' })}>新建任务树</Button><Button disabled={running || !selectedTree} onClick={() => { if (selectedTree) setEditor({ kind: 'task', tree: selectedTree }) }}>新增任务</Button></div>
        <TaskTree sessionId={sessionId} view={view} state={state} now={now} decimals={2} update={update} toggle={(tree, task) => setState(current => { const collapsed = current.collapsed[tree] ?? []; return { ...current, collapsed: { ...current.collapsed, [tree]: collapsed.includes(task) ? collapsed.filter(id => id !== task) : [...collapsed, task] } } })} openTask={(tree, task) => open({ kind: 'task', tree, task })} requestTask={requestTask} playback={playback} running={running} importTree={importTree} removeTree={removeTree} t={t} />
      </> : <><ReportSettings sessionId={sessionId} settings={timeline.settings} />{!timeline.settings.reportsEnabled && <p className="timeline-notice" role="status">{t('reportsDisabled')}</p>}{view.error && <p className="timeline-error" role="alert">{view.error}</p>}<Schedule locale={locale} cadence={timeline.settings} view={view} state={state} now={now} update={update} openReport={report => open({ kind: 'report', report })} t={t} /></>}
      {!page && <DiscussionHistory locale={locale} view={view} open={state.historyOpen} onToggle={historyOpen => update({ historyOpen })} t={t} />}
    </div>
    {editor && <TaskEditor key={editor.kind === 'tree' ? 'tree' : editor.tree.id + ':' + (editor.task?.id ?? 'new')} sessionId={sessionId} target={editor} close={() => setEditor(null)} saved={tree => update({ tree: tree.id })} t={t} />}
  </section>
}
