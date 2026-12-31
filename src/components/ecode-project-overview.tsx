import { useEffect, useRef, useState } from "react";
import { ArrowClockwise, FileCode } from "@phosphor-icons/react";
import { loadECodeProjectMap, type ECodeProjectMapResult } from "@/services/agent/ecode-analysis";
import { buildECodeProjectImpact, type ECodeProjectImpact, type ECodeLocation } from "@/services/agent/ecode-impact";
import type { PreviewDocument } from "./document-preview-context";
import { overviewDocument } from "./ecode-overview-model";

interface OverviewResult { root: string; map: ECodeProjectMapResult; impact: ECodeProjectImpact; }

function SourceFile({ file, onOpen }: { file: ECodeProjectMapResult["source_files"][number]; onOpen: (document: PreviewDocument) => void }) {
  const [expanded, setExpanded] = useState(false);
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary><FileCode size={14} /> {file.relative_path} · {file.subprograms.length} 个子程序</summary>
    {expanded && <>
      <button type="button" onClick={() => onOpen(overviewDocument(file.path, file.relative_path))}>打开文件</button>
      {file.subprograms.map(sub => <div key={`${sub.name}:${sub.line}`}>
        <button type="button" onClick={() => onOpen(overviewDocument(file.path, sub.name, sub.line))}>{sub.name} · 第{sub.line}行</button>
      </div>)}
    </>}
  </details>;
}

const resolution = { resolved: "已定位", ambiguous: "多个候选", unresolved: "未解析", unbound: "未绑定" };

export function ECodeProjectOverview({ root, onOpen }: { root: string; onOpen: (document: PreviewDocument) => void }) {
  const [result, setResult] = useState<OverviewResult | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  useEffect(() => { request.current += 1; setResult(null); setError(""); setBusy(false); }, [root]);
  async function refresh() {
    if (!root) return;
    const current = ++request.current;
    setBusy(true); setError("");
    try {
      const map = await loadECodeProjectMap(root, false, null);
      if (current === request.current) setResult({ root, map, impact: buildECodeProjectImpact(map) });
    } catch (cause) { if (current === request.current) { setError(String(cause)); setResult(null); } }
    finally { if (current === request.current) setBusy(false); }
  }
  const open = (path: string, title: string, line = 1) => onOpen(overviewDocument(path, title, line));
  const currentResult = result?.root === root ? result : null;
  const map = currentResult?.map;
  const files = map?.source_files ?? [];
  const impact = currentResult?.impact;
  const renderTarget = (target: ECodeLocation) => (
    <button key={`${target.path}:${target.line}`} type="button" onClick={() => open(target.path, target.subprogram, target.line)}>
      {target.subprogram} → {target.relative_path}:{target.line}
    </button>
  );
  return <section className="workbench-project-overview" aria-label="工程概览">
    <div className="workbench-file-toolbar"><span title={root}>{root || "尚未选择工程"}</span><button type="button" className="document-icon" aria-label="刷新工程概览" disabled={!root || busy} onClick={() => void refresh()}><ArrowClockwise size={15} className={busy ? "animate-spin" : ""} /></button></div>
    <div className="workbench-file-list overview-content">
      {!currentResult && !busy && !error && <p className="workbench-empty">点击刷新，按需读取工程概览。</p>}
      {busy && <p className="workbench-empty" role="status">正在分析工程…</p>}
      {error && <div className="document-notice document-error" role="alert">{error}<button type="button" onClick={() => void refresh()}>重试</button></div>}
      {currentResult && map && impact && <>
        <p>{map.summary}</p>
        <p>子程序索引：复用 {impact.index_stats.reused_file_count}/{impact.index_stats.source_file_count} 个文件，更新 {impact.index_stats.updated_file_count} 个，移除 {impact.index_stats.removed_file_count} 个 · {impact.index_stats.build_ms.toFixed(1)} ms</p>
        <p role="status">{impact.coverage.complete ? "影响关系扫描完整" : `影响关系范围受限：${impact.coverage.notes.join("；") || "部分数据未返回"}`}；事件绑定{impact.event_binding_count}条，调用引用{impact.call_reference_count}条，依赖{impact.dependency_count}项{impact.truncated ? `，输出省略：${Object.entries(impact.omitted).filter(([, count]) => count > 0).map(([kind, count]) => `${kind} ${count}`).join("、")}` : ""}。</p>
        <h3>源文件与子程序</h3>
        {!files.some(file => file.subprograms.length) && <p>未发现子程序（零命中）；不能代表未扫描范围内不存在。</p>}
        {files.map(file => <SourceFile key={file.path} file={file} onOpen={onOpen} />)}
        <h3>控件事件 → 处理函数</h3>
        {!impact.event_bindings.length && <p>无已解析事件绑定；可能是零命中或窗口未解析。</p>}
        {impact.event_bindings.map((binding, index) => <div key={`${binding.window_path}:${index}`}>
          <strong>{binding.window_relative_path} · {binding.window_name} / {binding.control}（{binding.control_type}）.{binding.event}</strong>
          <span> → {binding.handler || "未绑定"}（{resolution[binding.resolution]}，候选 {binding.candidate_count}）</span>
          {binding.candidates.map(renderTarget)}
          {binding.candidates_truncated && <small>候选位置已截断</small>}
          {binding.resolution === "unresolved" && <small>未在返回的源文件索引中解析；不能据此判定不存在。</small>}
        </div>)}
        <h3>调用引用</h3>
        <p>{impact.calls_note}</p>
        {impact.call_references.map((reference, index) => <div key={`${reference.path}:${index}`}>
          <span>{reference.relative_path}:{reference.caller} → {reference.call}（{resolution[reference.resolution]}，候选 {reference.candidate_count}）</span>
          {reference.candidates.map(renderTarget)}
          {reference.candidates_truncated && <small>候选位置已截断</small>}
        </div>)}
        <h3>依赖与引用来源</h3>
        {!impact.dependencies.length && <p>依赖零命中；仅表示已索引范围。</p>}
        {impact.dependencies.map((dependency, index) => <div key={`${dependency.path}:${dependency.kind}:${dependency.name}:${index}`}><strong>{dependency.kind}：{dependency.name ?? dependency.file_name ?? "未命名"}</strong><span>{dependency.version ? ` · 版本 ${dependency.version}` : ""}{dependency.resolved_path ? ` · 解析路径 ${dependency.resolved_path}` : ""}{dependency.local_workspace ? ` · 本地工程 ${dependency.local_workspace}` : ""}</span><button type="button" onClick={() => open(dependency.path, dependency.relative_path)}>引用来源→{dependency.relative_path}</button></div>)}
        {impact.support_libraries.map(name => { const refs = files.filter(file => file.support_libraries.includes(name)); return <div key={name}><strong>支持库：{name}</strong>{refs.length ? refs.map(file => <button type="button" key={file.path} onClick={() => open(file.path, file.relative_path)}>使用处→{file.relative_path}</button>) : <small>在已返回源码摘要中无引用</small>}</div>; })}
        {map.assemblies.map(name => <div key={name}>程序集：{name}</div>)}
      </>}
    </div>
  </section>;
}
