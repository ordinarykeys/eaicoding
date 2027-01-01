import * as Dialog from '@radix-ui/react-dialog';
import type { AgentApprovalRequest, AgentApprovalDecision } from '@/types/llm';
import '@/styles/session-workflow-host.css';

export function ToolApprovalDialog({ request, onDecision, onStop }: { request: AgentApprovalRequest | null; onDecision: (decision: AgentApprovalDecision) => void; onStop: () => void }) {
  return <Dialog.Root open={request !== null} onOpenChange={open => { if (!open) onDecision({ verdict: 'reject', reason: '用户关闭了审批' }); }}>
    <Dialog.Portal><Dialog.Overlay className="session-approval-overlay" /><Dialog.Content className="session-approval-dialog" aria-label="工具执行审批">
      <Dialog.Title>{request?.packTarget ? "确认回包目标" : "工具执行审批"}</Dialog.Title>
      <Dialog.Description>{request?.summary}</Dialog.Description>
      <dl><dt>工具</dt><dd>{request?.toolName}</dd>{request?.targetPath && <><dt>目标</dt><dd>{request.targetPath}</dd></>}</dl>
      {request?.diagnostics?.length ? <ul>{request.diagnostics.map((text, index) => <li key={index}>{text}</li>)}</ul> : null}
      {request?.diffPreview && <pre>{request.diffPreview}</pre>}
      <div className="session-approval-actions"><button type="button" onClick={onStop}>停止任务</button><button type="button" onClick={() => onDecision({ verdict: 'reject' })}>拒绝</button>
        {request?.packTarget && <button type="button" onClick={() => onDecision({ verdict: 'approve', saveAs: true })}>另存副本…</button>}
        <button type="button" className="session-workflow-primary" onClick={() => onDecision({ verdict: 'approve' })}>{request?.packTarget ? "写入上方路径" : "允许本次"}</button></div>
    </Dialog.Content></Dialog.Portal>
  </Dialog.Root>;
}
