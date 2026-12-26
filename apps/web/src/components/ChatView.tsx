import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import type { ImagePreviewTarget } from "../lib/imagePreview";
import { useApp, useThreadState } from "../lib/store";
import { deriveChatTimeline } from "../lib/chatTimeline";
import type { HtmlRenderPreviewTarget } from "./HtmlRenderFrame";
import { MarkdownLinkContext } from "./Markdown";
import { MessageContext } from "./chat/MessageContext";
import { AssistantMessage } from "./chat/MessageBlocks";
import { WorkingIndicator } from "./chat/ProcessGroup";
import { ChatTurn } from "./chat/ChatTurn";
import { SubagentDetail } from "./chat/SubagentDetail";

export function ChatView({
  threadId,
  bottomInset = 0,
  shareToken,
  manageSubscription = true,
  showAuthors,
  selectedSubagentId: controlledSubagentId,
  onSubagentViewChange,
  onOpenImage,
  onOpenHtmlRender,
  onOpenWorkspaceFile,
  onSendMessage,
  revealTurn,
}: {
  threadId: string;
  bottomInset?: number;
  shareToken?: string;
  manageSubscription?: boolean;
  showAuthors?: boolean;
  selectedSubagentId?: string | null;
  onSubagentViewChange?: (subagentId: string | null) => void;
  onOpenImage?: (image: ImagePreviewTarget) => void;
  onOpenHtmlRender?: (target: HtmlRenderPreviewTarget) => void;
  onOpenWorkspaceFile?: (filePath: string, line?: number) => void;
  onSendMessage?: (text: string) => Promise<void>;
  revealTurn?: { turnId: string; requestId: number } | null;
}) {
  const state = useThreadState(threadId);
  const openThread = useApp((appState) => appState.openThread);
  const closeThread = useApp((appState) => appState.closeThread);
  const thread = useApp((appState) =>
    appState.threads.find((candidate) => candidate.id === threadId),
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [internalSubagentId, setInternalSubagentId] = useState<string | null>(null);
  const [expandedTurnIds, setExpandedTurnIds] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (!revealTurn || !state.loaded) return;
    let frame = 0;
    const timer = window.setTimeout(() => {
      pinnedRef.current = false;
      setExpandedTurnIds((current) => new Set([...current, revealTurn.turnId]));
      frame = window.requestAnimationFrame(() => {
        const target = scrollRef.current?.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(revealTurn.turnId)}"]`);
        target?.scrollIntoView({ block: "start", behavior: "smooth" });
        setAtBottom(false);
      });
    }, 60);
    return () => { window.clearTimeout(timer); window.cancelAnimationFrame(frame); };
  }, [revealTurn, state.loaded]);

  useEffect(() => {
    if (!manageSubscription) return;
    let active = true;
    pinnedRef.current = true;
    setAtBottom(true);
    setLoadError("");
    setInternalSubagentId(null);
    onSubagentViewChange?.(null);
    setExpandedTurnIds(new Set());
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

  const blocks = useMemo(
    () => deriveChatTimeline(state.messages, state.activities, state.subagents),
    [state.messages, state.activities, state.subagents],
  );
  const selectedSubagentId = controlledSubagentId === undefined
    ? internalSubagentId
    : controlledSubagentId;
  const selectedSubagent = selectedSubagentId
    ? state.subagents.find((subagent) => subagent.id === selectedSubagentId)
    : undefined;

  useEffect(() => {
    if (!selectedSubagentId || !state.loaded || selectedSubagent) return;
    setInternalSubagentId(null);
    onSubagentViewChange?.(null);
  }, [onSubagentViewChange, selectedSubagent, selectedSubagentId, state.loaded]);

  const activeTurnId = state.activeTurnId ?? state.live.turnId;
  const hasLive = Boolean(state.live.text || state.live.reasoning);
  const hasActiveTurnBlock = blocks.some(
    (block) => block.kind === "turn" && state.running && block.turnId === activeTurnId,
  );

  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !pinnedRef.current) return;
    const frame = window.requestAnimationFrame(() => {
      element.scrollTop = element.scrollHeight;
      setAtBottom(true);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [blocks, state.live.text, state.live.reasoning, state.running, bottomInset]);

  const onScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    const nextAtBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
    pinnedRef.current = nextAtBottom;
    setAtBottom(nextAtBottom);
  };

  const scrollToBottom = () => {
    const element = scrollRef.current;
    if (!element) return;
    pinnedRef.current = true;
    setAtBottom(true);
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
  };

  const toggleTurn = useCallback((turnId: string) => {
    setExpandedTurnIds((existing) => {
      const next = new Set(existing);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  }, []);

  const openSubagent = useCallback((subagentId: string) => {
    if (controlledSubagentId === undefined) setInternalSubagentId(subagentId);
    onSubagentViewChange?.(subagentId);
    pinnedRef.current = false;
    window.requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
    });
  }, [controlledSubagentId, onSubagentViewChange]);

  const leaveSubagent = useCallback(() => {
    if (!selectedSubagent) return;
    const previousId = selectedSubagent.id;
    const parentId = selectedSubagent.parentAgentId ?? null;
    if (controlledSubagentId === undefined) setInternalSubagentId(parentId);
    onSubagentViewChange?.(parentId);
    window.requestAnimationFrame(() => {
      const element = scrollRef.current;
      if (!element) return;
      if (parentId) {
        element.scrollTop = 0;
        return;
      }
      const task = element.querySelector<HTMLElement>(
        `[data-subagent-id="${CSS.escape(previousId)}"]`,
      );
      task?.scrollIntoView({ block: "center" });
    });
  }, [controlledSubagentId, onSubagentViewChange, selectedSubagent]);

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
    }),
    [onOpenHtmlRender, onOpenImage, onSendMessage, shareToken, shouldShowAuthors, threadId],
  );

  const markdownLinkContextValue = useMemo(
    () => ({ onOpenWorkspaceFile }),
    [onOpenWorkspaceFile],
  );

  if (loadError && !state.loaded) {
    return (
      <div className="flex h-full items-center justify-center px-6">
        <div className="max-w-md text-center text-[13px] leading-5 text-destructive">{loadError}</div>
      </div>
    );
  }

  if (!state.loaded) {
    return (
      <div className="flex h-full items-center justify-center text-label-caption">
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    );
  }

  return (
    <MessageContext.Provider value={messageContextValue}>
      <MarkdownLinkContext.Provider value={markdownLinkContextValue}>
      <div className="relative h-full">
        <div
          ref={scrollRef}
          onScroll={onScroll}
          onWheel={(event) => {
            if (event.deltaY < 0) pinnedRef.current = false;
          }}
          className="h-full min-h-0 overflow-y-auto overflow-x-hidden overscroll-y-contain md:[scrollbar-gutter:stable]"
        >
          <div
            className="mx-auto flex min-h-full w-full max-w-[var(--chat-content-max-width)] flex-col gap-5 px-3 pt-4 sm:px-4 sm:pt-5"
            style={{ paddingBottom: Math.max(48, bottomInset + 44) }}
          >
            {selectedSubagent ? (
              <SubagentDetail
                subagent={selectedSubagent}
                allSubagents={state.subagents}
                onOpenSubagent={openSubagent}
                onBack={leaveSubagent}
              />
            ) : (
              <>
                {blocks.length === 0 && !hasLive && !state.running && (
                  <div className="flex flex-1 items-center justify-center py-16 text-[13px] text-label-caption">
                    新会话
                  </div>
                )}

                {blocks.map((block) => {
                  if (block.kind === "system") {
                    return (
                      <div key={block.id} className="flex items-center gap-3 py-1 text-xs text-muted-foreground">
                        <span aria-hidden="true" className="h-px flex-1 bg-border" />
                        <span className="shrink-0">{block.message.text}</span>
                        <span aria-hidden="true" className="h-px flex-1 bg-border" />
                      </div>
                    );
                  }

                  const running = state.running && block.turnId === activeTurnId;
                  return (
                    <ChatTurn
                      key={block.id}
                      turnId={block.turnId}
                      entries={block.entries}
                      expanded={expandedTurnIds.has(block.turnId)}
                      onToggleTurn={toggleTurn}
                      onOpenSubagent={openSubagent}
                      running={running}
                      live={running ? state.live : null}
                      startedAt={running ? state.activeTurnStartedAt : null}
                    />
                  );
                })}

                {state.running && !hasActiveTurnBlock && (
                  <section className="flex flex-col gap-4">
                    {hasLive && (
                      <AssistantMessage
                        streaming
                        showMeta={false}
                        message={{
                          id: "live-assistant-message",
                          role: "assistant",
                          text: state.live.text,
                          reasoning: state.live.reasoning,
                          streaming: true,
                          turnId: activeTurnId ?? "live",
                          createdAt: state.activeTurnStartedAt ?? 0,
                        }}
                      />
                    )}
                    <WorkingIndicator startedAt={state.activeTurnStartedAt} />
                  </section>
                )}

                {state.error && (
                  <div role="status" className="flex items-start gap-2 text-[13px] leading-5">
                    <span aria-hidden="true" className="mt-[5px] size-2.5 shrink-0 rounded-full bg-destructive" />
                    <div className="min-w-0 [overflow-wrap:anywhere]">
                      <span className="mr-1.5 font-semibold text-destructive">出错了</span>
                      <span className="text-label-2">{state.error}</span>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {!selectedSubagent && !atBottom && (
          <div
            className="pointer-events-none absolute inset-x-0 z-30 flex justify-center px-3"
            style={{ bottom: Math.max(12, bottomInset + 6) }}
          >
            <button
              type="button"
              aria-label="回到最新消息"
              title="回到最新消息"
              onPointerDown={(event) => event.preventDefault()}
              className="pointer-events-auto inline-flex h-7 items-center gap-1 rounded-full border border-border bg-popover/90 px-2.5 text-xs font-medium text-foreground shadow-sm backdrop-blur-md transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
              onClick={scrollToBottom}
            >
              <ChevronDown className="size-3.5 text-muted-foreground" />
              <span>回到底部</span>
            </button>
          </div>
        )}
      </div>
      </MarkdownLinkContext.Provider>
    </MessageContext.Provider>
  );
}
