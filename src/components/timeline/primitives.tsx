/* Adapted from DeepSeek Harness da0d984, experimental/timeline (MIT © 2026 DeepSeek). See UPSTREAM.md. */
import { cloneElement, forwardRef, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, CSSProperties, ReactElement, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import * as Dialog from '@radix-ui/react-dialog'
export { Check as IconCheckOutlineRegular, CaretDown as IconChevronDownOutlineRegular, CaretRight as IconChevronRightOutlineRegular, CaretLeft as IconChevronLeftOutlineRegular, DotsThree as IconEllipsisOutlineRegular, DownloadSimple as IconDownloadOutlineRegular, Plus as IconPlusOutlineRegular, Trash as IconTrashOutlineRegular, Question as IconQuestionOutlineRegular, CaretUpDown as IconChevronsUpDownOutlineRegular, NotePencil as IconListPenOutlineRegular, Pause as IconPauseOutlineRegular, Play as IconPlayOutlineRegular, Queue as IconQueueOutlineRegular } from '@phosphor-icons/react'

export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }>(function TimelineButton({ variant, size, className = '', title: _title, type = 'button', ...props }, ref) {
  return <button ref={ref} type={type} className={'timeline-button ' + className} data-variant={variant} data-size={size} {...props} />
})
export function Tag({ tone, children }: { tone: string; children: ReactNode }) { return <span className="timeline-tag" data-tone={tone}>{children}</span> }

// Portal surfaces use opaque host theme colors, independent of DSH's translucent menu token.
export function Tooltip({ label, children, disabled = false, maxWidth = 360, delayMs = 200, openOnClick = false }: { label: string; children: ReactElement<any>; disabled?: boolean; maxWidth?: number; delayMs?: number; openOnClick?: boolean; side?: string; portal?: boolean }) {
  const id = useId()
  const host = useRef<HTMLSpanElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<CSSProperties>({})
  const clear = () => { clearTimeout(timer.current); timer.current = undefined; setOpen(false) }
  const show = (immediate = false) => { clearTimeout(timer.current); if (!disabled) timer.current = setTimeout(() => setOpen(true), immediate ? 0 : delayMs) }
  useEffect(() => { if (disabled) clear(); return () => clearTimeout(timer.current) }, [disabled])
  useLayoutEffect(() => {
    if (!open || disabled) return
    const place = () => { const rect = host.current?.firstElementChild?.getBoundingClientRect(); if (rect) setPosition({ position: 'fixed', left: Math.min(window.innerWidth - Math.min(maxWidth, window.innerWidth - 24) - 12, Math.max(12, rect.left)), bottom: Math.max(12, window.innerHeight - rect.top + 8), maxWidth: Math.min(maxWidth, window.innerWidth - 24) }) }
    place(); window.addEventListener('resize', clear); window.addEventListener('scroll', clear, true)
    return () => { window.removeEventListener('resize', clear); window.removeEventListener('scroll', clear, true) }
  }, [open, disabled, maxWidth])
  const props = children.props
  return <span className="timeline-tooltip-anchor" ref={host}>
    {cloneElement(children, { 'aria-describedby': open && !disabled ? id : props['aria-describedby'], onMouseEnter: (event: any) => { props.onMouseEnter?.(event); show() }, onMouseLeave: (event: any) => { props.onMouseLeave?.(event); clear() }, onFocus: (event: any) => { props.onFocus?.(event); show(true) }, onBlur: (event: any) => { props.onBlur?.(event); clear() }, onClick: (event: any) => { props.onClick?.(event); if (openOnClick) open ? clear() : show(true) }, onKeyDown: (event: any) => { props.onKeyDown?.(event); if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); clear() } } })}
    {open && !disabled && createPortal(<div id={id} role="tooltip" className="timeline-tooltip" data-timeline-tooltip style={position}>{label}</div>, document.body)}
  </span>
}

