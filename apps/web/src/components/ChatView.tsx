import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  LegendList,
  type LegendListRef,
  type MaintainScrollAtEndOptions,
} from "@legendapp/list/react";
import { ChevronDown, CircleAlert, Info, Loader2, MessageSquare } from "lucide-react";
import type { ImagePreviewTarget } from "../lib/imagePreview";
import { useApp, useThreadState } from "../lib/store";
import { deriveChatTimeline } from "../lib/chatTimeline";
import {
  deriveTimelineRows,
  findTurnFirstRowIndex,
  type TimelineRow,
} from "../lib/timelineRows";
import {
  readTimelinePosition,
  rememberTimelinePosition,
} from "../lib/timelinePositionStore";
import { findMatchesInTimeline } from "../lib/threadFind";
import { readAloudController } from "../lib/readAloud";
import {
  findAssistantCitationText,
  stripBasicMarkdown,
  type AssistantCitationData,
} from "../lib/assistantCitations";
import {
  clearAssistantCitationHighlight,
  startAssistantCitationReveal,
} from "../lib/assistantCitationHighlight";
import { cn } from "../lib/utils";
import { HtmlRenderFrame, type HtmlRenderPreviewTarget } from "./HtmlRenderFrame";
import { McpAppFrame } from "./McpAppFrame";
import { MarkdownLinkContext } from "./Markdown";
import { formatDuration, MessageContext } from "./chat/MessageContext";
import { AssistantMessage, UserMessage } from "./chat/MessageBlocks";
import {
  ProcessGroupBodyRow,
  ProcessGroupHeaderRow,
  ThinkingIndicator,
  WorkDisclosure,
  WorkingIndicator,
} from "./chat/ProcessGroup";
import { SubagentDetail } from "./chat/SubagentDetail";
import {
  TimelineRowTimestamp,
  TimelineSystemDivider,
  WorkLogRow,
} from "./chat/WorkLog";
import {
  applyThreadFindHighlights,
  clearThreadFindHighlights,
  ThreadFindBar,
} from "./chat/ThreadFindBar";
import {
  AssistantSelectionToolbar,
  type AssistantSelectionPayload,
} from "./chat/AssistantSelectionToolbar";

const MAINTAIN_SCROLL_AT_END: MaintainScrollAtEndOptions = {
  animated: false,
  on: {
    dataChange: true,
    footerLayout: false,
    itemLayout: true,
    layout: true,
  },
};

function getRowItemType(item: TimelineRow): string {
  if (item.kind === "assistant" || item.kind === "user") {
    const bucket = Math.max(0, Math.floor(Math.log2(Math.max(1, item.message.text.length) / 800)));
    return bucket < 2 ? `${item.kind}:${bucket}` : `${item.kind}:${item.id}`;
  }
  return item.kind;
}

function rowSpacingClassName(row: TimelineRow): string | undefined {
  switch (row.kind) {
    case "process-header":
    case "process-entries":
    case "thinking":
      return undefined;
    case "working":
    case "turn-fold":
      return "pb-1.5";
    case "user":
      return row.groupedWithNext ? "pb-1" : "pb-4";
    case "assistant":
      return row.isFinal && !row.streaming ? "pb-4" : "pb-2";
    case "system":
    case "html-render":
    case "mcp-app":
      return "pb-2";
    case "error":
      return "pb-3";
  }
}

