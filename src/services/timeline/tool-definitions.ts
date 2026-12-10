// Copied DSH Timeline tool descriptions and schemas at da0d984; MIT, see LICENSE.
import { statuses } from './records'
const config = { maxTasks: 1000 }
export const upstreamTimelineTools = [
{name: 'timeline_tree',description:
            'Create a task tree with {"action":"start","title":"Goal"}; OMIT id when creating. The host returns activeTree. To select an existing tree, pass {"action":"select","id":"<returned activeTree>"} without title or description. Add or edit tasks with timeline_tasks.',parameters: {
            action: { type: 'string', required: true, enum: ['start', 'select'] },
            id: {
              type: 'string',
              description: 'For select ONLY: copy an existing tree ID returned by timeline_tree or timeline_read. For start OMIT this field entirely; never invent an ID or use an empty placeholder.',
            },
            title: {
              type: 'string',
              description:
                'For start only. Required short goal label, usually 2–5 words, at most 120 characters.',
            },
            description: {
              type: 'string',
              description: 'For start only. Optional purpose, at most 320 characters.',
            },
          }},
{name: 'timeline_tasks',description:
        'Patch tasks in one tree. Send parents and children in the same batch when adding a branch. Groups derive status and progress from their leaves. The batch is atomic and omitted tasks and fields stay unchanged.',parameters: {
        tree: {
          type: 'string',
          description: 'Existing tree ID. Defaults to the selected tree. The write selects this tree.',
        },
        tasks: {
          type: 'array',
          required: true,
          description: 'Nonempty batch. New tasks need id and title; updates need id and changed fields.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: {
                type: 'string',
                required: true,
                description:
                  'Stable task ID within this tree, 1–80 characters. Example: check-save. Reuse it for updates.',
              },
              parent: {
                oneOf: [{ type: 'string' }, { type: 'null' }],
                description:
                  'Parent task ID in this tree. Omit for a new root or to keep the parent on update. Use null to move to the root.',
              },
              title: {
                type: 'string',
                description: 'Required for new tasks: 1–120 characters. Optional for updates.',
              },
              description: { type: 'string', description: 'Task scope, at most 320 characters.' },
              status: {
                type: 'string',
                enum: [...statuses],
                description:
                  'Leaf state. pending means not started, paused means deferred, blocked means waiting for a dependency, and retired means removed from the plan. For groups, omit status unless retiring with subtree: true.',
              },
              done: {
                type: 'array',
                items: { type: 'number' },
                description:
                  'Leaf only. [completed, total], with 0 ≤ completed ≤ total and total > 0. If status is omitted, this sets pending, active, or done. Status done completes all units.',
              },
              weight: {
                type: 'number',
                description:
                  'Relative effort among siblings, including top-level tasks. A group’s weight covers all its work. Children divide that share. A group with weight 3 beside a task with weight 1 keeps its 75% share when you split its existing work into children. Use positive numbers, including fractions. New tasks default to 1.',
              },
              note: {
                type: 'string',
                description:
                  'Brief result or reason, at most 400 characters. Name what changed. Required when updating status, done, parent, or weight on an existing task, or entering paused, blocked, or retired.',
              },
              details: {
                type: 'string',
                description:
                  'Explain the result, evidence, limits, and impact on the goal in 2–4 self-contained sentences, at most 4000 characters.',
              },
              subtree: {
                type: 'boolean',
                description: 'With status retired, retire all descendants too. Omit for other updates.',
              },
            },
          },
        },
      }},
{name: 'timeline_pull',description:
            'Check what remains before closing the current goal. Returns active or pending leaves in priority order, or blocked leaves if none are runnable. Paused leaves are counted but never suggested.',parameters: {
            tree: {
              type: 'string',
              description:
                'Existing tree for the current goal; defaults to the selected tree. Does not select it.',
            },
            limit: {
              type: 'integer',
              description: `Maximum suggestions, 1–${config.maxTasks}. Default ${Math.min(12, config.maxTasks)}. hasMore indicates more candidates in the same category.`,
            },
          }},
{name: 'timeline_read',description:
            'Read the selected plan, its discussions, and up to three recent reports. Filter by task for details or status for a short leaf list. Read a report or discussion by ID with report or annotation alone.',parameters: {
            tree: {
              type: 'string',
              description: 'Optional existing tree ID to inspect without selecting it.',
            },
            task: {
              type: 'string',
              description:
                'Task ID in that tree. Returns its details, metrics, and discussions alongside the plan and report overview.',
            },
            report: { type: 'string', description: 'Inspect one saved report and its discussion.' },
            annotation: {
              type: 'string',
              description: 'Saved discussion or pause/continue request ID; use alone.',
            },
            status: {
              type: 'string',
              enum: ['unfinished', ...statuses],
              description:
                'Leaf filter; unfinished includes pending, active, paused and blocked. Cannot combine with task.',
            },
            limit: {
              type: 'integer',
              description:
                'Maximum leaves in a status query, 1–50. Default 12. Used alone, filters to unfinished leaves.',
            },
          }},
{name: 'timeline_reply',description:
            'Save one reply after addressing a discussion. For pause or continue, record the requested state on affected leaves before confirming it, or reply with the blocker. A reply alone leaves task state unchanged.',parameters: {
            id: {
              type: 'string',
              required: true,
              description: 'Discussion ID from the reply reference or timeline_read.',
            },
            text: {
              type: 'string',
              required: true,
              description:
                'Brief, self-contained result or blocker, usually 1–3 sentences, at most 4000 characters. Saved replies cannot be replaced.',
            },
          }}
]
