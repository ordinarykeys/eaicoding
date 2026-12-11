import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

interface SessionRollbackDialogProps {
  open: boolean;
  busy: boolean;
  error: string;
  warning?: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export function SessionRollbackDialog({
  open,
  busy,
  error,
  warning,
  onCancel,
  onConfirm,
}: SessionRollbackDialogProps) {
  const cancelButton = useRef<HTMLButtonElement>(null);
  const confirming = useRef(false);

  useEffect(() => {
    if (!busy) confirming.current = false;
  }, [open, busy]);

  const cancel = () => {
    if (!busy && !confirming.current) onCancel();
  };

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) cancel(); }}>
      <DialogContent
        aria-busy={busy}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancelButton.current?.focus();
        }}
        onEscapeKeyDown={(event) => { if (busy || confirming.current) event.preventDefault(); }}
        onPointerDownOutside={(event) => { if (busy || confirming.current) event.preventDefault(); }}
      >
        <DialogHeader>
          <DialogTitle>回退到这条消息之前？</DialogTitle>
          <DialogDescription>
            代码和当前会话将恢复到这条消息之前，这条消息及后续消息将从会话中移除。
          </DialogDescription>
        </DialogHeader>
        {warning && <p role="note" className="text-sm text-muted-foreground">{warning}</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button ref={cancelButton} type="button" variant="outline" disabled={busy} onClick={cancel}>
            取消
          </Button>
          <Button
            type="button"
            disabled={busy}
            onClick={() => {
              if (busy || confirming.current) return;
              confirming.current = true;
              onConfirm();
            }}
          >
            确认回退
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
