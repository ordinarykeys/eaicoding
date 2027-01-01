// Adapted DSH Timeline tool descriptions at da0d984; MIT, see LICENSE.
// Validation comes from the execution schemas in tools.ts.
export interface ParameterDocumentation {
  description?: string
  properties?: Record<string, ParameterDocumentation>
  items?: ParameterDocumentation
}

export const timelineToolDescriptions = [
  {
    name: 'timeline_tree',
    description: 'Create a task tree with {"action":"start","title":"Goal"}; OMIT id when creating. The host returns activeTree. To select an existing tree, pass {"action":"select","id":"<returned activeTree>"} without title or description. Add or edit tasks with timeline_tasks.',
    parameters: { properties: {
      action: {},
      id: { description: 'For select ONLY: copy an existing tree ID returned by timeline_tree or timeline_read. For start OMIT this field entirely; never invent an ID or use an empty placeholder.' },
      title: { description: 'For start only. Required short goal label, usually 2–5 words, at most 120 characters.' },
      description: { description: 'For start only. Optional purpose, at most 320 characters.' },
    } },
  },
  {
    name: 'timeline_tasks',
    description: 'Patch tasks in one tree. Send parents and children in the same batch when adding a branch. Groups derive status and progress from their leaves. The batch is atomic and omitted tasks and fields stay unchanged.',
    parameters: { properties: {
      tree: { description: 'Optional existing tree ID. Omit to use the selected tree. The write selects this tree.' },
      tasks: {
        description: 'Nonempty batch. New tasks need id and title; updates need id and changed fields.',
        items: { properties: {
          id: { description: 'Stable task ID within this tree, 1–80 characters. Example: check-save. Reuse it for updates.' },
          parent: { description: 'Parent task ID in this tree; cannot be the task itself or its descendant. Omit for a new root or to keep the parent on update. Use null to move to the root. Empty strings are invalid; / is an ordinary task ID, not a root marker. Read timeline_read first if the parent is unclear.' },
          title: { description: 'Required for new tasks: 1–120 characters. Optional for updates.' },
          description: { description: 'Task scope, at most 320 characters.' },
          status: { description: 'Leaf state. pending means not started, paused means deferred, blocked means waiting for a dependency, and retired means removed from the plan. For groups, omit status unless retiring with subtree: true.' },
          done: { description: 'Leaf only. [completed, total], with 0 ≤ completed ≤ total and total > 0. If status is omitted, this sets pending, active, or done. Status done completes all units.' },
          weight: { description: 'Relative effort among siblings, including top-level tasks. A group’s weight covers all its work. Children divide that share. A group with weight 3 beside a task with weight 1 keeps its 75% share when you split its existing work into children. Use positive numbers, including fractions. New tasks default to 1.' },
          note: { description: 'Brief result or reason, at most 400 characters. Name what changed. Required when updating status, done, parent, or weight on an existing task, or entering paused, blocked, or retired.' },
          details: { description: 'Explain the result, evidence, limits, and impact on the goal in 2–4 self-contained sentences, at most 4000 characters.' },
          subtree: { description: 'With status retired, retire all descendants too. Omit for other updates.' },
        } },
      },
    } },
  },
  {
    name: 'timeline_pull',
    description: 'Read a saved-state snapshot of what remains before closing the current goal; this does not wait or start work. Returns active or pending leaves in priority order, or blocked leaves if none are runnable. Recheck blockers once and record the result. Paused leaves are counted but never suggested.',
    parameters: { properties: {
      tree: { description: 'Optional existing tree for the current goal. Omit to use the selected tree. Does not select it.' },
      limit: { description: 'Maximum suggestions. Omit to use the default 12. hasMore indicates more candidates in the same category.' },
    } },
  },
  {
    name: 'timeline_read',
    description: 'Read saved Timeline state without waiting for changes. Use exactly one query mode: omit filters for an overview; use task with optional tree for task details; use status with optional tree and limit, or limit with optional tree, for a leaf list; use only annotation for one discussion; or use only report for one report. Never combine annotation or report with any other argument. Never combine task with status or limit. Repeat only after a relevant change.',
    parameters: { properties: {
      tree: { description: 'Optional tree ID for an overview, task query, or status/limit leaf query. Omit with report or annotation.' },
      task: { description: 'Task details mode. May be combined with tree only. Do not include status, limit, report, or annotation.' },
      report: { description: 'Report lookup mode. Provide this field alone with the full report ID copied from Timeline.' },
      annotation: { description: 'Discussion lookup mode. Provide this field alone with the full ID returned by Timeline.' },
      status: { description: 'Status leaf-list mode. May be combined with tree and limit. Do not include task, report, or annotation.' },
      limit: { description: 'Maximum leaves in a status query. May be combined with tree and optional status. By itself, selects unfinished leaves. Do not include task, report, or annotation.' },
    } },
  },
  {
    name: 'timeline_reply',
    description: 'Save one reply after addressing a discussion. For pause or continue, record the requested state on affected leaves before confirming it, or reply with the blocker. A reply alone leaves task state unchanged.',
    parameters: { properties: {
      id: { description: 'Discussion ID from the reply reference or timeline_read. Copy the full ID.' },
      text: { description: 'Brief, self-contained result or blocker, usually 1–3 sentences, at most 4000 characters. Saved replies cannot be replaced.' },
    } },
  },
] as const satisfies ReadonlyArray<{ name: string; description: string; parameters: ParameterDocumentation }>
