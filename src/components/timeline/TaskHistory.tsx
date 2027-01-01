/* Adapted from DeepSeek Harness da0d984, experimental/timeline (MIT © 2026 DeepSeek). See UPSTREAM.md. */
import { useState } from 'react'
import type { ReactNode } from 'react'
import { Tag } from './primitives'
import type { PropsLocale } from './locales'
import type { ProgressPrecision } from '@/services/timeline/policy'
import type { Task } from '@/services/timeline/records'
import { formatProgress, formatWeight } from './Progress'
import { statusTones } from './status'
import { Markdown } from './Markdown'

/** Read-only revisions stay folded and unmounted until the user opens them. */
export function TaskHistory({
  task,
  decimals,
  locale = 'en',
  t,
}: { task: Task; locale?: string; decimals: ProgressPrecision } & PropsLocale<'timeline'>): ReactNode {
  const [open, setOpen] = useState(false)
  return (
    <details
      className="timeline-task-history"
      open={open}
      onToggle={(event) => { setOpen(event.currentTarget.open) }}
    >
      <summary>
        {t('taskHistory')} <span className="timeline-tab-count">{task.history.length}</span>
      </summary>
      {!open ? null : task.history.length === 0 ? (
        <p className="timeline-muted">{t('emptyTaskHistory')}</p>
      ) : (
        <ol className="timeline-annotation-list">
          {task.history.slice().reverse().map((revision, index) => (
            <li key={task.history.length - index} className="timeline-annotation">
              <div className="timeline-annotation-heading">
                <time dateTime={new Date(revision.at).toISOString()}>
                  {new Date(revision.at).toLocaleString(locale)}
                </time>
                <Tag tone={statusTones[revision.status]}>{t(revision.status)}</Tag>
              </div>
              {revision.title === task.title ? null : <p>{revision.title}</p>}
              <dl className="timeline-task-metrics">
                <div>
                  <dt>{t('progress')}</dt>
                  <dd>
                    {revision.previousProgress === null ||
                    formatProgress(revision.previousProgress, decimals) === formatProgress(revision.progress, decimals)
                      ? ''
                      : `${formatProgress(revision.previousProgress, decimals)}% → `}
                    {formatProgress(revision.progress, decimals)}%
                  </dd>
                </div>
                <div>
                  <dt>{t('durationWeight')}</dt>
                  <dd>{formatWeight(revision.weight)}</dd>
                </div>
              </dl>
              {revision.description ? <Markdown text={revision.description} t={t} /> : null}
              {revision.note ? <Markdown text={revision.note} t={t} /> : null}
              {revision.details ? <Markdown text={revision.details} t={t} /> : null}
            </li>
          ))}
        </ol>
      )}
    </details>
  )
}
