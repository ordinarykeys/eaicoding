import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { invoke } from '@tauri-apps/api/core';
import { CaretDown, Check, Eye, EyeSlash, MagnifyingGlass, Plus, X } from '@phosphor-icons/react';
import type { ProviderModel } from '@/stores/settings';
import { REASONING_LEVELS, reasoningLevelLabel, supportedReasoningLevels, withReasoningLevels } from '@/lib/model-reasoning';
import { parseRequestHeaders, type RequestHeaderDraft } from '@/lib/model-headers';
import css from './ModelsSection.module.css';
import { resolveModelLimits } from '@/lib/model-limits';

export type ModelDraft = ProviderModel & { draftKey: string; headerRows?: RequestHeaderDraft[]; contextWindowInput: string; maxTokensInput: string };
export const modelDrafts = (models: ProviderModel[], fallbackMaxTokens?: number): ModelDraft[] => models.map(model => {
  const limits = resolveModelLimits(model, fallbackMaxTokens);
  return { ...model, draftKey: crypto.randomUUID(), contextWindowInput: String(limits.contextWindow), maxTokensInput: String(limits.maxTokens) };
});

export function ModelTokenLimits({ model, index, disabled, onChange }: {
  model: ModelDraft; index: number; disabled: boolean; onChange: (patch: Partial<ModelDraft>) => void;
}) {
  return <>
    <label className={css.modelField}>
      <span className={css.modelFieldLabel}>上下文窗口（Token）</span>
      <input className={css.input} type='number' inputMode='numeric' min={1} step={1}
        aria-label={`上下文窗口 ${index + 1}`} value={model.contextWindowInput} disabled={disabled}
        onChange={event => onChange({ contextWindowInput: event.target.value })} />
    </label>
    <label className={css.modelField}>
      <span className={css.modelFieldLabel}>最大输出 Token</span>
      <input className={css.input} type='number' inputMode='numeric' min={1} step={1}
        aria-label={`最大输出 Token ${index + 1}`} value={model.maxTokensInput} disabled={disabled}
        onChange={event => onChange({ maxTokensInput: event.target.value })} />
    </label>
    <label className={css.turnFoldingToggle}>
      <input type="checkbox" aria-label={`图片输入 ${index + 1}`} checked={(model.inputModalities ?? model.input)?.includes('image') === true}
        disabled={disabled} onChange={event => onChange({ inputModalities: event.target.checked ? ['text', 'image'] : ['text'], input: event.target.checked ? ['text', 'image'] : ['text'] })} />
      <span>支持图片输入（按模型实际能力设置）</span>
    </label>
    <label className={css.turnFoldingToggle}>
      <input type="checkbox" aria-label={`折叠历史轮次 ${index + 1}`} checked={model.foldHistoryForTurnLimit === true}
        disabled={disabled} onChange={event => onChange({ foldHistoryForTurnLimit: event.target.checked })} />
      <span>折叠旧轮次（兼容网关轮数上限）</span>
    </label>
  </>;
}

export function ModelReasoningSelect({ model, index, disabled, onChange }: {
  model: ProviderModel; index: number; disabled: boolean; onChange: (patch: Partial<ProviderModel>) => void;
}) {
  const [open, setOpen] = useState(false), [query, setQuery] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<CSSProperties>({ visibility: 'hidden' });
  const defaultId = useId();
  const selected = supportedReasoningLevels(model);
  const filtered = REASONING_LEVELS.filter(level => reasoningLevelLabel(level).includes(query.trim().toLowerCase()));
  const label = selected.length === 0 ? '不支持思考' : selected.length === 1 ? reasoningLevelLabel(selected[0])
    : `${reasoningLevelLabel(selected[0])} → ${reasoningLevelLabel(selected.at(-1)!)}`;
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  useLayoutEffect(() => {
    if (!open || !menu) return;
    const place = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      if (!anchor) return;
      const margin = 12, gap = 6;
      const above = anchor.top - margin - gap, below = window.innerHeight - anchor.bottom - margin - gap;
      const height = Math.min(420, Math.max(above, below));
      const width = Math.min(256, window.innerWidth - margin * 2);
      const actualHeight = Math.min(menu.scrollHeight, height);
      setPosition({ width, maxHeight: height, left: Math.max(margin, Math.min(anchor.left, window.innerWidth - width - margin)),
        top: above >= actualHeight || above > below ? Math.max(margin, anchor.top - gap - actualHeight) : anchor.bottom + gap });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [open, menu, query]);
  const navigate = (event: KeyboardEvent) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = Array.from(menu?.querySelectorAll<HTMLButtonElement>('[role=checkbox]') ?? []);
    if (!items.length) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : event.key === 'ArrowDown' ? (current + 1) % items.length : (current - 1 + items.length) % items.length;
    items[next].focus();
    items[next].scrollIntoView({ block: 'nearest' });
  };
  return <div className={css.modelField}>
    <span className={css.modelFieldLabel}>思考等级</span>
    <Dialog.Root modal={false} open={open} onOpenChange={value => { setOpen(value); if (value) { setQuery(''); setPosition({ visibility: 'hidden' }); } }}>
      <Dialog.Trigger asChild>
        <button ref={trigger} type='button' role='combobox' aria-label={`思考等级 ${index + 1}`} aria-haspopup='dialog'
          className={`${css.input} ${css.reasoningTrigger}`} disabled={disabled}>
          <span>{label}</span><CaretDown size={14} />
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Content ref={setMenu} className={css.reasoningMenu} style={position}>
          <Dialog.Title className={css.hiddenLabel}>选择思考等级 {index + 1}</Dialog.Title>
          <Dialog.Description className={css.hiddenLabel}>选择模型支持的思考等级，并设置默认等级。</Dialog.Description>
          <label className={css.reasoningSearch}><MagnifyingGlass size={16} />
            <input type='search' aria-label='搜索思考等级' placeholder='搜索思考等级...' value={query}
              onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'ArrowDown') navigate(event); }} />
          </label>
          <div className={css.reasoningList} role='group' aria-label='支持的思考等级' onKeyDown={navigate}>
            {filtered.map(level => <button type='button' role='checkbox' aria-checked={selected.includes(level)}
              className={css.reasoningOption} key={level} onClick={() => onChange(withReasoningLevels(model, selected.includes(level)
                ? selected.filter(item => item !== level) : [...selected, level]))}>
              <span className={css.reasoningCheck}>{selected.includes(level) && <Check size={16} />}</span>
              {reasoningLevelLabel(level)}
            </button>)}
            {!filtered.length && <p className={css.reasoningEmpty}>没有匹配的等级</p>}
          </div>
          <div className={css.reasoningDefault}>
            <label htmlFor={defaultId} className={css.modelFieldLabel}>默认等级</label>
            <select id={defaultId} className={`${css.input} ${css.selectInput}`} aria-label={`默认思考等级 ${index + 1}`}
              value={model.defaultEffort ?? ''} disabled={!selected.length} onChange={event => onChange({ defaultEffort: event.target.value || undefined })}>
              <option value=''>自动</option>
              {selected.map(level => <option key={level} value={level}>{reasoningLevelLabel(level)}</option>)}
            </select>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </div>;
}

