import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Code, FilePlus, Image as ImageIcon, CircleNotch, Plus, X, Target, ListChecks, ArrowsIn, TreeStructure } from "@phosphor-icons/react";
import { useSettingsStore } from "@/stores/settings";
import type { ChatImage } from "@/types/llm";
import { ImageAttachments } from "./image-attachments";

import { ContextMeter } from "./context-meter";
import { PermissionSelect } from "./permission-select";
import { ModelPicker } from "./model-picker";

export function ChatComposer({ value, onChange, onSend, onStop, running, hasQueue = false, compacting = false, importing = false, sendDisabled = false, onWorkflow, onCompact, onTimeline, files, images, onAddImages, onRemoveImage, onAttach, onRemove, onNewChat, focusKey }: {
  value: string; onChange: (value: string) => void; onSend: (alternate?: boolean) => void; onStop: () => void; running: boolean;
  files: string[]; onAttach: () => void; onRemove: (path: string) => void; onNewChat: () => void;
  images: ChatImage[]; onAddImages: (files: File[]) => void; onRemoveImage: (id: string) => void;
  importing?: boolean;
  sendDisabled?: boolean;
  focusKey?: string | null;
  hasQueue?: boolean;
  compacting?: boolean;
  onWorkflow?: (action: "goal" | "plan") => void;
  onCompact?: () => void;
  onTimeline?: () => void;
}) {
  const editor = useRef<HTMLTextAreaElement>(null);
  const menuRoot = useRef<HTMLDivElement>(null);
  const imagePicker = useRef<HTMLInputElement>(null);
  const imageSelection = useRef(onAddImages);
  const [menuOpen, setMenuOpen] = useState(false);
  const [imageDrop, setImageDrop] = useState(false);
  const busyEnter = useSettingsStore(s => s.busyEnterBehavior);
  const empty = !value.trim() && !files.length && !images.length;
  const primaryStops = running && empty;
  const primaryLabel = primaryStops ? "停止生成" : running ? busyEnter === "queue" ? "排队发送" : "插话发送" : "发送消息";
  useLayoutEffect(() => {
    const field = editor.current;
    if (!field) return;
    const resize = () => {
      // Empty fields never measure the placeholder. It can wrap while the
      // window or sidebar is sizing, leaving an unnecessarily tall editor.
      field.style.height = "36px";
      if (value) field.style.height = `${Math.min(168, Math.max(36, field.scrollHeight))}px`;
    };
    resize();
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => {
      if (field.clientWidth === width) return;
      width = field.clientWidth;
      resize();
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [value]);
  useEffect(() => { editor.current?.focus(); setImageDrop(false); }, [focusKey, files.length, images.length]);
  useEffect(() => {
    if (!menuOpen) return;
    const outside = (event: MouseEvent) => { if (!menuRoot.current?.contains(event.target as Node)) setMenuOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setMenuOpen(false); };
    document.addEventListener("mousedown", outside); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("mousedown", outside); document.removeEventListener("keydown", escape); };
  }, [menuOpen]);
  return <div className="harness-composer-dock">
    <div className="harness-composer" data-composer-card data-image-drop={imageDrop} aria-busy={importing}
      onDragOver={event => { if (compacting || importing || !Array.from(event.dataTransfer.items).some(item => item.kind === "file" && item.type.startsWith("image/"))) return; event.preventDefault(); event.dataTransfer.dropEffect = "copy"; setImageDrop(true); }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setImageDrop(false); }}
      onDrop={event => { setImageDrop(false); const dropped = Array.from(event.dataTransfer.files).filter(file => file.type.startsWith("image/") || /\.(?:png|jpe?g|webp|gif)$/i.test(file.name)); if (!dropped.length) return; event.preventDefault(); if (!compacting && !importing) onAddImages(dropped); }}
      onPaste={event => { const pasted = Array.from(event.clipboardData.items).filter(item => item.kind === "file" && item.type.startsWith("image/")).map(item => item.getAsFile()).filter((file): file is File => file !== null); if (!pasted.length) return; event.preventDefault(); if (!compacting && !importing) onAddImages(pasted); }}>
      <input ref={imagePicker} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden aria-label="选择图片附件" onChange={event => { const selected = Array.from(event.target.files ?? []); event.target.value = ""; if (selected.length) imageSelection.current(selected); }} />
      <ImageAttachments images={images} onRemove={onRemoveImage} />
      {importing && <div className="chat-image-importing" role="status"><CircleNotch size={14} className="animate-spin" />正在导入图片…</div>}
      {files.length > 0 && <div className="harness-composer-files">{files.map(path => <div className="harness-file-chip" key={path}><FilePlus size={14} /><span>{path.split(/[\\/]/).pop()}</span><button type="button" aria-label={`移除附件 ${path.split(/[\\/]/).pop()}`} onClick={() => onRemove(path)}><X size={12} /></button></div>)}</div>}
      <textarea ref={editor} className="harness-composer-input" aria-label="消息输入框" disabled={compacting} value={value} rows={1}
        placeholder={hasQueue && running ? "Cmd/Ctrl+Enter 插话发送全部排队消息" : images.length ? "描述图片中的问题或需要实现的效果…" : files.length ? "说明这些易语言工程或模块需要怎样修改…" : "描述易语言功能、窗口界面或需要修复的问题…"}
        onChange={event => onChange(event.target.value)} onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); if (!sendDisabled && !importing && (!empty || (hasQueue && (event.ctrlKey || event.metaKey)))) onSend(event.ctrlKey || event.metaKey); }
        }} />
      <div className="harness-composer-row">
        <div className="harness-composer-tools">
          <div className="harness-command-root" ref={menuRoot}>
            <button type="button" className="harness-composer-add" aria-label="添加与快捷操作" aria-haspopup="menu" aria-expanded={menuOpen} disabled={compacting || importing} onClick={() => setMenuOpen(!menuOpen)}><Plus size={16} /></button>
            {menuOpen && <div className="harness-command-menu" role="menu" aria-label="快捷操作">
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); imageSelection.current = onAddImages; imagePicker.current?.click(); }}><ImageIcon size={16} /><span>添加图片<small>PNG、JPEG、WebP、GIF，也可直接粘贴</small></span></button>
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onAttach(); }}><FilePlus size={16} /><span>添加文件<small>易语言工程、模块与文本</small></span></button>
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onChange(value + (value ? "\n" : "") + "```epl\n\n```"); editor.current?.focus(); }}><Code size={16} /><span>插入代码块</span></button>
              <button type="button" role="menuitem" aria-label="目标" disabled={running || !onWorkflow} onClick={() => { setMenuOpen(false); onWorkflow?.("goal"); }}><Target size={16} /><span>目标<small>持续执行直到完成或暂停</small></span></button>
              <button type="button" role="menuitem" aria-label="计划" disabled={running || !onWorkflow} onClick={() => { setMenuOpen(false); onWorkflow?.("plan"); }}><ListChecks size={16} /><span>计划<small>先分析，确认方案后执行</small></span></button>
              <button type="button" role="menuitem" aria-label="压缩上下文" disabled={running || !onCompact || compacting} onClick={() => { setMenuOpen(false); onCompact?.(); }}><ArrowsIn size={16} /><span>压缩上下文</span></button>
              <button type="button" role="menuitem" aria-label="Timeline" disabled={!onTimeline} onClick={() => { setMenuOpen(false); onTimeline?.(); }}><TreeStructure size={16} /><span>Timeline<small>任务树、进度和报告</small></span></button>
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onNewChat(); }}><Plus size={16} /><span>新建编程任务</span></button>
            </div>}
          </div>
          <PermissionSelect sessionId={focusKey ?? null} disabled={compacting} />
        </div>
        <div className="harness-composer-trailing"><ContextMeter /><ModelPicker disabled={running || compacting} />
          {running && !empty && <button type="button" className="harness-composer-send" aria-label="停止生成" onMouseDown={event => event.preventDefault()} onClick={onStop}><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" /></svg></button>}
          <button type="button" className="harness-composer-send" aria-label={primaryLabel} disabled={compacting || (!primaryStops && (sendDisabled || importing || !running && empty))} onMouseDown={event => event.preventDefault()} onClick={() => primaryStops ? onStop() : onSend()}>
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">{primaryStops ? <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" /> : <path d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z" fill="currentColor" />}</svg>
          </button>
        </div>
      </div>
    </div>
  </div>;
}
