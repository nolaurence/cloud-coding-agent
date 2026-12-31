import { memo, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Brain, ChevronDown, ChevronRight, X } from "lucide-react";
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
import { AssistantMessage, ReasoningBlock, UserMessage } from "./MessageBlocks";
import {
  ActivityShimmerOverlay,
  TimelineRowTimestamp,
  WorkLogBlock,
  WorkLogButton,
  WorkLogList,
  WorkLogRow,
} from "./WorkLog";

function toolActivitiesOf(entries: readonly ChatTimelineEntry[]): ToolActivity[] {
  return entries
    .filter((entry): entry is Extract<ChatTimelineEntry, { kind: "tool" }> => entry.kind === "tool")
    .map((entry) => entry.activity);
}

function groupTimestamp(entries: readonly ChatTimelineEntry[]): number | null {
  let latest: number | null = null;
  for (const entry of entries) {
    const candidate =
      entry.kind === "tool"
        ? (entry.activity.endedAt ?? entry.activity.startedAt)
        : entry.kind === "subagent"
          ? (entry.subagent.endedAt ?? entry.subagent.startedAt)
          : entry.at;
    latest = latest === null ? candidate : Math.max(latest, candidate);
  }
  return latest;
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
      if (!entry.message.text.trim() && !entry.message.attachments?.length && entry.message.reasoning) {
        rows.push(
          <ReasoningBlock
            key={entry.id}
            text={entry.message.reasoning}
            streaming={Boolean(entry.message.streaming)}
            at={entry.message.createdAt}
          />,
        );
      } else {
        rows.push(
          <AssistantMessage
            key={entry.id}
            message={entry.message}
            streaming={entry.message.streaming}
            showMeta={false}
          />,
        );
      }
    }
  }

  return <div className="flex min-w-0 flex-col gap-0.5">{rows}</div>;
}

/** 对齐 t3code-chinese WorkDisclosure：回合折叠按钮（收起右箭头、展开下箭头）。 */
export function WorkDisclosure({
  expanded,
  onToggle,
  activeSubagents = 0,
  label,
  controlsId,
}: {
  expanded: boolean;
  onToggle: () => void;
  activeSubagents?: number;
  label: ReactNode;
  controlsId?: string;
}) {
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={controlsId}
      onClick={onToggle}
      className="flex min-w-0 cursor-pointer select-none items-center gap-1 rounded-md px-1 text-sm leading-relaxed tabular-nums text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
    >
      <span className="truncate">
        {label}
        {!expanded && activeSubagents > 0 ? ` · ${activeSubagents} 个活跃子代理` : null}
      </span>
      <Chevron aria-hidden="true" className="size-3.5 shrink-0" />
    </button>
  );
}

