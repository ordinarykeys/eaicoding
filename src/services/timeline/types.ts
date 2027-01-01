import type { Activity, TimelineView } from './records'
export type * from './records'

export interface TimelineReportSettings {
  reportsEnabled: boolean
  intervalMs: number
  rollupFactors: number[]
}

/** Persisted inside its owning ChatSession; no cross-session global plan. */
export interface TimelineState {
  version: 1
  revision: number
  view: TimelineView
  settings: TimelineReportSettings
  activity: Activity
  toolCount: number
  covered: number
  lastReportEnd: number
  calls: { id: string; kind: 'tree' | 'tasks'; tree: string; fingerprint: string }[]
  imports: { id: string; fingerprint: string; tree: string; resume: string[] }[]
}
