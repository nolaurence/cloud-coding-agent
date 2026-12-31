import { ArrowUpRight, Ban, Bot, Check, Loader2, Pause, X } from "lucide-react";
import type { SubagentActivity } from "@cca/protocol";
import { TimelineRowTimestamp, WorkLogButton } from "./chat/WorkLog";

const numberFormatter = new Intl.NumberFormat("zh-CN", { notation: "compact" });

function formatDuration(milliseconds: number): string {
  if (milliseconds < 1_000) return `${Math.max(0, Math.round(milliseconds))} ms`;
  const seconds = Math.round(milliseconds / 1_000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return remainingSeconds > 0 ? `${minutes} 分 ${remainingSeconds} 秒` : `${minutes} 分钟`;
}

export function subagentTaskTitle(subagent: SubagentActivity): string {
  return subagent.taskDescription || subagent.prompt || subagent.agentDescription || "委派任务";
}

export function subagentStatusText(subagent: SubagentActivity): string {
  if (subagent.status === "running") return "执行中";
  if (subagent.status === "idle") return "等待中";
  if (subagent.status === "cancelled") return "已取消";
  if (subagent.status === "error") return "执行失败";
  return "已完成";
}

export function SubagentTaskCard({
  subagent,
  onOpen,
}: {
  subagent: SubagentActivity;
  onOpen: (subagentId: string) => void;
}) {
  const duration =
    subagent.durationMs ??
    (subagent.endedAt ? subagent.endedAt - subagent.startedAt : undefined);
  const metadata = [
    duration !== undefined ? formatDuration(duration) : undefined,
    subagent.totalToolCalls !== undefined ? `${subagent.totalToolCalls} 次工具调用` : undefined,
    subagent.totalTokens !== undefined
      ? `${numberFormatter.format(subagent.totalTokens)} token`
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  const status = subagentStatusText(subagent);
  const timestamp = subagent.endedAt ?? subagent.startedAt;

  return (
    <WorkLogButton
      data-subagent-id={subagent.id}
      aria-label={`查看子代理任务：${subagentTaskTitle(subagent)}`}
      title={metadata ? `${status} · ${metadata}` : status}
      onClick={() => onOpen(subagent.id)}
      icon={
        <span className="flex size-4 items-center justify-center text-icon-muted">
          <Bot className="block size-4 shrink-0 stroke-[1.8]" />
        </span>
      }
      label={
        <span className="flex min-w-0 items-baseline gap-1.5 text-sm leading-relaxed">
          <span className="shrink-0 text-secondary-label transition-colors group-hover/timeline-row:text-foreground">
            {subagent.agentDisplayName || "子代理"}
          </span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground/80 group-hover/timeline-row:text-foreground/80">
            {subagentTaskTitle(subagent)}
          </span>
        </span>
      }
      trailing={
        <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          {metadata && (
            <span className="hidden max-w-44 shrink truncate sm:inline">{metadata}</span>
          )}
          <TimelineRowTimestamp at={timestamp} />
          <span className="inline-flex h-4 shrink-0 items-center gap-1">
            <span className="hidden sm:inline">{status}</span>
            {subagent.status === "running" ? (
              <Loader2 className="size-3 animate-spin" />
            ) : subagent.status === "idle" ? (
              <Pause className="size-3 text-warning-foreground" />
            ) : subagent.status === "cancelled" ? (
              <Ban className="size-3 text-warning-foreground" />
            ) : subagent.status === "error" ? (
              <X className="size-3 text-destructive" />
            ) : (
              <Check className="size-3 text-success-foreground" />
            )}
          </span>
          <ArrowUpRight className="size-3 shrink-0 text-icon-muted opacity-70 transition-colors group-hover/timeline-row:text-foreground" />
        </span>
      }
    />
  );
}