export function ModelRequestHeaders({ model, index, disabled, onChange }: {
  model: ModelDraft; index: number; disabled: boolean; onChange: (rows: RequestHeaderDraft[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const count = model.headerRows?.filter(row => row.name || row.value).length ?? model.headerNames?.length ?? Object.keys(model.headers ?? {}).length;
  return <details className={css.modelHeaders} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className={css.customizedSummary}>自定义请求头{count > 0 ? `（${count}）` : model.headersEncrypted ? '（已配置）' : ''}</summary>
    {open && <RequestHeadersEditor model={model} index={index} disabled={disabled} onChange={onChange} />}
  </details>;
}

function RequestHeadersEditor({ model, index, disabled, onChange }: Parameters<typeof ModelRequestHeaders>[0]) {
  const [rows, setRows] = useState<RequestHeaderDraft[]>(model.headerRows ?? Object.entries(model.headers ?? {}).map(([name, value]) => ({ name, value })));
  const [loading, setLoading] = useState(!!model.headersEncrypted && model.headerRows === undefined);
  const [error, setError] = useState(''), [retry, setRetry] = useState(0), [showValues, setShowValues] = useState(false);
  useEffect(() => {
    if (!model.headersEncrypted || model.headerRows !== undefined) return;
    let active = true;
    setLoading(true); setError('');
    void invoke<string>('decrypt_secret', { encrypted: model.headersEncrypted }).then(text => {
      const value = JSON.parse(text);
      if (!value || Array.isArray(value) || typeof value !== 'object' || Object.values(value).some(item => typeof item !== 'string')) throw new Error('请求头配置格式无效');
      const next = Object.entries(value as Record<string, string>).map(([name, value]) => ({ name, value }));
      parseRequestHeaders(next);
      if (active) setRows(next);
    }).catch(() => { if (active) setError('无法读取已保存的请求头，请重试。'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [model.headersEncrypted, retry]);
  const commit = (next: RequestHeaderDraft[]) => { setRows(next); onChange(next); };
  const locked = disabled || loading || !!error;
  return <div className={css.headerEditor}>
    <div className={css.headerHeading}>
      <span className={css.advancedHint}>发送该模型的请求时附加，同名请求头覆盖默认值。</span>
      <button type='button' className={css.iconButton} aria-label={showValues ? `隐藏请求头值 ${index + 1}` : `显示请求头值 ${index + 1}`}
        disabled={locked} onClick={() => setShowValues(value => !value)}>{showValues ? <EyeSlash size={14} /> : <Eye size={14} />}</button>
    </div>
    {loading && <p className={css.advancedHint} role='status'>正在读取请求头…</p>}
    {error && <div className={css.headerHeading}><p className={css.error} role='alert'>{error}</p>
      <button type='button' className={css.secondaryButton} disabled={disabled} onClick={() => setRetry(value => value + 1)}>重试</button></div>}
    {rows.map((row, rowIndex) => <div className={css.headerRow} key={rowIndex}>
      <input className={css.input} aria-label={`请求头名称 ${index + 1}-${rowIndex + 1}`} placeholder='Header 名称' autoComplete='off' spellCheck={false}
        value={row.name} disabled={locked} onChange={event => commit(rows.map((item, i) => i === rowIndex ? { ...item, name: event.target.value } : item))} />
      <input className={css.input} aria-label={`请求头值 ${index + 1}-${rowIndex + 1}`} placeholder='值' type={showValues ? 'text' : 'password'} autoComplete='new-password' spellCheck={false}
        value={row.value} disabled={locked} onChange={event => commit(rows.map((item, i) => i === rowIndex ? { ...item, value: event.target.value } : item))} />
      <button type='button' className={css.iconButton} aria-label={`删除请求头 ${index + 1}-${rowIndex + 1}`} disabled={locked}
        onClick={() => commit(rows.filter((_, i) => i !== rowIndex))}><X size={14} /></button>
    </div>)}
    <button type='button' className={css.addModelButton} aria-label={`添加请求头 ${index + 1}`} disabled={locked || rows.length >= 64}
      onClick={() => commit([...rows, { name: '', value: '' }])}><Plus size={14} />添加请求头</button>
  </div>;
}
