/** Adapted from DSH ui-conversation/skeleton/ContextMeter.tsx, MIT © 2026 DeepSeek.
 * Source da0d9842537f4ce472691d53ad9467eaa5a0b0a8; see THIRD_PARTY_NOTICES.md.
 * The host supplies its request budget instead of Cordis projections. */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { useChatStore } from "@/stores/chat";
import { useSettingsStore } from "@/stores/settings";
import { resolveModelLimits } from "@/lib/model-limits";
import type { AgentTrace } from "@/types/llm";
import "@/styles/context-meter.css";

const RADIUS = 5.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const ROWS = [
  { key: "systemTokens", label: "系统提示", color: "system" },
  { key: "toolsTokens", label: "工具定义", color: "tools" },
  { key: "messageTokens", label: "对话消息", color: "messages" },
] as const;
type Budget = NonNullable<AgentTrace["contextBudget"]>;
const validTokens = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const tokens = (value: number) => Math.round(value).toLocaleString("zh-CN");

/** DSH's compact token formatting; exact readings remain in the panel rows. */
function formatTokens(value: number): string {
  const scaled = (candidate: number) => String(Math.round(candidate * (candidate >= 100 ? 1 : 10)) / (candidate >= 100 ? 1 : 10));
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) return `${scaled(value / 1_000)}K`;
  return `${scaled(value / 1_000_000)}M`;
}

/** Keep the hover and disclosure lifetime local to one session/model selection. */
export function ContextMeter() {
  const session = useChatStore(state => state.sessions.find(item => item.id === state.activeSessionId));
  const profile = useSettingsStore(state => state.profiles.find(item => item.id === state.activeProfileId) ?? state.profiles[0]);
  const budget = useMemo(() => {
    const messages = session?.messages ?? [];
    for (let index = messages.length - 1; index >= 0; index--) {
      const measured = messages[index].agentTrace?.contextBudget;
      if (measured) return measured;
    }
    return undefined;
  }, [session?.messages]);
  if (!profile) return null;
  const model = profile.models?.find(item => item.id === profile.model);
  const contextWindow = resolveModelLimits(model, profile.maxTokens).contextWindow;
  return <ContextReading key={`${session?.id ?? "empty"}:${profile.id}:${profile.model}:${contextWindow}`} budget={budget} contextWindow={contextWindow} />;
}

