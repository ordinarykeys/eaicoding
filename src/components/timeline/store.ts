/* Adapted from DeepSeek Harness da0d984, experimental/timeline (MIT © 2026 DeepSeek). See UPSTREAM.md. */
import type { IntervalReport, Task, Tree } from '@/services/timeline/records'
import type { DetailTarget } from './navigation'
export interface AnnotationDraft { open: boolean; text: string; id: string | null; busy: boolean; messageKey: 'annotationSaved' | 'annotationNotifyFailed' | 'annotationSaveFailed' | null }
export const emptyDraft: AnnotationDraft = { open: false, text: '', id: null, busy: false, messageKey: null }
export interface AnnotationDraftControl { draft: AnnotationDraft; update: (patch: Partial<AnnotationDraft>) => void }
export interface ViewState {
  tree: Tree['id'] | null; collapsed: Record<string, Task['id'][]>; zoom: number | null; level: number | 'all' | null; scrollMs: number; scrollLeft: number; anchor: number | null; historyReport: IntervalReport['id'] | null | undefined; tab: 'tasks' | 'timeline'; historyOpen: boolean; details: Record<'tasks' | 'timeline', { target: DetailTarget; scrollTop: number }[]>; drafts: Record<string, AnnotationDraft>
}
export function createViewState(): ViewState { return { tree: null, collapsed: {}, zoom: null, level: null, scrollMs: 0, scrollLeft: 0, anchor: null, historyReport: undefined, tab: 'tasks', historyOpen: false, details: { tasks: [], timeline: [] }, drafts: {} } }
