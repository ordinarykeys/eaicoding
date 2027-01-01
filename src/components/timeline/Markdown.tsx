/* Adapted from DeepSeek Harness da0d984, experimental/timeline (MIT © 2026 DeepSeek). See UPSTREAM.md. */
import type { ReactNode } from 'react'
import { MarkdownView } from '@/components/markdown-view'
import type { PropsLocale } from './locales'
export function Markdown({ text }: { text: string } & PropsLocale<'timeline'>): ReactNode {
  return <div className="timeline-markdown"><MarkdownView content={text} /></div>
}
