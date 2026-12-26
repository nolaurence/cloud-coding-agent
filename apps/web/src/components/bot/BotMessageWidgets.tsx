import { useState } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, ChevronRight, ExternalLink } from "lucide-react";
import type {
  BotDispatchedTaskRef,
  BotQuickReply,
  BotToolTrace,
} from "../../lib/botClient";
import { cn } from "../../lib/utils";
import { ActivityIcon } from "./BotAvatar";
import { describeCompletedActivities, resolveTaskStatusVisual } from "./botUtils";

export function ReasoningLine({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div className="mb-1.5 w-full min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex items-center gap-1 py-0.5 text-[13px] leading-5 text-[var(--bt-ink-3)] transition-colors hover:text-[var(--bt-ink-2)]"
      >
        <span>{streaming ? "正在思考…" : "思考过程"}</span>
        {open ? (
          <ChevronDown className="size-3.5" strokeWidth={1.75} />
        ) : (
          <ChevronRight className="size-3.5" strokeWidth={1.75} />
        )}
      </button>
      {open && (
        <div className="mt-1 mb-1 max-w-full border-l-2 border-[var(--bt-line-2)] pl-3 text-[13px] leading-5 break-words whitespace-pre-wrap text-[var(--bt-ink-2)] sm:max-w-[82%]">
          {text}
        </div>
      )}
    </div>
  );
}

export function ActivityCaption({ tools }: { tools: readonly BotToolTrace[] }) {
  if (tools.length === 0) return null;
  const { text, iconName, allFailed } = describeCompletedActivities(tools);

  return (
    <div
      className={cn(
        "mb-1 inline-flex max-w-full items-center gap-1.5 text-[12px] leading-5",
        allFailed ? "text-[var(--bt-danger)]/90" : "text-[var(--bt-ink-3)]",
      )}
    >
      <ActivityIcon name={iconName} />
      <span className="min-w-0 break-words">{text}</span>
    </div>
  );
}

export function DispatchedTaskPills({
  tasks,
  statusOverrides,
  className,
}: {
  tasks: readonly BotDispatchedTaskRef[];
  statusOverrides?: ReadonlyMap<string, BotDispatchedTaskRef["status"]>;
  className?: string;
}) {
  if (tasks.length === 0) return null;
  return (
    <div className={cn("mt-2 flex w-full min-w-0 flex-wrap gap-1.5", className)}>
      {tasks.map((task) => {
        const effectiveStatus = statusOverrides?.get(task.threadId) ?? task.status;
        const { dotClass, statusText } = resolveTaskStatusVisual(effectiveStatus);
        return (
          <Link
            key={task.threadId}
            to={task.link}
            className="dsb-detail-card inline-flex min-w-0 max-w-full items-center gap-2 overflow-hidden px-3 py-1.5 text-[12.5px] text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
          >
            <span className={cn("size-2 shrink-0 rounded-full", dotClass)} />
            <span className="max-w-[40%] shrink-0 truncate text-[var(--bt-ink-3)]">
              [{task.projectName}]
            </span>
            <span className="min-w-0 flex-1 truncate font-medium">{task.title}</span>
            <span className="shrink-0 text-[11.5px] text-[var(--bt-ink-3)]">{statusText}</span>
            <ExternalLink className="size-3 shrink-0 text-[var(--bt-ink-3)]" strokeWidth={1.75} />
          </Link>
        );
      })}
    </div>
  );
}

export function QuickReplyChoices({
  choices,
  disabled,
  onSelect,
}: {
  choices: readonly BotQuickReply[];
  disabled: boolean;
  onSelect: (choice: BotQuickReply) => void;
}) {
  if (choices.length === 0) return null;
  return (
    <div className="mt-2 flex w-full min-w-0 flex-wrap gap-1.5">
      {choices.map((choice) => (
        <button
          key={`${choice.label}:${choice.value}`}
          type="button"
          disabled={disabled}
          onClick={() => onSelect(choice)}
          className="dsb-choice-chip inline-flex max-w-full items-center gap-1.5 rounded-full px-3 py-1.5 text-[12.5px] font-medium disabled:opacity-45"
        >
          <span className="truncate">{choice.label}</span>
        </button>
      ))}
    </div>
  );
}

export function CompactedDivider({ onOpenMemory }: { onOpenMemory: () => void }) {
  return (
    <div className="my-4 flex w-full items-center gap-3 select-none">
      <div className="h-px flex-1 bg-[var(--bt-line)]" />
      <button
        type="button"
        onClick={onOpenMemory}
        className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11.5px] text-[var(--bt-ink-3)] transition-colors hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink-2)]"
      >
        <span>以上消息已压缩</span>
      </button>
      <div className="h-px flex-1 bg-[var(--bt-line)]" />
    </div>
  );
}