interface MenuItem { id: string; label: ReactNode; icon?: ReactNode; disabled?: boolean; danger?: boolean }
export function Menu({ open, onClose, anchor, items, onSelect, className = '', side, selectedId }: { open: boolean; onClose: () => void; anchor: ReactNode; items: MenuItem[]; onSelect: (id: string) => void; className?: string; side?: string; align?: string; selectedId?: string; portal?: boolean; compact?: boolean; autoFocus?: boolean }) {
  const host = useRef<HTMLSpanElement>(null), menu = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<CSSProperties>({})
  useLayoutEffect(() => {
    if (!open) return
    const trigger = host.current?.querySelector('button')
    const rect = trigger?.getBoundingClientRect()
    if (rect) setPosition({ position: 'fixed', right: Math.max(12, window.innerWidth - rect.right), ...(side === 'top' ? { bottom: Math.max(12, window.innerHeight - rect.top + 6) } : { top: Math.max(12, Math.min(rect.bottom + 6, window.innerHeight - 240)) }) })
    menu.current?.querySelector<HTMLButtonElement>('[role=menuitem]:not(:disabled)')?.focus()
    const outside = (event: PointerEvent) => { if (!host.current?.contains(event.target as Node) && !menu.current?.contains(event.target as Node)) onClose() }
    const reposition = () => onClose()
    document.addEventListener('pointerdown', outside); window.addEventListener('resize', reposition)
    return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('resize', reposition); if (trigger?.isConnected) trigger.focus({ preventScroll: true }) }
  }, [open, onClose, side])
  return <span className={'timeline-menu-anchor ' + className} ref={host}>{anchor}{open && createPortal(<div ref={menu} role="menu" className="timeline-menu" style={position} onKeyDown={event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return }
    const controls = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role=menuitem]:not(:disabled)') ?? [])
    const current = controls.indexOf(document.activeElement as HTMLButtonElement)
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? controls.length - 1 : event.key === 'ArrowDown' ? (current + 1) % controls.length : event.key === 'ArrowUp' ? (current - 1 + controls.length) % controls.length : -1
    if (index >= 0) { event.preventDefault(); controls[index]?.focus() }
    if (event.key === 'Tab') onClose()
  }}>{items.map(item => <button key={item.id} type="button" role="menuitem" disabled={item.disabled} data-danger={item.danger || undefined} aria-current={item.id === selectedId ? 'true' : undefined} onClick={() => onSelect(item.id)}>{item.icon}{item.label}</button>)}</div>, document.body)}</span>
}

export function Modal({ open, onClose, title, closeLabel, description, footer, children, className = '' }: { open: boolean; onClose: () => void; title: string; closeLabel: string; description?: string; footer?: ReactNode; children: ReactNode; className?: string }) {
  const descriptionId = useId(), previous = useRef<HTMLElement | null>(null)
  return <Dialog.Root open={open} onOpenChange={value => { if (!value) onClose() }}><Dialog.Portal><Dialog.Overlay className="timeline-modal-overlay" /><Dialog.Content className={'timeline-modal ' + className} aria-describedby={description ? descriptionId : undefined} onOpenAutoFocus={event => { previous.current = document.activeElement as HTMLElement | null; const target = (event.currentTarget as HTMLElement).querySelector<HTMLElement>('[data-modal-autofocus]'); if (target) { event.preventDefault(); target.focus() } }} onCloseAutoFocus={event => { event.preventDefault(); if (previous.current?.isConnected) previous.current.focus({ preventScroll: true }) }}><header><Dialog.Title>{title}</Dialog.Title><Dialog.Close asChild><Button aria-label={closeLabel}>×</Button></Dialog.Close></header>{description && <Dialog.Description id={descriptionId}>{description}</Dialog.Description>}<div className="timeline-modal-body">{children}</div>{footer && <footer>{footer}</footer>}</Dialog.Content></Dialog.Portal></Dialog.Root>
}