function ContextReading({ budget, contextWindow }: { budget?: Budget; contextWindow: number }) {
  const [open, setOpen] = useState(false);
  const [hint, setHint] = useState(false);
  const [position, setPosition] = useState<CSSProperties>({ visibility: "hidden" });
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const tooltip = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const intent = useRef({ hover: false, focus: false });
  const id = useId();
  const panelId = `${id}-panel`, tooltipId = `${id}-hint`;
  const measured = validTokens(budget?.inputTokens);
  const used = measured ? budget.inputTokens : 0;
  const ratio = Math.min(1, used / contextWindow);
  const percent = Math.min(100, Math.round(used / contextWindow * 100));
  const reading = measured ? `${percent}%` : "—";
  const label = measured ? `上下文已用 ${percent}%（${tokens(used)} / ${tokens(contextWindow)} tokens）` : "暂无上下文用量数据";
  const breakdown = budget?.breakdown;
  const hasBreakdown = breakdown !== undefined && ROWS.every(row => validTokens(breakdown[row.key]));
  const breakdownTotal = hasBreakdown ? ROWS.reduce((sum, row) => sum + breakdown[row.key], 0) : 0;
  const segments = hasBreakdown && breakdownTotal > 0 ? ROWS.map(row => ({ key: row.key, color: row.color, width: ratio * 100 * breakdown[row.key] / breakdownTotal })) : [{ key: "total", color: "total", width: ratio * 100 }];

  const cancelHint = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const dismissHint = useCallback(() => { cancelHint(); setHint(false); }, [cancelHint]);
  const close = useCallback((restoreFocus = false) => {
    intent.current = { hover: false, focus: false };
    dismissHint(); setOpen(false);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }, [dismissHint]);
  const showHint = (delay: number) => {
    cancelHint();
    if (open) return;
    if (delay === 0) { setHint(true); return; }
    timer.current = setTimeout(() => { timer.current = null; setHint(true); }, delay);
  };
  const leaveHint = () => { if (!intent.current.hover && !intent.current.focus) dismissHint(); };
  useEffect(() => cancelHint, [cancelHint]);
  useEffect(() => { if (open) dismissHint(); }, [dismissHint, open]);
  useEffect(() => {
    if (!open && !hint) return;
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && !root.current?.contains(target) && !panel.current?.contains(target)) close();
    };
    const keyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault(); event.stopPropagation(); close(open);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", keyDown, true);
    return () => { document.removeEventListener("pointerdown", outside, true); document.removeEventListener("keydown", keyDown, true); };
  }, [close, hint, open]);
  useLayoutEffect(() => {
    if (!open && !hint) return;
    const popup = open ? panel.current : tooltip.current;
    const anchor = trigger.current;
    if (!popup || !anchor) return;
    const place = () => {
      const bounds = anchor.getBoundingClientRect();
      const left = Math.max(12, Math.min(bounds.left, innerWidth - popup.offsetWidth - 12));
      const above = bounds.top - popup.offsetHeight - 8;
      const top = above >= 44 ? above : Math.max(44, Math.min(bounds.bottom + 8, innerHeight - popup.offsetHeight - 12));
      setPosition(previous => previous.left === left && previous.top === top && previous.visibility === "visible" ? previous : { left, top, visibility: "visible" });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(popup); observer.observe(anchor);
    window.addEventListener("resize", place); window.addEventListener("scroll", place, true);
    return () => { observer.disconnect(); window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [hint, open]);

  return <span className="harness-context-root" ref={root}>
    <button ref={trigger} type="button" className="harness-context-meter" data-pressure={ratio >= 0.95 ? "critical" : ratio >= 0.8 ? "high" : "normal"}
      aria-label={label} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? panelId : undefined} aria-describedby={!open && hint ? tooltipId : undefined}
      onPointerEnter={event => { if (event.pointerType !== "touch") { intent.current.hover = true; showHint(200); } }}
      onPointerLeave={() => { intent.current.hover = false; leaveHint(); }}
      onFocus={() => { intent.current.focus = true; showHint(0); }} onBlur={() => { intent.current.focus = false; leaveHint(); }}
      onPointerDown={dismissHint} onClick={() => { dismissHint(); intent.current = { hover: false, focus: false }; setOpen(value => !value); }}>
      <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
        <circle className="harness-context-track" cx="7" cy="7" r={RADIUS} />
        <circle className="harness-context-arc" cx="7" cy="7" r={RADIUS} strokeDasharray={`${ratio * CIRCUMFERENCE} ${CIRCUMFERENCE}`} transform="rotate(-90 7 7)" />
      </svg><span>{reading}</span>
    </button>
    {!open && hint && createPortal(<div id={tooltipId} ref={tooltip} role="tooltip" data-context-tooltip className="harness-context-tooltip" style={position}>
      <strong>{measured ? `上下文已用 ${percent}% · 剩余 ${Math.max(0, 100 - percent)}%` : label}</strong>
      <span>{measured ? `${tokens(used)} / ${tokens(contextWindow)} tokens` : "发送消息后更新用量"}</span>
    </div>, document.body)}
    {open && createPortal(<div id={panelId} ref={panel} role="dialog" aria-label="上下文用量" className="harness-context-panel" style={position}>
      <div className="harness-context-header"><span className="harness-context-headline">上下文已用</span><span className="harness-context-percent">{reading}</span>
        <span className="harness-context-figures">{measured ? `~${formatTokens(used)} / ${formatTokens(contextWindow)}` : "等待测量"}</span></div>
      <div className="harness-context-bar" aria-hidden="true">{segments.filter(segment => segment.width > 0).map(segment => <div key={segment.key} className={`harness-context-segment harness-context-color-${segment.color}`} style={{ width: `${segment.width}%` }} />)}</div>
      {measured ? <>
        {hasBreakdown ? <dl className="harness-context-rows">{ROWS.map(row => <div className="harness-context-row" key={row.key}><dt><span className={`harness-context-swatch harness-context-color-${row.color}`} aria-hidden="true" />{row.label}</dt><dd>~{tokens(breakdown[row.key])}</dd></div>)}</dl>
          : <p className="harness-context-note">此请求未记录用量构成；下次请求后更新。</p>}
        <dl className="harness-context-totals"><div className="harness-context-row"><dt>已用 Token</dt><dd>{tokens(used)}</dd></div><div className="harness-context-row"><dt>上下文窗口</dt><dd>{tokens(contextWindow)}</dd></div><div className="harness-context-row"><dt>剩余容量</dt><dd>{tokens(Math.max(0, contextWindow - used))}</dd></div>
          {validTokens(budget?.outputReserve) && <div className="harness-context-row"><dt>上次请求输出预留</dt><dd>{tokens(budget.outputReserve)}</dd></div>}
          {validTokens(budget?.compactions) && budget.compactions > 0 && <div className="harness-context-row"><dt>本轮自动压缩</dt><dd>{budget.compactions} 次</dd></div>}</dl>
        {used > contextWindow && <p className="harness-context-overflow">已超出当前窗口 {tokens(used - contextWindow)} Token</p>}
        <p className="harness-context-note">基于本会话最近一次请求的用量；窗口按当前模型配置。分项为估算值。</p>
      </> : <p className="harness-context-note">暂无上下文用量数据。发送消息后可查看请求用量与构成。</p>}
    </div>, document.body)}
  </span>;
}
