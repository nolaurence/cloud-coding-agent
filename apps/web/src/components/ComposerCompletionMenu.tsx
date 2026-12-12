import { FileText, Loader2, Minimize2, Sparkles } from "lucide-react";
import { cn } from "../lib/utils";

export interface ComposerCompletionItem {
  key: string;
  label: string;
  hint?: string;
  kind: "file" | "skill" | "command";
}

export function ComposerCompletionMenu({
  id,
  kind,
  items,
  activeIndex,
  searching,
  placement = "top",
  onSelect,
  onHover,
}: {
  id: string;
  kind: "file" | "slash";
  items: readonly ComposerCompletionItem[];
  activeIndex: number;
  searching: boolean;
  placement?: "top" | "bottom";
  onSelect: (key: string) => void;
  onHover: (index: number) => void;
}) {
  return (
    <div
      id={id}
      role="listbox"
      aria-label={kind === "file" ? "引用文件" : "命令与技能"}
      className={cn(
        "absolute left-0 z-50 w-full overflow-y-auto rounded-2xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg",
        placement === "bottom" ? "top-full mt-2 max-h-60" : "bottom-full mb-2 max-h-72",
      )}
    >
      <div className="flex items-center gap-2 px-2 py-1.5 text-[11px] font-medium text-muted-foreground">
        {kind === "file" ? (
          <>
            <FileText className="h-3.5 w-3.5" /> 引用文件
          </>
        ) : (
          <>
            <Sparkles className="h-3.5 w-3.5" /> 命令与技能
          </>
        )}
        {searching && <Loader2 className="ml-auto h-3.5 w-3.5 animate-spin" />}
      </div>
      {items.map((item, index) => (
        <button
          type="button"
          key={`${item.kind}-${item.key}`}
          id={`${id}-${index}`}
          role="option"
          aria-selected={index === activeIndex}
          className={cn(
            "flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-xs transition-colors",
            index === activeIndex ? "bg-accent text-accent-foreground" : "hover:bg-hover",
          )}
          onMouseDown={(event) => {
            event.preventDefault();
          }}
          onClick={() => onSelect(item.key)}
          onMouseEnter={() => onHover(index)}
        >
          {item.kind === "file" ? (
            <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          ) : item.kind === "command" ? (
            <Minimize2 className="h-3.5 w-3.5 shrink-0 text-blue-500" />
          ) : (
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-violet-500" />
          )}
          <span className="mono min-w-0 flex-1 truncate">{item.label}</span>
          {item.hint && (
            <span className="hidden max-w-52 truncate text-muted-foreground sm:block">{item.hint}</span>
          )}
        </button>
      ))}
      {!searching && items.length === 0 && (
        <div className="px-2 py-4 text-center text-xs text-muted-foreground">
          {kind === "file" ? "未找到匹配文件" : "未找到匹配命令或技能"}
        </div>
      )}
    </div>
  );
}
