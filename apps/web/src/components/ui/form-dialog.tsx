import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export function FormDialog({
  open,
  onClose,
  title,
  children,
  wide = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogContent
        className={cn(
          "flex max-h-[min(85vh,48rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg",
          wide && "sm:max-w-3xl",
        )}
      >
        <DialogHeader className="shrink-0 border-b border-border/60 px-5 py-3.5 pr-12">
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="grid flex-1 gap-4 overflow-y-auto px-5 py-4">
          {children}
        </div>
      </DialogContent>
    </Dialog>
  );
}
