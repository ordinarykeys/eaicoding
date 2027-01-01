/** Adapted from DSH ui-permission-presets PermissionSelect/PermissionRow (da0d984), MIT © 2026 DeepSeek. */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import * as Dialog from '@radix-ui/react-dialog';
import { CaretDown, Check, Eye, FolderLock, ShieldWarning } from '@phosphor-icons/react';
import { useChatStore } from '@/stores/chat';
import { useSettingsStore } from '@/stores/settings';
import { PERMISSION_OPTIONS, setDefaultPermissionMode, setSessionPermissionMode, type PermissionMode } from '@/services/permissions';
import '@/styles/permissions.css';

const glyph = { 'read-only': Eye, 'workspace-write': FolderLock, 'danger-full-access': ShieldWarning };
function PermissionChoice({ value, disabled, onChange, label, preference = false }: {
  value: PermissionMode; disabled?: boolean; onChange: (mode: PermissionMode) => Promise<void>; label: string; preference?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [position, setPosition] = useState<CSSProperties>({ visibility: 'hidden' });
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => { setPortalTarget(trigger.current?.closest<HTMLElement>('[role=dialog]') ?? document.body); }, []);
  const selected = PERMISSION_OPTIONS.find(option => option.value === value)!;
  const Icon = glyph[value];
  useEffect(() => { if (disabled) { setOpen(false); setConfirming(false); setAcknowledged(false); } }, [disabled]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (event.target instanceof Node && !menu.current?.contains(event.target) && !trigger.current?.contains(event.target)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus(); } };
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', escape, true);
    return () => { document.removeEventListener('pointerdown', outside, true); window.removeEventListener('keydown', escape, true); };
  }, [open]);
  useLayoutEffect(() => {
    if (!open || !menu.current || !trigger.current || !portalTarget) return;
    const place = () => {
      const bounds = trigger.current!.getBoundingClientRect(), popup = menu.current!;
      const local = portalTarget !== document.body;
      const host = local ? portalTarget.getBoundingClientRect() : null;
      const scaleX = host ? host.width / portalTarget.offsetWidth || 1 : 1;
      const scaleY = host ? host.height / portalTarget.offsetHeight || 1 : 1;
      const minX = Math.max(12, (host?.left ?? 0) + 12), maxX = Math.min(innerWidth - 12, (host?.right ?? innerWidth) - 12);
      const minY = Math.max(44, (host?.top ?? 0) + 12), maxY = Math.min(innerHeight - 12, (host?.bottom ?? innerHeight) - 12);
      const width = Math.min(popup.offsetWidth * scaleX, maxX - minX), height = Math.min(popup.offsetHeight * scaleY, maxY - minY);
      const left = Math.max(minX, Math.min(bounds.left, maxX - width));
      const above = bounds.top - height - 8;
      const top = above >= minY ? above : Math.max(minY, Math.min(bounds.bottom + 8, maxY - height));
      // A transformed modal is the containing block; keep its menu inside the focus and pointer boundary.
      setPosition({ position: local ? 'absolute' : 'fixed', left: host ? (left - host.left) / scaleX + portalTarget.scrollLeft - portalTarget.clientLeft : left, top: host ? (top - host.top) / scaleY + portalTarget.scrollTop - portalTarget.clientTop : top, maxWidth: (maxX - minX) / scaleX, maxHeight: (maxY - minY) / scaleY, visibility: 'visible' });
    };
    place();
    const observer = new ResizeObserver(place); observer.observe(menu.current); observer.observe(trigger.current); observer.observe(portalTarget);
    window.addEventListener('resize', place); window.addEventListener('scroll', place, true);
    portalTarget.addEventListener('animationend', place);
    return () => { observer.disconnect(); window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); portalTarget.removeEventListener('animationend', place); };
  }, [open, portalTarget]);
  useLayoutEffect(() => {
    if (open && position.visibility === 'visible') menu.current?.querySelector<HTMLButtonElement>('[aria-checked=true]')?.focus({ preventScroll: true });
  }, [open, portalTarget, position.visibility]);
  const submit = async (mode: PermissionMode) => {
    setError(''); setBusy(true);
    try { await onChange(mode); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); trigger.current?.focus(); }
  };
  const choose = (mode: PermissionMode) => {
    setOpen(false);
    if (mode === value) { trigger.current?.focus(); return; }
    if (mode === 'danger-full-access') { setAcknowledged(false); setConfirming(true); return; }
    void submit(mode);
  };
  return <>
    <button ref={trigger} type='button' className={preference ? 'permission-selector' : 'permission-trigger'} aria-label={label} aria-haspopup='menu' aria-expanded={open} disabled={disabled || busy}
      onClick={() => setOpen(previous => !previous)} onKeyDown={event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setOpen(true); } }}>
      {!preference && <Icon size={16} aria-hidden='true' />}<span className='permission-trigger-label'>{selected.label}</span><CaretDown size={12} aria-hidden='true' className={open ? 'permission-chevron-open' : undefined} />
    </button>
    {error && <span className='permission-error' role='alert'>{error}</span>}
    {open && portalTarget && createPortal(<div ref={menu} role='menu' aria-label={label} className='permission-menu' style={position} onKeyDown={event => {
      const items = [...menu.current!.querySelectorAll<HTMLButtonElement>('[role=menuitemradio]')];
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === 'Escape' || event.key === 'Tab') { setOpen(false); if (event.key === 'Escape') { event.preventDefault(); trigger.current?.focus(); } }
      else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) { event.preventDefault(); const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; items[next]?.focus(); }
    }}>{PERMISSION_OPTIONS.map(option => { const OptionIcon = glyph[option.value]; return <button key={option.value} type='button' role='menuitemradio' aria-checked={option.value === value} className='permission-option' onClick={() => choose(option.value)}>
      <OptionIcon size={18} aria-hidden='true' /><span><span className='permission-option-label'>{option.label}</span><span className='permission-option-description'>{option.description}</span></span>{option.value === value && <Check size={16} aria-hidden='true' />}
    </button>; })}</div>, portalTarget)}
    <Dialog.Root open={confirming} onOpenChange={next => { setConfirming(next); if (!next) { setAcknowledged(false); trigger.current?.focus(); } }}>
      <Dialog.Portal><Dialog.Overlay className='permission-risk-overlay' /><Dialog.Content className='permission-risk-dialog' onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus(); }}>
        <Dialog.Title>确认启用完全权限？</Dialog.Title>
        <Dialog.Description>启用完全权限后，{preference ? '新会话' : '智能体'}将减少确认步骤，并且可以直接执行更多操作，包括敏感操作、文件修改或外部命令。仅建议在你信任{preference ? '后续任务' : '当前任务'}时使用。</Dialog.Description>
        <label className='permission-risk-ack'><input type='checkbox' checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} />我已了解风险并同意启用完全权限</label>
        <div className='permission-risk-actions'><Dialog.Close asChild><button type='button'>取消</button></Dialog.Close><button type='button' className='permission-enable' disabled={!acknowledged || busy || disabled} onClick={() => { setConfirming(false); setAcknowledged(false); void submit('danger-full-access'); }}>启用完全权限</button></div>
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>
  </>;
}
export function PermissionSelect({ sessionId, disabled }: { sessionId: string | null; disabled?: boolean }) {
  const session = useChatStore(state => state.sessions.find(item => item.id === sessionId));
  return <PermissionChoice key={sessionId ?? 'empty'} value={session?.permissionMode ?? 'danger-full-access'} disabled={disabled || !sessionId || !session} label='会话权限'
    onChange={mode => sessionId ? setSessionPermissionMode(sessionId, mode) : Promise.resolve()} />;
}
export function DefaultPermissionRow() {
  const value = useSettingsStore(state => state.defaultPermissionMode);
  return <div className='permission-default-row'><div className='permission-row-text'><div className='permission-row-title'>默认权限</div><div className='permission-row-description'>应用于新建会话；已有会话可在输入框旁单独切换。</div></div>
    <PermissionChoice value={value} label='默认权限' preference onChange={async mode => { setDefaultPermissionMode(mode); }} /></div>;
}
