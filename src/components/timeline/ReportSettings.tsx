/* Report cadence controls adapted from DSH experimental/timeline Settings.tsx (MIT © 2026 DeepSeek). */
import { useEffect, useRef, useState } from 'react'
import { requestTimelineReport, setTimelineReportSettings } from '@/services/timeline/api'
import type { TimelineState } from '@/services/timeline/types'
import { formatPeriod, reportPeriods } from '@/services/timeline/periods'
import { Button } from './primitives'

export function ReportSettings({ sessionId, settings }: { sessionId: string; settings: TimelineState['settings'] }) {
  const [enabled, setEnabled] = useState(settings.reportsEnabled)
  const [interval, setInterval] = useState(String(settings.intervalMs / 60000))
  const [factors, setFactors] = useState(settings.rollupFactors.map(String))
  const [error, setError] = useState(''), [message, setMessage] = useState(''), [busy, setBusy] = useState(false)
  const pending = useRef(false)
  useEffect(() => { setEnabled(settings.reportsEnabled); setInterval(String(settings.intervalMs / 60000)); setFactors(settings.rollupFactors.map(String)) }, [settings])
  const run = async (operation: () => unknown | Promise<unknown>) => { if (pending.current) return; pending.current = true; setBusy(true); setError(''); setMessage(''); try { await operation(); setMessage('已保存') } catch (error) { setError(error instanceof Error ? error.message : String(error)) } finally { pending.current = false; setBusy(false) } }
  return <details className="timeline-report-settings"><summary>报告设置</summary><form onSubmit={event => { event.preventDefault(); void run(() => { const minutes = Number(interval); if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) throw new Error('报告间隔须为 1–1,440 分钟。'); setTimelineReportSettings(sessionId, { reportsEnabled: enabled, intervalMs: minutes * 60000, rollupFactors: factors.map(Number) }) }) }}>
    <label className="timeline-checkbox"><input type="checkbox" aria-label="启用自动报告" checked={enabled} onChange={event => setEnabled(event.target.checked)} />启用自动报告</label>
    <p className="timeline-muted">开启后使用当前会话的模型生成报告，会消耗额度。关闭后仍可查看已有报告。</p>
    <label>报告间隔（分钟）<input type="number" aria-label="报告间隔（分钟）" min="1" max="1440" step="1" value={interval} required onChange={event => setInterval(event.target.value)} /></label>
    <fieldset><legend>报告层级</legend><p className="timeline-muted">更高层级会汇总前一层报告，最多五层。</p>{factors.map((factor, index) => <div className="timeline-report-level" key={index}><label>第 {index + 2} 层倍数<input type="number" aria-label={'第 ' + (index + 2) + ' 层倍数'} min="2" max="10080" step="1" value={factor} required onChange={event => setFactors(current => current.map((value, position) => position === index ? event.target.value : value))} /></label><Button aria-label={'删除第 ' + (index + 2) + ' 层'} onClick={() => setFactors(current => current.filter((_, position) => position !== index))}>移除</Button></div>)}<Button disabled={factors.length >= 4} onClick={() => setFactors(current => [...current, '4'])}>添加层级</Button></fieldset>
    <p className="timeline-muted">当前间隔：{reportPeriods(settings).map(formatPeriod).join(' / ')}</p>
    <div className="timeline-settings-actions"><Button type="submit" variant="primary" disabled={busy}>保存报告设置</Button><Button disabled={busy} onClick={() => void run(() => requestTimelineReport(sessionId))}>生成报告</Button></div>
    {error && <p className="timeline-error" role="alert">{error}</p>}{message && <p className="timeline-muted" role="status">{message}</p>}
  </form></details>
}
