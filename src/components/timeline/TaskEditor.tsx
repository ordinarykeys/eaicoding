import { useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { applyTimelinePatch, createTimelineTree, getTimeline } from '@/services/timeline/api'
import { statuses } from '@/services/timeline/records'
import type { Task, Tree } from '@/services/timeline/records'
import { Button, Modal } from './primitives'
import type { Translate } from './locales'

export type EditorTarget = { kind: 'tree' } | { kind: 'task'; tree: Tree; task?: Task }
export function TaskEditor({ sessionId, target, close, saved, t }: { sessionId: string; target: EditorTarget; close: () => void; saved: (tree: Tree) => void; t: Translate }) {
  const task = target.kind === 'task' ? target.task : undefined
  const [title, setTitle] = useState(task?.title ?? '')
  const [description, setDescription] = useState(task?.description ?? '')
  const [parent, setParent] = useState(task?.parent ?? '')
  const [status, setStatus] = useState<Task['status']>(task?.status ?? 'pending')
  const [weight, setWeight] = useState(String(task?.timeShare ?? 1))
  const [done, setDone] = useState(String(task?.done[0] ?? 0))
  const [total, setTotal] = useState(String(task?.done[1] ?? 1))
  const [note, setNote] = useState(task?.note ?? '')
  const [details, setDetails] = useState(task?.details ?? '')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const original = useRef(task?.updatedAt)
  const taskId = useRef(task?.id ?? crypto.randomUUID() as Task['id'])
  const titleText = target.kind === 'tree' ? '新建任务树' : task ? '编辑任务' : '新增任务'
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (pending.current) return
    pending.current = true; setBusy(true); setError('')
    try {
      let tree: Tree
      if (target.kind === 'tree') tree = createTimelineTree(sessionId, { title: title.trim(), description })
      else {
        const current = getTimeline(sessionId).view.trees.find(tree => tree.id === target.tree.id)?.tasks.find(item => item.id === taskId.current)
        if (task && (!current || current.updatedAt !== original.current)) throw new Error('任务已更新，请关闭编辑器并重新打开，避免覆盖新进展。')
        const units = Number(total), completed = status === 'done' ? units : Number(done), share = Number(weight)
        if (![units, completed, share].every(Number.isFinite) || units <= 0 || completed < 0 || completed > units || share <= 0) throw new Error('权重和总步数须大于零，完成步数须在 0 与总步数之间。')
        tree = applyTimelinePatch(sessionId, { tree: target.tree.id, tasks: [{ id: taskId.current, parent: parent ? parent as Task['id'] : null, title: title.trim(), description, status, done: [completed, units], timeShare: share, note, details, ...(status === 'retired' ? { subtree: true } : {}) }] })
      }
      saved(tree); close()
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) } finally { pending.current = false; setBusy(false) }
  }
  return <Modal open onClose={() => { if (!busy) close() }} title={titleText} closeLabel={t('cancel')}>
    <form className="timeline-editor" onSubmit={submit} aria-busy={busy}>
      <label>名称<input data-modal-autofocus aria-label="任务名称" value={title} onChange={event => setTitle(event.target.value)} required maxLength={120} /></label>
      <label>说明<textarea aria-label="任务说明" value={description} onChange={event => setDescription(event.target.value)} maxLength={320} rows={2} /></label>
      {target.kind === 'task' && <>
        <div className="timeline-editor-grid"><label>父任务<select aria-label="父任务" value={parent} onChange={event => setParent(event.target.value)}><option value="">根任务</option>{target.tree.tasks.filter(item => item.id !== taskId.current && item.status !== 'retired').map(item => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>
        <label>状态<select aria-label="任务状态" value={status} onChange={event => setStatus(event.target.value as Task['status'])}>{statuses.map(value => <option key={value} value={value}>{t(value)}</option>)}</select></label></div>
        <div className="timeline-editor-grid timeline-editor-numbers"><label>权重<input aria-label="任务权重" type="number" min="0.000001" step="any" value={weight} onChange={event => setWeight(event.target.value)} required /></label><label>完成步数<input aria-label="完成步数" type="number" min="0" step="any" value={done} disabled={status === 'done'} onChange={event => setDone(event.target.value)} required /></label><label>总步数<input aria-label="总步数" type="number" min="0.000001" step="any" value={total} onChange={event => setTotal(event.target.value)} required /></label></div>
        <label>进展备注<textarea aria-label="进展备注" value={note} onChange={event => setNote(event.target.value)} maxLength={400} rows={2} /></label>
        <label>任务详情<textarea aria-label="任务详情" value={details} onChange={event => setDetails(event.target.value)} maxLength={4000} rows={4} /></label>
      </>}
      {error && <p role="alert" className="timeline-error">{error}</p>}
      <footer><Button onClick={close} disabled={busy}>取消</Button><Button type="submit" variant="primary" disabled={busy || !title.trim()}>保存任务</Button></footer>
    </form>
  </Modal>
}
