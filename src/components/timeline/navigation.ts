/* Adapted from DeepSeek Harness da0d984, experimental/timeline (MIT © 2026 DeepSeek). See UPSTREAM.md. */
import type { IntervalReport, Task, Tree } from '@/services/timeline/records'

/** Details stay inside the selected Timeline tab and retain their original identity. */
export type DetailTarget =
  | { kind: 'task'; tree: Tree['id']; task: Task['id'] }
  | { kind: 'report'; report: IntervalReport['id'] }