/** 固定原生跨行选区覆盖的所有行，避免拖动选择滚出抽屉缓冲时被虚拟列表回收。 */
function useSelectedTimelineRowIds(viewport: HTMLElement | null): readonly string[] {
  const [rowIds, setRowIds] = useState<readonly string[]>([]);

  useEffect(() => {
    if (!viewport) return;
    const update = () => {
      const selection = document.getSelection();
      const range =
        selection && !selection.isCollapsed && selection.rangeCount > 0
          ? selection.getRangeAt(0)
          : null;
      const next: string[] = [];
      if (range?.intersectsNode(viewport)) {
        for (const element of viewport.querySelectorAll<HTMLElement>("[data-timeline-row-id]")) {
          const id = element.dataset.timelineRowId;
          if (id && range.intersectsNode(element)) next.push(id);
        }
      }
      setRowIds((current) =>
        current.length === next.length && current.every((id, index) => id === next[index])
          ? current
          : next,
      );
    };
    document.addEventListener("selectionchange", update);
    return () => {
      document.removeEventListener("selectionchange", update);
      setRowIds([]);
    };
  }, [viewport]);

  return rowIds;
}

export function ChatView({
  threadId,
  bottomInset = 0,
  shareToken,
  manageSubscription = true,
  showAuthors,
  enableFind = true,
  findTrigger = 0,
  selectedSubagentId: controlledSubagentId,
  onSubagentViewChange,
  onOpenImage,
  onOpenHtmlRender,
  onOpenWorkspaceFile,
  onSendMessage,
  onCiteSelection,
  onAskInSideChat,
  revealTurn,
}: {
  threadId: string;
  bottomInset?: number;
  shareToken?: string;
  manageSubscription?: boolean;
  showAuthors?: boolean;
  enableFind?: boolean;
  findTrigger?: number;
  selectedSubagentId?: string | null;
  onSubagentViewChange?: (subagentId: string | null) => void;
  onOpenImage?: (image: ImagePreviewTarget) => void;
  onOpenHtmlRender?: (target: HtmlRenderPreviewTarget) => void;
  onOpenWorkspaceFile?: (filePath: string, line?: number) => void;
  onSendMessage?: (text: string) => Promise<void>;
  onCiteSelection?: (citation: AssistantCitationData) => void;
  onAskInSideChat?: (selection: AssistantSelectionPayload) => void;
  revealTurn?: { turnId: string; requestId: number } | null;
}) {
  const state = useThreadState(threadId);
  const openThread = useApp((appState) => appState.openThread);
  const closeThread = useApp((appState) => appState.closeThread);
  const thread = useApp((appState) =>
    appState.threads.find((candidate) => candidate.id === threadId),
  );

  const listRef = useRef<LegendListRef | null>(null);
  const subagentScrollRef = useRef<HTMLDivElement>(null);
  const [viewportElement, setViewportElement] = useState<HTMLDivElement | null>(null);

  const initialRemembered = useMemo(() => readTimelinePosition(threadId), [threadId]);
  const pinnedRef = useRef(initialRemembered?.atEnd ?? true);
  const [atBottom, setAtBottom] = useState(initialRemembered?.atEnd ?? true);
  const [loadError, setLoadError] = useState("");
  const [internalSubagentId, setInternalSubagentId] = useState<string | null>(null);
  const [expandedTurnIds, setExpandedTurnIds] = useState<ReadonlySet<string>>(
    () => new Set(initialRemembered?.expandedTurnIds ?? []),
  );
  const [expandedGroupIds, setExpandedGroupIds] = useState<ReadonlySet<string>>(
    () => new Set(initialRemembered?.expandedGroupIds ?? []),
  );

  // 对话内查找状态（ThreadFindBar）
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findActiveIndex, setFindActiveIndex] = useState(0);
  const [findFocusId, setFindFocusId] = useState(0);
  const [findNavigationId, setFindNavigationId] = useState(0);
  const [citationReveal, setCitationReveal] = useState<{
    messageId: string;
    citation: AssistantCitationData;
    requestId: number;
  } | null>(null);

  // 切换会话时恢复记忆的滚动与折叠状态，并停止旧会话朗读
  useEffect(() => {
    const remembered = readTimelinePosition(threadId);
    const shouldStickEnd = remembered?.atEnd ?? true;
    pinnedRef.current = shouldStickEnd;
    setAtBottom(shouldStickEnd);
    setExpandedTurnIds(new Set(remembered?.expandedTurnIds ?? []));
    setExpandedGroupIds(new Set(remembered?.expandedGroupIds ?? []));
    setFindOpen(false);
    setFindQuery("");
    setFindActiveIndex(0);
    setCitationReveal(null);
    clearThreadFindHighlights();
    clearAssistantCitationHighlight();
    return () => {
      readAloudController.stopForPrefix(`${threadId}:`);
      clearThreadFindHighlights();
      clearAssistantCitationHighlight();
    };
  }, [threadId]);

  // 订阅线程数据
  useEffect(() => {
    if (!manageSubscription) return;
    let active = true;
    setLoadError("");
    setInternalSubagentId(null);
    onSubagentViewChange?.(null);
    void openThread(threadId).catch((error: unknown) => {
      if (active) setLoadError(error instanceof Error ? error.message : "无法加载会话");
    });
    return () => {
      active = false;
      void closeThread(threadId);
    };
  }, [threadId, openThread, closeThread, manageSubscription, onSubagentViewChange]);

  useEffect(() => {
    if (state.loaded) setLoadError("");
  }, [state.loaded]);

  // 外部触发打开查找栏（如顶栏搜索按钮）
  const lastFindTriggerRef = useRef(findTrigger);
  useEffect(() => {
    if (!enableFind || findTrigger === lastFindTriggerRef.current) return;
    lastFindTriggerRef.current = findTrigger;
    setFindOpen(true);
    setFindFocusId((value) => value + 1);
  }, [enableFind, findTrigger]);

  // Cmd/Ctrl + F 快捷键打开对话内查找
  useEffect(() => {
    if (!enableFind) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setFindOpen(true);
        setFindFocusId((value) => value + 1);
        return;
      }
      if (event.key === "Escape" && findOpen) {
        event.preventDefault();
        setFindOpen(false);
        clearThreadFindHighlights();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enableFind, findOpen]);

  const blocks = useMemo(
    () => deriveChatTimeline(state.messages, state.activities, state.subagents),
    [state.messages, state.activities, state.subagents],
  );
  const activeTurnId = state.activeTurnId ?? state.live.turnId;
  const hasLive = Boolean(state.live.text || state.live.reasoning);

  const selectedSubagentId =
    controlledSubagentId === undefined ? internalSubagentId : controlledSubagentId;
  const selectedSubagent = selectedSubagentId
    ? state.subagents.find((subagent) => subagent.id === selectedSubagentId)
    : undefined;

  useEffect(() => {
    if (!selectedSubagentId || !state.loaded || selectedSubagent) return;
    setInternalSubagentId(null);
    onSubagentViewChange?.(null);
  }, [onSubagentViewChange, selectedSubagent, selectedSubagentId, state.loaded]);

  // 查找匹配列表
  const findMatches = useMemo(() => {
    if (!findOpen || !findQuery.trim()) return [];
    return findMatchesInTimeline(
      blocks,
      findQuery,
      state.running ? state.live.text : undefined,
      activeTurnId,
    );
  }, [activeTurnId, blocks, findOpen, findQuery, state.live.text, state.running]);

  const normalizedFindIndex =
    findMatches.length > 0
      ? ((findActiveIndex % findMatches.length) + findMatches.length) % findMatches.length
      : 0;
  const activeFindMatch = findMatches[normalizedFindIndex] ?? null;

  // 若激活查找匹配落在折叠回合或工具组中，自动展开以便定位与高亮
  useEffect(() => {
    if (!activeFindMatch) return;
    if (activeFindMatch.turnId) {
      const targetTurnId = activeFindMatch.turnId;
      setExpandedTurnIds((current) =>
        current.has(targetTurnId) ? current : new Set([...current, targetTurnId]),
      );
    }
    if (activeFindMatch.groupId) {
      const targetGroupId = activeFindMatch.groupId;
      setExpandedGroupIds((current) =>
        current.has(targetGroupId) ? current : new Set([...current, targetGroupId]),
      );
    }
  }, [activeFindMatch]);

  const rows = useMemo(
    () =>
      deriveTimelineRows({
        blocks,
        running: state.running,
        activeTurnId,
        activeTurnStartedAt: state.activeTurnStartedAt,
        live: hasLive ? state.live : null,
        expandedTurnIds,
        expandedGroupIds,
        error: state.error,
      }),
    [
      activeTurnId,
      blocks,
      expandedGroupIds,
      expandedTurnIds,
      hasLive,
      state.activeTurnStartedAt,
      state.error,
      state.live,
      state.running,
    ],
  );

  // 跳转到指定回合（来自会话概览点击）
  useEffect(() => {
    if (!revealTurn || !state.loaded) return;
    pinnedRef.current = false;
    setAtBottom(false);
    setExpandedTurnIds((current) => {
      const next = new Set([...current, revealTurn.turnId]);
      rememberTimelinePosition(threadId, {
        atEnd: false,
        expandedTurnIds: [...next],
      });
      return next;
    });
    const timer = window.setTimeout(() => {
      const index = findTurnFirstRowIndex(rows, revealTurn.turnId);
      if (index >= 0) {
        void listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.1 });
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [revealTurn, rows, state.loaded, threadId]);

  // 跨行划词保活 + 当前查找命中行保活
  const selectedRowIds = useSelectedTimelineRowIds(viewportElement);
  const alwaysRenderIndices = useMemo(() => {
    const indices = new Set<number>();
    if (selectedRowIds.length > 0) {
      const selectedSet = new Set(selectedRowIds);
      const first = rows.findIndex((row) => selectedSet.has(row.id));
      let last = -1;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (selectedSet.has(rows[i]!.id)) {
          last = i;
          break;
        }
      }
      if (first >= 0 && last >= first) {
        for (let i = first; i <= last; i += 1) indices.add(i);
      }
    }
    if (activeFindMatch) {
      const matchRowIndex = rows.findIndex((row) => row.id === activeFindMatch.rowId);
      if (matchRowIndex >= 0) indices.add(matchRowIndex);
    }
    if (citationReveal) {
      const targetRowId = `message:${citationReveal.messageId}`;
      const revealRowIndex = rows.findIndex((row) => row.id === targetRowId);
      if (revealRowIndex >= 0) indices.add(revealRowIndex);
    }
    return indices.size > 0 ? [...indices].sort((a, b) => a - b) : undefined;
  }, [activeFindMatch, citationReveal, rows, selectedRowIds]);

  // 查找导航与 CSS Custom Highlight 高亮应用
  useEffect(() => {
    if (!findOpen || !findQuery.trim()) {
      clearThreadFindHighlights();
      return;
    }
    const targetIndex = activeFindMatch
      ? rows.findIndex((row) => row.id === activeFindMatch.rowId)
      : -1;
    if (targetIndex >= 0 && listRef.current) {
      pinnedRef.current = false;
      setAtBottom(false);
      void listRef.current.scrollToIndex({
        index: targetIndex,
        animated: false,
        viewPosition: 0.35,
      });
    }
    const frame = window.requestAnimationFrame(() => {
      const activeRange = applyThreadFindHighlights(viewportElement, findQuery, activeFindMatch);
      if (activeRange && viewportElement) {
        const rangeRect = activeRange.getBoundingClientRect();
        const scrollable = listRef.current?.getScrollableNode();
        if (scrollable) {
          const box = scrollable.getBoundingClientRect();
          if (rangeRect.top < box.top + 56 || rangeRect.bottom > box.bottom - 56) {
            const delta = rangeRect.top - (box.top + box.height * 0.38);
            scrollable.scrollTop = Math.max(0, scrollable.scrollTop + delta);
          }
        }
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeFindMatch, findNavigationId, findOpen, findQuery, rows, viewportElement]);

  // 当列表滚动、流式内容更新或展开变化时同步刷新可见行的高亮
  const refreshFindHighlights = useCallback(() => {
    if (!findOpen || !findQuery.trim()) return;
    applyThreadFindHighlights(viewportElement, findQuery, activeFindMatch);
  }, [activeFindMatch, findOpen, findQuery, viewportElement]);

  const handleListScroll = useCallback(() => {
    const scrollable = listRef.current?.getScrollableNode();
    if (!scrollable) return;
    const distanceToEnd = scrollable.scrollHeight - scrollable.scrollTop - scrollable.clientHeight;
    const nextAtBottom = distanceToEnd < 48;
    pinnedRef.current = nextAtBottom;
    setAtBottom(nextAtBottom);
    rememberTimelinePosition(threadId, {
      atEnd: nextAtBottom,
      scrollOffset: scrollable.scrollTop,
    });
    refreshFindHighlights();
  }, [refreshFindHighlights, threadId]);

  const scrollToBottom = useCallback(() => {
    pinnedRef.current = true;
    setAtBottom(true);
    rememberTimelinePosition(threadId, { atEnd: true });
    void listRef.current?.scrollToEnd({ animated: true });
  }, [threadId]);

  const toggleTurn = useCallback(
    (turnId: string) => {
      const list = listRef.current;
      if (list && !pinnedRef.current) {
        list.anchorVisibleContent({ key: `turn-fold:${turnId}` });
      }
      setExpandedTurnIds((existing) => {
        const next = new Set(existing);
        if (next.has(turnId)) next.delete(turnId);
        else next.add(turnId);
        rememberTimelinePosition(threadId, { expandedTurnIds: [...next] });
        return next;
      });
    },
    [threadId],
  );

  const toggleGroup = useCallback(
    (groupId: string) => {
      const list = listRef.current;
      if (list) {
        list.anchorVisibleContent({ key: `process-header:${groupId}` });
      }
      setExpandedGroupIds((existing) => {
        const next = new Set(existing);
        if (next.has(groupId)) next.delete(groupId);
        else next.add(groupId);
        rememberTimelinePosition(threadId, { expandedGroupIds: [...next] });
        return next;
      });
    },
    [threadId],
  );

  const openSubagent = useCallback(
    (subagentId: string) => {
      if (controlledSubagentId === undefined) setInternalSubagentId(subagentId);
      onSubagentViewChange?.(subagentId);
      window.requestAnimationFrame(() => {
        if (subagentScrollRef.current) subagentScrollRef.current.scrollTop = 0;
      });
    },
    [controlledSubagentId, onSubagentViewChange],
  );

  const leaveSubagent = useCallback(() => {
    if (!selectedSubagent) return;
    const parentId = selectedSubagent.parentAgentId ?? null;
    if (controlledSubagentId === undefined) setInternalSubagentId(parentId);
    onSubagentViewChange?.(parentId);
    if (parentId) {
      window.requestAnimationFrame(() => {
        if (subagentScrollRef.current) subagentScrollRef.current.scrollTop = 0;
      });
    }
  }, [controlledSubagentId, onSubagentViewChange, selectedSubagent]);

  const handleReadSelection = useCallback(
    (selection: AssistantSelectionPayload) => {
      readAloudController.start(`${threadId}:${selection.messageId}`, selection.text, "选中片段");
    },
    [threadId],
  );

  const citationRequestIdRef = useRef(0);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  const handleRevealCitation = useCallback(
    (citation: AssistantCitationData) => {
      const currentRows = rowsRef.current;
      let targetMessageId = citation.messageId;
      let index = targetMessageId
        ? currentRows.findIndex((row) => row.id === `message:${targetMessageId}`)
        : -1;

      // 兼容没有 messageId 的历史引用块：按文本匹配最近的助手消息
      if (index < 0 && citation.text.trim()) {
        for (let i = currentRows.length - 1; i >= 0; i -= 1) {
          const row = currentRows[i]!;
          if (row.kind !== "assistant") continue;
          if (
            findAssistantCitationText(row.message.text, citation) ||
            findAssistantCitationText(stripBasicMarkdown(row.message.text), citation)
          ) {
            targetMessageId = row.message.id;
            index = i;
            break;
          }
        }
      }

      if (!targetMessageId || index < 0) return;
      pinnedRef.current = false;
      setAtBottom(false);
      citationRequestIdRef.current += 1;
      setCitationReveal({
        messageId: targetMessageId,
        citation,
        requestId: citationRequestIdRef.current,
      });
    },
    [],
  );

  // 执行引用跳转与 T3 Code 同款双闪脉冲高亮（不依赖 rows，避免流式输出重置正在播放的闪烁动画）
  useEffect(() => {
    if (!citationReveal || !viewportElement || !listRef.current) return;
    const targetRowId = `message:${citationReveal.messageId}`;
    const targetIndex = rowsRef.current.findIndex((row) => row.id === targetRowId);
    if (targetIndex < 0) return;
    return startAssistantCitationReveal({
      viewport: viewportElement,
      list: listRef.current,
      targetIndex,
      messageId: citationReveal.messageId,
      citation: citationReveal.citation,
      onComplete: () => {
        setCitationReveal((current) =>
          current?.requestId === citationReveal.requestId ? null : current,
        );
      },
    });
  }, [citationReveal, viewportElement]);

  const shouldShowAuthors =
    showAuthors ??
    Boolean(thread?.shared || thread?.access === "readonly" || thread?.access === "collaborate");

  const messageContextValue = useMemo(
    () => ({
      threadId,
      shareToken,
      showAuthors: shouldShowAuthors,
      onOpenImage,
      onOpenHtmlRender,
      onSendMessage,
      onCiteSelection,
      onRevealCitation: handleRevealCitation,
    }),
    [
      handleRevealCitation,
      onCiteSelection,
      onOpenHtmlRender,
      onOpenImage,
      onSendMessage,
      shareToken,
      shouldShowAuthors,
      threadId,
    ],
  );

  const markdownLinkContextValue = useMemo(
    () => ({ onOpenWorkspaceFile }),
    [onOpenWorkspaceFile],
  );

  const renderRow = useCallback(
    ({ item: row }: { item: TimelineRow }) => {
      const isFindHighlightRow = activeFindMatch?.rowId === row.id;
      let content: ReactNode = null;

      switch (row.kind) {
        case "system":
          content = <TimelineSystemDivider icon={Info} label={row.message.text} />;
          break;
        case "user":
          content = (
            <UserMessage
              message={row.message}
              groupedWithPrevious={row.groupedWithPrevious}
              groupedWithNext={row.groupedWithNext}
            />
          );
          break;
        case "working":
          content = (
            <WorkingIndicator startedAt={row.startedAt} activeSubagents={row.activeSubagents} />
          );
          break;
        case "turn-fold": {
          const label =
            row.durationMs !== null ? `已工作 ${formatDuration(row.durationMs)}` : "已完成";
          content = (
            <div className="group/timeline-row border-b border-border/60 pb-2 pe-0.5 pt-1">
              <div className="relative flex items-center gap-1">
                <WorkDisclosure
                  expanded={row.expanded}
                  onToggle={() => toggleTurn(row.turnId)}
                  activeSubagents={row.activeSubagents}
                  label={label}
                />
                <TimelineRowTimestamp at={row.endedAt} className="ms-auto" />
              </div>
            </div>
          );
          break;
        }
        case "process-header":
          content = (
            <ProcessGroupHeaderRow
              entries={row.entries}
              closed={row.closed}
              open={row.expanded}
              continues={row.continues}
              onToggle={() => toggleGroup(row.groupId)}
            />
          );
          break;
        case "process-entries":
          content = (
            <ProcessGroupBodyRow
              entries={row.entries}
              closed={row.closed}
              continues={row.continues}
              onOpenSubagent={openSubagent}
            />
          );
          break;
        case "thinking":
          content = <ThinkingIndicator />;
          break;
        case "html-render":
          content = (
            <HtmlRenderFrame
              threadId={threadId}
              htmlRender={row.htmlRender}
              shareToken={shareToken}
              onOpenInPanel={onOpenHtmlRender}
            />
          );
          break;
        case "mcp-app":
          content = (
            <McpAppFrame
              threadId={threadId}
              activity={row.activity}
              app={row.mcpApp}
              shareToken={shareToken}
              onSendMessage={onSendMessage}
            />
          );
          break;
        case "assistant":
          content = (
            <AssistantMessage
              message={row.message}
              streaming={row.streaming}
              showReasoning={row.showReasoning}
              showMeta={row.showMeta}
              alwaysShowMeta={row.alwaysShowMeta}
            />
          );
          break;
        case "error":
          content = (
            <div role="status">
              <WorkLogRow
                wrapLabel
                icon={<CircleAlert className="size-4 text-destructive" />}
                label={<span className="text-sm font-medium text-error-foreground">执行出错</span>}
              >
                <p className="ms-7.5 whitespace-pre-wrap break-words py-1 text-sm leading-relaxed text-foreground/80">
                  {row.error}
                </p>
              </WorkLogRow>
            </div>
          );
          break;
      }

      return (
        <div className="px-3 sm:px-4">
          <div
            data-timeline-row-id={row.id}
            data-turn-id={"turnId" in row ? row.turnId : undefined}
            className={cn(
              "chat-content-lane min-w-0",
              rowSpacingClassName(row),
              isFindHighlightRow && "rounded-md ring-1 ring-warning/40",
            )}
          >
            {content}
          </div>
        </div>
      );
    },
    [
      activeFindMatch?.rowId,
      onOpenHtmlRender,
      onSendMessage,
      openSubagent,
      shareToken,
      threadId,
      toggleGroup,
      toggleTurn,
    ],
  );

  const listHeader = useMemo(() => <div aria-hidden="true" className="h-5 sm:h-6" />, []);
  const listFooter = useMemo(
    () => <div aria-hidden="true" style={{ height: Math.max(48, bottomInset + 40) }} />,
    [bottomInset],
  );
  const keyExtractor = useCallback((item: TimelineRow) => item.id, []);

  if (loadError && !state.loaded) {
    return (
      <div className="flex h-full items-center justify-center px-6">
        <div className="max-w-md text-center text-[13px] leading-5 text-destructive">{loadError}</div>
      </div>
    );
  }

  if (!state.loaded) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        <Loader2 className="size-5 animate-spin" />
      </div>
    );
  }

  const isEmpty = !selectedSubagent && rows.length === 0;
  const restoredAtEnd = initialRemembered?.atEnd ?? true;
  const restoredOffset = !restoredAtEnd ? (initialRemembered?.scrollOffset ?? 0) : undefined;
  const canReadAloud = readAloudController.getSnapshot().supported;

  return (
    <MessageContext.Provider value={messageContextValue}>
      <MarkdownLinkContext.Provider value={markdownLinkContextValue}>
        <div ref={setViewportElement} className="relative h-full min-h-0">
          {enableFind && !selectedSubagent && (
            <ThreadFindBar
              open={findOpen}
              query={findQuery}
              matchCount={findMatches.length}
              activeIndex={normalizedFindIndex}
              focusRequestId={findFocusId}
              onQueryChange={(value) => {
                setFindQuery(value);
                setFindActiveIndex(0);
                setFindNavigationId((id) => id + 1);
              }}
              onStep={(delta) => {
                if (findMatches.length === 0) return;
                setFindActiveIndex(
                  (current) => (current + delta + findMatches.length) % findMatches.length,
                );
                setFindNavigationId((id) => id + 1);
              }}
              onClose={() => {
                setFindOpen(false);
                clearThreadFindHighlights();
              }}
            />
          )}

          {!selectedSubagent && !isEmpty && (
            <AssistantSelectionToolbar
              viewport={viewportElement}
              onCite={onCiteSelection}
              onAskInSideChat={onAskInSideChat}
              onReadFromHere={canReadAloud ? handleReadSelection : undefined}
            />
          )}

          {selectedSubagent ? (
            <div
              ref={subagentScrollRef}
              className="h-full min-h-0 overflow-y-auto overflow-x-hidden overscroll-y-contain md:[scrollbar-gutter:stable]"
            >
              <div
                className="min-h-full px-3 pt-5 sm:px-4 sm:pt-6"
                style={{ paddingBottom: Math.max(48, bottomInset + 40) }}
              >
                <div className="chat-content-lane flex min-h-full flex-col">
                  <SubagentDetail
                    subagent={selectedSubagent}
                    allSubagents={state.subagents}
                    onOpenSubagent={openSubagent}
                    onBack={leaveSubagent}
                  />
                </div>
              </div>
            </div>
          ) : isEmpty ? (
            <div
              className="flex h-full min-h-0 items-center justify-center px-4"
              style={{ paddingBottom: Math.max(24, bottomInset) }}
            >
              <div className="flex max-w-xs flex-col items-center gap-2 text-center">
                <span className="flex size-9 items-center justify-center rounded-xl border border-border/70 bg-muted/60 text-muted-foreground">
                  <MessageSquare className="size-4" strokeWidth={1.75} />
                </span>
                <div className="text-sm font-medium text-foreground">暂无消息</div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  发送一条消息以开始对话。
                </p>
              </div>
            </div>
          ) : (
            <LegendList<TimelineRow>
              key={threadId}
              ref={listRef}
              data={rows}
              keyExtractor={keyExtractor}
              getItemType={getRowItemType}
              renderItem={renderRow}
              estimatedItemSize={96}
              initialScrollAtEnd={restoredAtEnd}
              initialScrollOffset={restoredOffset}
              maintainScrollAtEnd={atBottom && !findOpen ? MAINTAIN_SCROLL_AT_END : false}
              maintainScrollAtEndThreshold={0.15}
              maintainVisibleContentPosition={!findOpen}
              alwaysRender={alwaysRenderIndices ? { indices: alwaysRenderIndices } : undefined}
              showsHorizontalScrollIndicator={false}
              onScroll={handleListScroll}
              ListHeaderComponent={listHeader}
              ListFooterComponent={listFooter}
              className="topbar-scroll-fade h-full min-h-0 overflow-x-hidden overscroll-y-contain md:[scrollbar-gutter:stable]"
            />
          )}

          {!selectedSubagent && !isEmpty && !atBottom && (
            <div
              className="pointer-events-none absolute inset-x-0 z-30 flex justify-center px-3 py-1.5"
              style={{ bottom: Math.max(12, bottomInset + 6) }}
            >
              <button
                type="button"
                aria-label="回到底部"
                title="回到底部"
                onPointerDown={(event) => event.preventDefault()}
                className="pointer-events-auto inline-flex h-7 items-center gap-1 rounded-full border border-border/80 bg-popover/85 px-2.5 text-xs font-medium text-foreground shadow-sm backdrop-blur-md transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
                onClick={scrollToBottom}
              >
                <ChevronDown className="size-3.5 text-muted-foreground" />
                <span>回到底部</span>
                {state.running && (
                  <span className="text-muted-foreground">
                    <span aria-hidden="true">· </span>正在工作
                  </span>
                )}
              </button>
            </div>
          )}
        </div>
      </MarkdownLinkContext.Provider>
    </MessageContext.Provider>
  );
}
