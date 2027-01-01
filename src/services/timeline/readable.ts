// Adapted from @deepseek-ai/dsh-timeline, commit da0d9842537f4ce472691d53ad9467eaa5a0b0a8.
// Copyright (c) 2026 DeepSeek. MIT; see LICENSE and UPSTREAM.md.
import type { Tree } from './records'
import { measureAll, prioritiesOf } from './tasks'

/** Derived group metrics replace internal leaf placeholders in model-facing output. */
export function readableTree(tree: Tree) {
  const measures = measureAll(tree.tasks)
  const priorities = prioritiesOf(tree.tasks)
  const overall = measures.get(null)
  return {
    id: tree.id,
    title: tree.title,
    description: tree.description,
    progress: overall === undefined ? null : { progress: overall.progress, status: overall.status },
    tasks: tree.tasks.map((task) => {
      const group = tree.tasks.some(child => child.parent === task.id && child.status !== 'retired')
      const measure = measures.get(task.id)
      return {
        id: task.id,
        parent: task.parent,
        title: task.title,
        description: task.description,
        note: task.note,
        details: task.details,
        weight: task.timeShare,
        priority: task.priority,
        effectivePriority: priorities.get(task.id) ?? null,
        kind: group ? 'group' : 'leaf',
        status: measure?.status ?? task.status,
        progress: measure?.progress ?? (task.status === 'done' ? 1 : task.done[0] / task.done[1]),
        ...(group ? {} : { done: task.done }),
      }
    }),
  }
}
