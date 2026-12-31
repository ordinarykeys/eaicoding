import { useMemo, useState } from "react";
import { Code } from "@phosphor-icons/react";
import type { AgentTrace } from "@/types/llm";
import { buildAgentDeliveryReceipt } from "@/lib/agent-verification";
import { comparisonRows, unifiedRows, type SourceChange } from "@/lib/turn-changes";
import { fileName } from "./document-preview-context";

interface ProjectDeliveryProps {
  trace: AgentTrace;
  onReview?: () => void;
  onRestore?: () => void;
  rollbackDisabled: boolean;
}

function InlineDiff({ file }: { file: SourceChange }) {
  const [open, setOpen] = useState(false);
  const rows = useMemo(() => open ? comparisonRows(file) : null, [file, open]);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{file.path}</summary>
    {open && (rows ? <pre className="max-h-64 overflow-auto">{unifiedRows(rows).map(row =>
      (row.kind === "context" ? "  " : row.before === undefined ? "+ " : "- ") + (row.before ?? row.after ?? "")
    ).join("\n")}</pre> : <p>差异内容省略或过大，请核对原文件。</p>)}
  </details>;
}

export function ProjectDelivery({ trace, onReview, onRestore, rollbackDisabled }: ProjectDeliveryProps) {
  const { verification: receipt, changed, steps, scope } = useMemo(() => buildAgentDeliveryReceipt(trace), [trace]);
  if (!receipt && !steps.length) return null;
  const buildStatus = {
    "not-run": "本轮未执行编译",
    passed: "最近一次构建成功",
    failed: "最近一次构建失败",
    "after-change": "构建后仍有源码改动，需重新验证",
    "preflight-failed": "源码预检失败，未回包、未编译",
    "pack-failed": "工程回包失败，未编译",
    unknown: "构建结果待核对",
  };
  const rows = receipt?.projects ?? (receipt ? [{ ...receipt, path: null }] : []);
  return <section className="agent-verification-receipt" aria-label="任务验证回执">
    <strong>工程交付卡</strong>
    {!receipt?.projects && scope.map(path => <span className="break-all" key={path}>工程：{path}</span>)}
    {changed.length > 0 && <span>记录到 {changed.length} 个源码文件改动</span>}
    {rows.map(({ path, build, analysisCoverage, buildEvidence }) => (
      <div key={path ?? ""} role={receipt?.projects ? "group" : undefined}
        aria-label={receipt?.projects ? path ?? "工程归属待核对" : undefined}
        className={receipt?.projects ? "flex w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5" : "contents"}>
        {receipt?.projects && <strong className="break-all">{path ?? "工程归属待核对"}</strong>}
        <span>{buildStatus[build]}</span>
        {analysisCoverage !== null && <span>{analysisCoverage ? "工程扫描覆盖完整" : "工程扫描存在未覆盖项"}</span>}
        {buildEvidence?.sourcePath && <span title={`实际送交 ECL 编译的 .e 文件：${buildEvidence.sourcePath}`}>
          编译源 {fileName(buildEvidence.sourcePath)}
        </span>}
        {buildEvidence?.sourceSha256 && <span title={`实际送交 ECL 编译的 .e 文件 SHA-256：${buildEvidence.sourceSha256}`}>
          源哈希 {buildEvidence.sourceSha256.slice(0, 12)}
        </span>}
        {buildEvidence?.outputPath && <span title={`编译产物：${buildEvidence.outputPath}`}>
          产物 {fileName(buildEvidence.outputPath)}
        </span>}
        {buildEvidence?.outputSha256 && <span title={`编译产物 SHA-256：${buildEvidence.outputSha256}`}>
          产物哈希 {buildEvidence.outputSha256.slice(0, 12)}
        </span>}
        {buildEvidence?.modulePaths.map((path) => <span key={path} title={`实际传入编译的模块：${path}`}>
          模块 {fileName(path)}
        </span>)}
      </div>
    ))}
    {steps.length > 0 && <details className="min-w-0 w-full break-all">
      <summary>预检、回包与编译 · {steps.length} 次调用</summary>
      {steps.map((item, index) => <p key={index}>{index + 1}. {item.path && `${item.path} · `}{item.tool} · {item.stage}
        {item.target && ` · ${item.target}`}{item.output && `：${item.output}`}
        {item.skipped.length > 0 && ` · 本次未执行：${item.skipped.join("、")}`}</p>)}
    </details>}
    {changed.length > 0 && (onReview
      ? <button type="button" className="turn-changes-summary" onClick={onReview}><Code size={14} />{changed.length} 个文件已更改<span>查看本轮改动</span></button>
      : <div className="min-w-0 w-full break-all">{changed.map(file => <InlineDiff key={file.path} file={file} />)}</div>)}
    {(changed.length > 0 || steps.some(item => item.output)) && (onRestore
      ? <button type="button" className="underline" disabled={rollbackDisabled} onClick={onRestore}>回退本轮代码和会话…</button>
      : <span>没有可用的本轮回退点</span>)}
    {trace.endedAt >= trace.startedAt && <span>本轮耗时 {((trace.endedAt - trace.startedAt) / 1000).toFixed(1)} 秒</span>}
    <span>{trace.usage ? `模型用量：输入 ${trace.usage.input}，输出 ${trace.usage.output}，共 ${trace.usage.total} tokens` : "模型未报告用量"}</span>
  </section>;
}
