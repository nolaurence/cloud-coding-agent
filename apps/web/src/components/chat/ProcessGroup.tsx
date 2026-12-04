import { memo, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Brain, ChevronDown } from "lucide-react";
import type { ToolActivity } from "@cca/protocol";
import { latestReasoningPreview, type ChatTimelineEntry } from "../../lib/chatTimeline";
import {
  ToolCallRow,
  ToolKindIcon,
  liveToolLabel,
  processToolTitle,
  toolCategoryKinds,
  type ToolKind,
} from "../ToolCallRow";
import { SubagentTaskCard } from "../SubagentTaskCard";
import { cn } from "../../lib/utils";
import { formatDuration } from "./MessageContext";
import { AssistantMessage, UserMessage } from "./MessageBlocks";

function toolActivitiesOf(entries: readonly ChatTimelineEntry[]): ToolActivity[] {
  return entries
    .filter((entry): entry is Extract<ChatTimelineEntry, { kind: "tool" }> => entry.kind === "tool")
    .map((entry) => entry.activity);
}

export function ProcessEntries({
  entries,
  onOpenSubagent,
}: {
  entries: readonly ChatTimelineEntry[];
  onOpenSubagent: (subagentId: string) => void;
}) {
  const rows: ReactNode[] = [];

  for (const entry of entries) {
    if (entry.kind === "subagent") {
      rows.push(
        <SubagentTaskCard
          key={entry.id}
          subagent={entry.subagent}
          onOpen={onOpenSubagent}
        />,
      );
      continue;
    }

    if (entry.kind === "tool") {
      rows.push(<ToolCallRow key={entry.id} activity={entry.activity} />);
      continue;
    }

    if (entry.message.role === "user") {
      rows.push(<UserMessage key={entry.id} message={entry.message} />);
    } else if (entry.message.role === "assistant") {
      rows.push(
        <AssistantMessage key={entry.id} message={entry.message} streaming={entry.message.streaming} showMeta={false} />,
      );
    }
  }

  return <div className="flex min-w-0 flex-col gap-0.5">{rows}</div>;
}

/** 回合过程行的标题:24px 行高,[图标] 标题 [点] 摘要。 */
function ProcessGroupHeader({
  open,
  running,
  iconKind,
  label,
  detail,
  bodyId,
  onToggle,
}: {
  open: boolean;
  running: boolean;
  iconKind: ToolKind | undefined;
  label: string;
  detail: string;
  bodyId?: string;
  onToggle?: () => void;
}) {
  const content = (
    <>
      <span className="relative flex size-5 shrink-0 items-center justify-center text-muted-foreground">
        <span className={cn("transition-opacity duration-100", onToggle && (
          open ? "opacity-0" : "group-hover/process:opacity-0 group-focus-visible/process:opacity-0"
        ))}>
          {iconKind === undefined
            ? <Brain className="size-3.5" strokeWidth={1.8} />
            : <ToolKindIcon kind={iconKind} />}
        </span>
        {onToggle && (
          <ChevronDown
            className={cn(
              "absolute size-3.5 transition-all duration-100",
              open ? "rotate-180 opacity-100" : "opacity-0 group-hover/process:opacity-100 group-focus-visible/process:opacity-100",
            )}
          />
        )}
      </span>
      <span
        className={cn(
          "min-w-0 truncate text-sm leading-relaxed text-secondary-label transition-colors",
          running && "text-shimmer",
          onToggle && "group-hover/process:text-foreground",
        )}
      >
        {label}
      </span>
      {detail && (
        <>
          <span aria-hidden="true" className="mx-1 size-0.5 shrink-0 rounded-full bg-muted-foreground/50" />
          <span className="min-w-0 flex-1 truncate text-xs leading-relaxed text-muted-foreground/80">{detail}</span>
        </>
      )}
    </>
  );
  const className = "group/process flex min-h-6 w-full min-w-0 select-none items-center gap-1.5 rounded-md px-0.5 py-0.5 text-left transition-colors";
  return onToggle ? (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={bodyId}
      onClick={onToggle}
      className={cn(className, "cursor-pointer hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70")}
    >
      {content}
    </button>
  ) : (
    <div className={className} aria-live="polite">{content}</div>
  );
}

