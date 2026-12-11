/* Adapted from DeepSeek Harness da0d984, experimental/timeline (MIT © 2026 DeepSeek). See UPSTREAM.md. */
import type { AnnotationTarget, Priority, Task, Tree } from '@/services/timeline/records'
export interface TaskRequest { action: 'pause' | 'resume'; tree: Pick<Tree, 'id' | 'title'>; task?: Pick<Task, 'id' | 'title'>; controlId?: string }
export interface AnnotationRequest { id: string; target: AnnotationTarget; text: string }
export interface PriorityRequest { tree: Tree['id']; task: Task['id']; priority: Priority }
export interface ImportRequest { id: string; content: string; copy: boolean; continue: boolean }
