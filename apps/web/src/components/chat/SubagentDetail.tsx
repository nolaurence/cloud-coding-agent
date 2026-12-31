import { useMemo } from "react";
import { ArrowLeft, Ban, Bot, Check, ChevronRight, Loader2, Pause, X } from "lucide-react";
import type { SubagentActivity } from "@cca/protocol";
import type { ChatTimelineEntry } from "../../lib/chatTimeline";
import { Markdown } from "../Markdown";
import { subagentStatusText, subagentTaskTitle } from "../SubagentTaskCard";
import { cn } from "../../lib/utils";
import { formatDuration } from "./MessageContext";
import { AssistantMessage } from "./MessageBlocks";
import { ProcessEntries, ThinkingIndicator, WorkingIndicator } from "./ProcessGroup";

function subagentTimelineEntries(
  subagent: SubagentActivity,
  allSubagents: readonly SubagentActivity[],
): ChatTimelineEntry[] {
  const children = allSubagents.filter((candidate) => candidate.parentAgentId === subagent.id);
  const delegatedToolCallIds = new Set(children.map((child) => child.toolCallId));
  return [
    ...subagent.messages.map((message) => ({
      kind: "message" as const,
      id: `subagent-message:${subagent.id}:${message.id}`,
      at: message.createdAt,
      message: {
        ...message,
        role: message.role,
        turnId: subagent.turnId,
      },
    })),
    ...subagent.activities
      .filter((activity) => !delegatedToolCallIds.has(activity.id))
      .map((activity) => ({
        kind: "tool" as const,
        id: `subagent-tool:${subagent.id}:${activity.id}`,
        at: activity.startedAt,
        activity,
      })),
    ...children.map((child) => ({
      kind: "subagent" as const,
      id: `subagent:${child.id}`,
      at: child.startedAt,
      subagent: child,
    })),
  ].sort((left, right) => left.at - right.at || left.id.localeCompare(right.id));
}

export function SubagentDetail({
  subagent,
  allSubagents,
  onOpenSubagent,
  onBack,
}: {
  subagent: SubagentActivity;
  allSubagents: readonly SubagentActivity[];
  onOpenSubagent: (subagentId: string) => void;
  onBack: () => void;
}) {
  const entries = useMemo(
    () => subagentTimelineEntries(subagent, allSubagents),
    [allSubagents, subagent],
  );
  const parent = subagent.parentAgentId
    ? allSubagents.find((candidate) => candidate.id === subagent.parentAgentId)
    : undefined;
  const duration =
    subagent.durationMs ??
    (subagent.endedAt ? subagent.endedAt - subagent.startedAt : undefined);
  const details = [
    subagent.model,
    duration !== undefined ? formatDuration(duration) : undefined,
    subagent.totalToolCalls !== undefined
      ? `${subagent.totalToolCalls} 次工具调用`
      : subagent.activities.length > 0
        ? `${subagent.activities.length} 次工具调用`
        : undefined,
  ].filter(Boolean);
  const hasLive = Boolean(subagent.live?.text || subagent.live?.reasoning);
  const taskTitle = subagentTaskTitle(subagent);
  const hasPromptMessage = subagent.messages.some(
    (message) => message.role === "user" && message.text === subagent.prompt,
  );

  return (
    <div className="flex min-h-full flex-col">
      <header className="sticky top-0 z-10 -mx-4 mb-5 border-b border-border bg-background/95 px-4 pb-3 pt-1 backdrop-blur">
        <div className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground">
          <button
            type="button"
            className="flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-accent hover:text-foreground"
            onClick={onBack}
          >
            <ArrowLeft className="size-3.5" />
            <span>{parent ? parent.agentDisplayName : "主会话"}</span>
          </button>
          <ChevronRight className="size-3 shrink-0 text-muted-foreground/60" />
          <span className="min-w-0 truncate">{taskTitle}</span>
        </div>
      </header>

      <section className="mb-5 border-b border-border pb-5">
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground">
            <Bot className="size-4" strokeWidth={1.8} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-xs text-muted-foreground">
              {subagent.agentDisplayName || "子代理"}
            </div>
            <h2 className="mt-0.5 break-words text-base font-medium leading-6 text-foreground">
              {taskTitle}
            </h2>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1">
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
                {subagentStatusText(subagent)}
              </span>
              {details.map((detail) => (
                <span key={detail}>· {detail}</span>
              ))}
            </div>
          </div>
        </div>
        {subagent.prompt && subagent.prompt !== taskTitle && !hasPromptMessage && (
          <div className="markdown-compact mt-4 border-l-2 border-border pl-3.5 text-[13px] leading-5 text-muted-foreground">
            <Markdown>{subagent.prompt}</Markdown>
          </div>
        )}
      </section>

      <div className="flex flex-col gap-2">
        {subagent.status === "running" && (
          <div className="pb-1.5">
            <WorkingIndicator startedAt={subagent.startedAt} />
          </div>
        )}
        <ProcessEntries entries={entries} onOpenSubagent={onOpenSubagent} />
        {hasLive && subagent.live && (
          <AssistantMessage
            streaming
            showMeta={false}
            message={{
              id: `live-subagent-${subagent.id}`,
              role: "assistant",
              text: subagent.live.text,
              reasoning: subagent.live.reasoning,
              streaming: true,
              turnId: subagent.turnId,
              createdAt: subagent.live.startedAt,
            }}
          />
        )}
        {subagent.status === "running" && !hasLive && entries.length === 0 && (
          <ThinkingIndicator />
        )}
        {subagent.status === "idle" && !hasLive && (
          <div className="flex items-center gap-2 text-[13px] leading-6 text-muted-foreground">
            <Pause className="size-3.5" />
            等待后续任务
          </div>
        )}
        {subagent.error && (
          <div
            role="alert"
            className={cn(
              "flex items-start gap-2 text-[13px] leading-5",
              subagent.status === "cancelled" ? "text-warning-foreground" : "text-destructive",
            )}
          >
            {subagent.status === "cancelled" ? (
              <Ban className="mt-0.5 size-3.5 shrink-0" />
            ) : (
              <X className="mt-0.5 size-3.5 shrink-0" />
            )}
            <span>{subagent.error}</span>
          </div>
        )}
        {subagent.status !== "running" &&
          subagent.status !== "idle" &&
          !subagent.error &&
          entries.length === 0 &&
          !hasLive && (
            <div className="py-8 text-center text-[13px] text-muted-foreground">
              子代理没有返回可展示的内容
            </div>
          )}
      </div>
    </div>
  );
}