export function WorkingIndicator({ startedAt }: { startedAt: number | null }) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  return (
    <div className="border-b border-border/60 pb-2 pt-1">
      <div
        className="flex h-6 min-w-0 items-baseline gap-2 px-1 text-sm leading-relaxed tabular-nums text-muted-foreground"
        aria-live="polite"
      >
        <span className="text-shimmer text-muted-foreground">
          {startedAt ? `已工作 ${formatDuration(now - startedAt)}` : "正在工作…"}
        </span>
      </div>
    </div>
  );
}

/** A process stays in place while its live title and disclosure change. */
export const ToolProcessGroup = memo(function ToolProcessGroup({
  entries,
  closed,
  onOpenSubagent,
}: {
  entries: readonly ChatTimelineEntry[];
  closed: boolean;
  onOpenSubagent: (subagentId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [edges, setEdges] = useState({ top: false, bottom: false });
  const bodyId = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followBottomRef = useRef(true);
  const activities = toolActivitiesOf(entries);
  const kinds = toolCategoryKinds(activities);
  const runningActivity = [...activities].reverse().find((activity) => activity.status === "running");
  const runningAgent = [...entries].reverse().find((entry) => entry.kind === "subagent" && entry.subagent.status === "running");
  const label = closed
    ? processToolTitle(kinds, entries.some((entry) => entry.kind === "subagent"))
    : runningActivity ? liveToolLabel(runningActivity)
      : runningAgent ? "正在协调子代理" : "正在思考";
  const iconKind = closed ? kinds[0] : runningActivity ? toolCategoryKinds([runningActivity])[0] : "reasoning";
  const reasoningDetail = closed ? "" : latestReasoningPreview(entries);

  const updateEdges = () => {
    const body = bodyRef.current;
    if (!body) return;
    setEdges({ top: body.scrollTop > 1, bottom: body.scrollHeight - body.scrollTop - body.clientHeight > 1 });
  };

  useEffect(() => {
    if (!open) return;
    const observer = new ResizeObserver(() => {
      const body = bodyRef.current;
      if (!closed && followBottomRef.current && body) body.scrollTop = body.scrollHeight;
      updateEdges();
    });
    if (bodyRef.current) observer.observe(bodyRef.current);
    if (contentRef.current) observer.observe(contentRef.current);
    updateEdges();
    return () => observer.disconnect();
  }, [open, closed]);

  const toggle = () => {
    if (!open) {
      followBottomRef.current = !closed;
      window.requestAnimationFrame(() => {
        const body = bodyRef.current;
        if (body) body.scrollTop = closed ? 0 : body.scrollHeight;
        updateEdges();
      });
    }
    setOpen((value) => !value);
  };

  return (
    <div className="min-w-0" data-tool-process data-process-closed={closed}>
      <ProcessGroupHeader
        open={open}
        running={!closed}
        iconKind={iconKind}
        label={label}
        detail={reasoningDetail}
        bodyId={bodyId}
        onToggle={toggle}
      />
      <div
        id={bodyId}
        ref={bodyRef}
        hidden={!open}
        onScroll={() => {
          const body = bodyRef.current;
          if (body) followBottomRef.current = body.scrollHeight - body.scrollTop - body.clientHeight < 24;
          updateEdges();
        }}
        className={cn(
          "tool-process-body mt-1.5 max-h-[min(18rem,50dvh)] overflow-y-auto rounded-md ps-1 [scrollbar-gutter:stable]",
          !open && "hidden",
          edges.top && "tool-process-fade-top",
          edges.bottom && "tool-process-fade-bottom",
        )}
      >
        <div ref={contentRef}>
          <ProcessEntries entries={entries} onOpenSubagent={onOpenSubagent} />
        </div>
      </div>
    </div>
  );
});