/** 对齐 t3code-chinese WorkingTimelineRow：位于回合顶部、带底部细线的运行计时栏。 */
export function WorkingIndicator({
  startedAt,
  activeSubagents = 0,
}: {
  startedAt: number | null;
  activeSubagents?: number;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  return (
    <div className="border-b border-border/60 pb-2 pt-1 select-none">
      <div
        className="flex h-6 min-w-0 items-baseline gap-2 px-1 text-sm leading-relaxed tabular-nums text-muted-foreground"
        aria-live="polite"
      >
        <span className="relative shrink-0 overflow-hidden whitespace-nowrap">
          {startedAt ? `已工作 ${formatDuration(now - startedAt)}` : "正在工作…"}
          {activeSubagents > 0 ? ` · ${activeSubagents} 个活跃子代理` : null}
        </span>
      </div>
    </div>
  );
}

function LiveActivityContent({
  label,
  iconKind,
  failed = false,
  highlighted = false,
}: {
  label: string;
  iconKind: ToolKind | undefined;
  failed?: boolean;
  highlighted?: boolean;
}) {
  return (
    <WorkLogRow
      icon={
        <span
          className={cn(
            "flex size-4 items-center justify-center",
            failed ? "text-destructive" : highlighted ? "text-foreground" : "text-icon-muted",
          )}
        >
          {failed ? (
            <X className="block size-4 shrink-0 stroke-[1.8]" />
          ) : iconKind === undefined ? (
            <Brain className="block size-4 shrink-0 stroke-[1.8]" />
          ) : (
            <ToolKindIcon kind={iconKind} />
          )}
        </span>
      }
      label={
        <span className={cn("block truncate", highlighted && "text-foreground")}>{label}</span>
      }
    />
  );
}

function LiveActivityRow({
  label,
  iconKind,
  failed = false,
  active = true,
}: {
  label: string;
  iconKind: ToolKind | undefined;
  failed?: boolean;
  active?: boolean;
}) {
  const animated = active && !failed;
  return (
    <div className="relative min-h-6 w-fit max-w-full min-w-0 overflow-hidden rounded-md text-sm leading-relaxed">
      <LiveActivityContent label={label} iconKind={iconKind} failed={failed} />
      {animated && (
        <ActivityShimmerOverlay>
          <LiveActivityContent label={label} iconKind={iconKind} highlighted />
        </ActivityShimmerOverlay>
      )}
    </div>
  );
}

/** 对齐 t3code-chinese ThinkingTimelineRow：无工具或文字输出时显示正在思考扫光行。 */
export function ThinkingIndicator({ label = "正在思考" }: { label?: string }) {
  return (
    <WorkLogBlock>
      <LiveActivityRow label={label} iconKind="reasoning" active />
    </WorkLogBlock>
  );
}

/**
 * 供扁平化 LegendList 使用的过程组标题行（独立虚拟化项，状态由外部 expandedGroupIds 管理）。
 */
export const ProcessGroupHeaderRow = memo(function ProcessGroupHeaderRow({
  entries,
  closed,
  open,
  continues = false,
  onToggle,
}: {
  entries: readonly ChatTimelineEntry[];
  closed: boolean;
  open: boolean;
  continues?: boolean;
  onToggle: () => void;
}) {
  const activities = toolActivitiesOf(entries);
  const kinds = toolCategoryKinds(activities);
  const hasFailure = activities.some((activity) => activity.status === "error");
  const runningActivity = [...activities]
    .reverse()
    .find((activity) => activity.status === "running");
  const runningAgent = [...entries]
    .reverse()
    .find((entry) => entry.kind === "subagent" && entry.subagent.status === "running");
  const label = closed
    ? processToolTitle(kinds, entries.some((entry) => entry.kind === "subagent"))
    : runningActivity
      ? liveToolLabel(runningActivity)
      : runningAgent
        ? "正在协调子代理"
        : "正在思考";
  const iconKind: ToolKind | undefined = closed
    ? kinds[0]
    : runningActivity
      ? toolCategoryKinds([runningActivity])[0]
      : "reasoning";
  const reasoningDetail = closed ? "" : latestReasoningPreview(entries);
  const timestamp = closed ? groupTimestamp(entries) : null;

  return (
    <div className="min-w-0" data-tool-process data-process-closed={closed}>
      <WorkLogBlock layout={open ? "group-header" : "standalone"} continues={continues && !open}>
        {closed ? (
          <WorkLogButton
            aria-expanded={open}
            aria-label={hasFailure ? `${label}（包含失败的工具调用）` : label}
            onClick={onToggle}
            icon={
              <span
                className={cn(
                  "flex size-4 items-center justify-center",
                  hasFailure ? "text-destructive" : "text-icon-muted",
                )}
              >
                {iconKind === undefined ? (
                  <Brain className="block size-4 shrink-0 stroke-[1.8]" />
                ) : (
                  <ToolKindIcon kind={iconKind} />
                )}
              </span>
            }
            label={
              <span className="block truncate transition-colors group-hover/timeline-row:text-foreground">
                {label}
              </span>
            }
            trailing={
              <>
                <TimelineRowTimestamp at={timestamp} />
                <span
                  aria-hidden="true"
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center transition-opacity",
                    !open &&
                      "opacity-0 group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:opacity-100 pointer-coarse:opacity-100",
                  )}
                >
                  <ChevronRight
                    className={cn(
                      "size-3 shrink-0 text-icon-muted opacity-70 transition-transform duration-200",
                      open && "rotate-90",
                    )}
                  />
                </span>
              </>
            }
          />
        ) : (
          <button
            type="button"
            aria-expanded={open}
            onClick={onToggle}
            className={cn(
              "group/live-work flex w-full max-w-full cursor-pointer rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              reasoningDetail && !open ? "flex-col items-start" : "min-h-6 items-center",
            )}
          >
            {reasoningDetail && !open && (
              <WorkLogRow
                icon={
                  <span className="flex size-4 items-center justify-center text-icon-muted">
                    <Brain className="block size-4 shrink-0 stroke-[1.8]" />
                  </span>
                }
                label={
                  <span className="line-clamp-4 block w-fit text-start text-secondary-label">
                    {reasoningDetail}
                  </span>
                }
                wrapLabel
              />
            )}
            <LiveActivityRow label={label} iconKind={iconKind} failed={hasFailure} active />
          </button>
        )}
      </WorkLogBlock>
    </div>
  );
});

/**
 * 供扁平化 LegendList 使用的过程组展开明细行。
 */
export const ProcessGroupBodyRow = memo(function ProcessGroupBodyRow({
  entries,
  closed,
  continues = false,
  onOpenSubagent,
}: {
  entries: readonly ChatTimelineEntry[];
  closed: boolean;
  continues?: boolean;
  onOpenSubagent: (subagentId: string) => void;
}) {
  const [edges, setEdges] = useState({ top: false, bottom: false });
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followBottomRef = useRef(!closed);

  const updateEdges = () => {
    const body = bodyRef.current;
    if (!body) return;
    setEdges({
      top: body.scrollTop > 1,
      bottom: body.scrollHeight - body.scrollTop - body.clientHeight > 1,
    });
  };

  useEffect(() => {
    const observer = new ResizeObserver(() => {
      const body = bodyRef.current;
      if (!closed && followBottomRef.current && body) body.scrollTop = body.scrollHeight;
      updateEdges();
    });
    if (bodyRef.current) observer.observe(bodyRef.current);
    if (contentRef.current) observer.observe(contentRef.current);
    updateEdges();
    return () => observer.disconnect();
  }, [closed]);

  return (
    <WorkLogBlock layout="group-content" continues={continues}>
      <WorkLogList>
        <div
          ref={bodyRef}
          onScroll={() => {
            const body = bodyRef.current;
            if (body) {
              followBottomRef.current =
                body.scrollHeight - body.scrollTop - body.clientHeight < 24;
            }
            updateEdges();
          }}
          className={cn(
            "tool-process-body max-h-[min(18rem,50dvh)] overflow-y-auto overflow-x-hidden rounded-md [scrollbar-gutter:stable]",
            edges.top && "tool-process-fade-top",
            edges.bottom && "tool-process-fade-bottom",
          )}
        >
          <div ref={contentRef}>
            <ProcessEntries entries={entries} onOpenSubagent={onOpenSubagent} />
          </div>
        </div>
      </WorkLogList>
    </WorkLogBlock>
  );
});

/**
 * 对齐 t3code-chinese 的工作日志组（运行态为 LiveWorkEntryTimelineRow，完成态为 WorkGroupToggleTimelineRow）：
 * - 运行态：折叠时上方展示最多 4 行思考预览 + 下方实时活动扫光行；点击原地展开缩进列表。
 * - 完成态：WorkLogButton 汇总行 + hover 时间戳 + 展开箭头；点击原地展开缩进列表。
 */
export const ToolProcessGroup = memo(function ToolProcessGroup({
  entries,
  closed,
  continues = false,
  onOpenSubagent,
}: {
  entries: readonly ChatTimelineEntry[];
  closed: boolean;
  continues?: boolean;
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
  const hasFailure = activities.some((activity) => activity.status === "error");
  const runningActivity = [...activities]
    .reverse()
    .find((activity) => activity.status === "running");
  const runningAgent = [...entries]
    .reverse()
    .find((entry) => entry.kind === "subagent" && entry.subagent.status === "running");
  const label = closed
    ? processToolTitle(kinds, entries.some((entry) => entry.kind === "subagent"))
    : runningActivity
      ? liveToolLabel(runningActivity)
      : runningAgent
        ? "正在协调子代理"
        : "正在思考";
  const iconKind: ToolKind | undefined = closed
    ? kinds[0]
    : runningActivity
      ? toolCategoryKinds([runningActivity])[0]
      : "reasoning";
  const reasoningDetail = closed ? "" : latestReasoningPreview(entries);
  const timestamp = closed ? groupTimestamp(entries) : null;

  const updateEdges = () => {
    const body = bodyRef.current;
    if (!body) return;
    setEdges({
      top: body.scrollTop > 1,
      bottom: body.scrollHeight - body.scrollTop - body.clientHeight > 1,
    });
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
      <WorkLogBlock layout={open ? "group-header" : "standalone"} continues={continues && !open}>
        {closed ? (
          <WorkLogButton
            aria-expanded={open}
            aria-controls={bodyId}
            aria-label={hasFailure ? `${label}（包含失败的工具调用）` : label}
            onClick={toggle}
            icon={
              <span
                className={cn(
                  "flex size-4 items-center justify-center",
                  hasFailure ? "text-destructive" : "text-icon-muted",
                )}
              >
                {iconKind === undefined ? (
                  <Brain className="block size-4 shrink-0 stroke-[1.8]" />
                ) : (
                  <ToolKindIcon kind={iconKind} />
                )}
              </span>
            }
            label={
              <span className="block truncate transition-colors group-hover/timeline-row:text-foreground">
                {label}
              </span>
            }
            trailing={
              <>
                <TimelineRowTimestamp at={timestamp} />
                <span
                  aria-hidden="true"
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center transition-opacity",
                    !open &&
                      "opacity-0 group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:opacity-100 pointer-coarse:opacity-100",
                  )}
                >
                  <ChevronRight
                    className={cn(
                      "size-3 shrink-0 text-icon-muted opacity-70 transition-transform duration-200",
                      open && "rotate-90",
                    )}
                  />
                </span>
              </>
            }
          />
        ) : (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={toggle}
            className={cn(
              "group/live-work flex w-full max-w-full cursor-pointer rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              reasoningDetail && !open ? "flex-col items-start" : "min-h-6 items-center",
            )}
          >
            {reasoningDetail && !open && (
              <WorkLogRow
                icon={
                  <span className="flex size-4 items-center justify-center text-icon-muted">
                    <Brain className="block size-4 shrink-0 stroke-[1.8]" />
                  </span>
                }
                label={
                  <span className="line-clamp-4 block w-fit text-start text-secondary-label">
                    {reasoningDetail}
                  </span>
                }
                wrapLabel
              />
            )}
            <LiveActivityRow label={label} iconKind={iconKind} failed={hasFailure} active />
          </button>
        )}
      </WorkLogBlock>

      <div
        id={bodyId}
        hidden={!open}
        className={cn(!open && "hidden")}
      >
        <WorkLogBlock layout="group-content" continues={continues}>
          <WorkLogList>
            <div
              ref={bodyRef}
              onScroll={() => {
                const body = bodyRef.current;
                if (body) {
                  followBottomRef.current =
                    body.scrollHeight - body.scrollTop - body.clientHeight < 24;
                }
                updateEdges();
              }}
              className={cn(
                "tool-process-body max-h-[min(18rem,50dvh)] overflow-y-auto overflow-x-hidden rounded-md [scrollbar-gutter:stable]",
                edges.top && "tool-process-fade-top",
                edges.bottom && "tool-process-fade-bottom",
              )}
            >
              <div ref={contentRef}>
                <ProcessEntries entries={entries} onOpenSubagent={onOpenSubagent} />
              </div>
            </div>
          </WorkLogList>
        </WorkLogBlock>
      </div>
    </div>
  );
});
