import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Loader2,
  Terminal,
} from "lucide-react";
import type {
  BotDispatchedTaskRef,
  BotMemoryStats,
  BotModelOption,
} from "../../lib/botClient";
import { Markdown } from "../Markdown";
import { cn } from "../../lib/utils";
import { BotAvatar } from "./BotAvatar";
import type { BotUiPrefs } from "./BotPersonaPanel";
import {
  ActivityCaption,
  CompactedDivider,
  DispatchedTaskPills,
  QuickReplyChoices,
  ReasoningLine,
} from "./BotMessageWidgets";
import {
  BOT_NAME,
  STARTER_PROMPTS,
  describeLiveActivity,
  formatTimestampLabel,
  timeFormatter,
  type BotMessageRow,
  type LiveToolActivity,
  type ReadingPillState,
} from "./botUtils";

export interface BotMessageListProps {
  loading: boolean;
  isAdmin: boolean;
  models: readonly BotModelOption[];
  messageRows: readonly BotMessageRow[];
  hasStructuredMemory: boolean;
  memoryStats: BotMemoryStats;
  showTopCompactedDivider: boolean;
  uiPrefs: BotUiPrefs;
  dispatchedCardThreadIds: ReadonlySet<string>;
  latestTaskStatusByThreadId: ReadonlyMap<string, BotDispatchedTaskRef["status"]>;
  lastMessageIsNormalAssistant: boolean;
  streaming: boolean;
  streamingContent: string;
  streamingReasoning: string;
  liveTools: readonly LiveToolActivity[];
  pendingLiveTasks: readonly BotDispatchedTaskRef[];
  scrollSignal: number;
  clearReadingSignal: number;
  onOpenMemory: () => void;
  onSendQuickText: (text: string) => void;
}

export function BotMessageList({
  loading,
  isAdmin,
  models,
  messageRows,
  hasStructuredMemory,
  memoryStats,
  showTopCompactedDivider,
  uiPrefs,
  dispatchedCardThreadIds,
  latestTaskStatusByThreadId,
  lastMessageIsNormalAssistant,
  streaming,
  streamingContent,
  streamingReasoning,
  liveTools,
  pendingLiveTasks,
  scrollSignal,
  clearReadingSignal,
  onOpenMemory,
  onSendQuickText,
}: BotMessageListProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const readingRafRef = useRef<number>(0);

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [readingPill, setReadingPill] = useState<ReadingPillState | null>(null);
  const [readingMenuOpen, setReadingMenuOpen] = useState(false);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    stickToBottomRef.current = true;
    setShowScrollBottom(false);
  }, []);

  useEffect(() => {
    if (scrollSignal > 0) {
      stickToBottomRef.current = true;
      scrollToBottom("auto");
    }
  }, [scrollSignal, scrollToBottom]);

  useEffect(() => {
    if (clearReadingSignal > 0) {
      setReadingPill(null);
      setReadingMenuOpen(false);
    }
  }, [clearReadingSignal]);

  useEffect(() => {
    if (stickToBottomRef.current) {
      scrollToBottom("auto");
    }
  }, [
    messageRows,
    streamingContent,
    streamingReasoning,
    liveTools,
    pendingLiveTasks,
    scrollToBottom,
  ]);

  const computeReadingPill = useCallback(() => {
    const container = scrollRef.current;
    if (!container || streaming) {
      setReadingPill(null);
      setReadingMenuOpen(false);
      return;
    }
    const cRect = container.getBoundingClientRect();
    const isDesktop = window.matchMedia("(min-width: 768px)").matches;
    const topOffset = isDesktop ? 68 : 16;
    const visibleTop = cRect.top + topOffset;
    const visibleHeight = Math.max(160, cRect.height - 140);
    const nodes = container.querySelectorAll<HTMLElement>("[data-bot-assistant-msg]");

    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const node = nodes[i]!;
      const rect = node.getBoundingClientRect();
      if (rect.height <= visibleHeight) continue;
      if (rect.top >= visibleTop - 12) continue;
      if (rect.bottom <= visibleTop + 96) continue;

      const messageId = node.dataset.botAssistantMsg ?? "";
      const headingEls = Array.from(node.querySelectorAll<HTMLElement>("h1, h2, h3, h4")).filter(
        (h) => !h.closest("blockquote, table, details") && Boolean(h.textContent?.trim()),
      );
      const headings = headingEls.map((h, idx) => ({
        id: `${messageId}-h-${idx}`,
        text: h.textContent!.trim(),
        level: Number(h.tagName.slice(1)) || 2,
      }));
      let activeIdx = -1;
      for (let hIdx = 0; hIdx < headingEls.length; hIdx += 1) {
        if (headingEls[hIdx]!.getBoundingClientRect().top <= visibleTop + 32) {
          activeIdx = hIdx;
        }
      }
      setReadingPill((prev) => {
        if (
          prev &&
          prev.messageId === messageId &&
          prev.activeHeadingIndex === activeIdx &&
          prev.headings.length === headings.length
        ) {
          return prev;
        }
        return { messageId, activeHeadingIndex: activeIdx, headings };
      });
      return;
    }
    setReadingPill(null);
    setReadingMenuOpen(false);
  }, [streaming]);

  const scrollToReadingTarget = useCallback((messageId: string, headingIndex?: number) => {
    const container = scrollRef.current;
    if (!container) return;
    const msgEl = container.querySelector<HTMLElement>(
      `[data-bot-assistant-msg="${CSS.escape(messageId)}"]`,
    );
    if (!msgEl) return;
    let targetEl: HTMLElement = msgEl;
    if (typeof headingIndex === "number" && headingIndex >= 0) {
      const headingEls = Array.from(msgEl.querySelectorAll<HTMLElement>("h1, h2, h3, h4")).filter(
        (h) => !h.closest("blockquote, table, details") && Boolean(h.textContent?.trim()),
      );
      if (headingEls[headingIndex]) targetEl = headingEls[headingIndex]!;
    }
    const cRect = container.getBoundingClientRect();
    const tRect = targetEl.getBoundingClientRect();
    const isDesktop = window.matchMedia("(min-width: 768px)").matches;
    const nextTop = container.scrollTop + (tRect.top - cRect.top) - (isDesktop ? 76 : 20);
    container.scrollTo({ top: Math.max(0, nextTop), behavior: "smooth" });
    setReadingMenuOpen(false);
  }, []);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distance < 72;
    stickToBottomRef.current = atBottom;
    setShowScrollBottom(!atBottom);
    if (!readingRafRef.current) {
      readingRafRef.current = window.requestAnimationFrame(() => {
        readingRafRef.current = 0;
        computeReadingPill();
      });
    }
  };

  useEffect(() => {
    return () => {
      if (readingRafRef.current) window.cancelAnimationFrame(readingRafRef.current);
    };
  }, []);

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((current) => (current === id ? null : current));
      }, 1500);
    } catch {
      // ignore clipboard denial
    }
  };

  return (
    <>
      {/* 长回复阅读胶囊（仅滚到长回复中间时出现，平时完全隐身） */}
      {readingPill && (
        <div className="pointer-events-none absolute inset-x-0 top-2 z-20 px-3 sm:px-6 md:top-[64px]">
          <div className="mx-auto flex w-full max-w-[748px] items-start">
            <div className="pointer-events-auto relative">
              <div className="dsb-pill inline-flex h-[28px] max-w-[min(340px,calc(100vw-32px))] items-center overflow-hidden rounded-full text-[12px] text-[var(--bt-ink-2)] shadow-sm">
                <button
                  type="button"
                  title="回到这条回复开头"
                  aria-label="回到这条回复开头"
                  onClick={() => scrollToReadingTarget(readingPill.messageId)}
                  className={cn(
                    "inline-flex h-full items-center gap-1 transition-colors hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink)]",
                    readingPill.headings.length >= 2 ? "px-2" : "px-2.5",
                  )}
                >
                  <ArrowUp className="size-3.5 shrink-0" strokeWidth={1.75} />
                  {readingPill.headings.length < 2 && <span>回到回复开头</span>}
                </button>

                {readingPill.headings.length >= 2 && (
                  <>
                    <span className="h-3.5 w-px bg-[var(--bt-line-2)]" />
                    <button
                      type="button"
                      aria-expanded={readingMenuOpen}
                      onClick={() => setReadingMenuOpen((v) => !v)}
                      className="inline-flex h-full min-w-0 items-center gap-1 pr-2.5 pl-2 transition-colors hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink)]"
                    >
                      <span className="truncate">
                        {readingPill.activeHeadingIndex >= 0
                          ? readingPill.headings[readingPill.activeHeadingIndex]?.text
                          : "目录"}
                      </span>
                      <ChevronDown className="size-3 shrink-0" strokeWidth={1.75} />
                    </button>
                  </>
                )}
              </div>

              {readingMenuOpen && readingPill.headings.length >= 2 && (
                <div className="dsb-detail-card absolute top-[34px] left-0 z-30 max-h-[260px] w-[min(300px,calc(100vw-32px))] overflow-y-auto p-1 shadow-lg">
                  {(() => {
                    const minLevel = Math.min(...readingPill.headings.map((h) => h.level));
                    return readingPill.headings.map((h, hIdx) => {
                      const indent = Math.min(2, Math.max(0, h.level - minLevel));
                      const active = hIdx === readingPill.activeHeadingIndex;
                      return (
                        <button
                          key={h.id}
                          type="button"
                          onClick={() => scrollToReadingTarget(readingPill.messageId, hIdx)}
                          style={{ paddingLeft: `${10 + indent * 12}px` }}
                          className={cn(
                            "block w-full truncate rounded-lg py-1.5 pr-2.5 text-left text-[12px] transition-colors hover:bg-[var(--bt-hover)]",
                            active
                              ? "font-medium text-[var(--bt-accent-fg)]"
                              : "text-[var(--bt-ink-2)] hover:text-[var(--bt-ink)]",
                          )}
                        >
                          {h.text}
                        </button>
                      );
                    });
                  })()}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 连续单流消息列表 */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-3 pt-3 pb-32 sm:px-6 md:pt-[68px]"
      >
        <div className="mx-auto flex w-full min-w-0 max-w-[748px] flex-col">
          {loading ? (
            <div className="flex items-center justify-center py-28 text-[13px] text-[var(--bt-ink-3)]">
              <Loader2 className="mr-2 size-4 animate-spin" />
              <span>正在加载对话…</span>
            </div>
          ) : (
            <>
              {/* 长期记忆快捷入口（仅在有结构化记忆/归档时展示） */}
              {hasStructuredMemory && (
                <div className="mb-2 flex justify-center py-1">
                  <button
                    type="button"
                    onClick={onOpenMemory}
                    className="inline-flex max-w-full items-center gap-1.5 rounded-full px-3 py-1 text-[12px] text-[var(--bt-ink-3)] transition-colors hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink-2)]"
                  >
                    <BookOpen
                      className="size-3.5 shrink-0 text-[var(--bt-accent-fg)]"
                      strokeWidth={1.75}
                    />
                    <span className="truncate">
                      {memoryStats.activeCount > 0
                        ? `已沉淀 ${memoryStats.activeCount} 条长期记忆${memoryStats.episodeCount > 0 ? ` · ${memoryStats.episodeCount} 段历史归档` : ""}`
                        : `已归档 ${memoryStats.episodeCount} 段历史对话`}
                    </span>
                    <ChevronRight className="size-3 shrink-0" strokeWidth={1.75} />
                  </button>
                </div>
              )}

              {showTopCompactedDivider && <CompactedDivider onOpenMemory={onOpenMemory} />}

              {/* 空流时展示简洁的 IM 双气泡开场 */}
              {messageRows.length === 0 && !streaming && (
                <div className="flex w-full min-w-0 flex-col gap-3">
                  <div className="py-1 text-center text-[12px] text-[var(--bt-ink-3)]">
                    {formatTimestampLabel(Date.now())}
                  </div>

                  <div className="flex w-full min-w-0 flex-col items-start gap-1">
                    <div className="dsb-bot-bubble dsb-bot-bubble-top max-w-[82%]">
                      嗨，有啥事直接说就行。
                    </div>
                    <div className="dsb-bot-bubble dsb-bot-bubble-bot max-w-[82%]">
                      搜资料、翻你之前的 Coding Agent 记录、定提醒，或者直接派后台改代码都找我。
                    </div>

                    {models.length === 0 ? (
                      <div className="dsb-detail-card mt-2 px-3.5 py-2.5 text-[13px] text-[var(--bt-ink-2)]">
                        尚未配置可用模型。
                        {isAdmin ? (
                          <>
                            请前往{" "}
                            <Link
                              to="/settings/providers"
                              className="font-medium text-[var(--bt-accent-fg)] underline underline-offset-2"
                            >
                              设置 → 模型
                            </Link>{" "}
                            添加模型。
                          </>
                        ) : (
                          "请联系管理员在「设置 → 模型」中添加模型。"
                        )}
                      </div>
                    ) : (
                      <div className="mt-2 flex w-full min-w-0 flex-wrap gap-1.5">
                        {STARTER_PROMPTS.map((prompt) => (
                          <button
                            key={prompt}
                            type="button"
                            onClick={() => onSendQuickText(prompt)}
                            className="dsb-choice-chip max-w-full rounded-full px-3 py-1.5 text-left text-[12.5px] text-[var(--bt-ink-2)]"
                          >
                            {prompt}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* 历史消息流 */}
              {messageRows.map(
                (
                  {
                    msg,
                    showTime,
                    groupedWithPrev,
                    groupedWithNext,
                    isLastMessage,
                    showCompactedDividerAfter,
                  },
                  idx,
                ) => {
                  const bubbleRadiusClass =
                    groupedWithPrev && groupedWithNext
                      ? "dsb-bot-bubble-mid"
                      : groupedWithPrev
                        ? "dsb-bot-bubble-bot"
                        : groupedWithNext
                          ? "dsb-bot-bubble-top"
                          : "";

                  return (
                    <div
                      key={msg.id}
                      className={cn(
                        "flex w-full min-w-0 flex-col gap-2",
                        idx === 0 ? "" : groupedWithPrev ? "mt-1" : "mt-3",
                      )}
                    >
                      {showTime && (
                        <div className="pt-2 pb-0.5 text-center text-[12px] text-[var(--bt-ink-3)] tabular-nums">
                          {formatTimestampLabel(msg.createdAt)}
                        </div>
                      )}

                      {msg.role === "user" ? (
                        <div className="flex w-full min-w-0 justify-end">
                          <div
                            style={{ maxWidth: `min(92%, ${uiPrefs.bubbleWidth}%)` }}
                            className="dsb-user-bubble min-w-0 max-w-full whitespace-pre-wrap"
                          >
                            {msg.content}
                          </div>
                        </div>
                      ) : (
                        <div className="group flex w-full min-w-0 flex-col items-start">
                          {/* 定时任务 / 任务派发 / 任务回调来源标签 */}
                          {msg.meta?.kind === "cron" && msg.meta.cron && (
                            <div className="mb-1 inline-flex max-w-full items-center gap-1.5 text-[12px] text-[var(--bt-ink-3)]">
                              <Clock
                                className="size-3.5 shrink-0 text-[var(--bt-accent-fg)]"
                                strokeWidth={1.75}
                              />
                              <span className="truncate">定时推送 · {msg.meta.cron.jobName}</span>
                            </div>
                          )}
                          {msg.meta?.kind === "task_dispatched" && (
                            <div className="mb-1 inline-flex items-center gap-1.5 text-[12px] text-[var(--bt-ink-3)]">
                              <Terminal
                                className="size-3.5 shrink-0 text-[var(--bt-accent-fg)]"
                                strokeWidth={1.75}
                              />
                              <span>已提交 Coding Agent 任务</span>
                            </div>
                          )}
                          {msg.meta?.kind === "task_result" && (
                            <div className="mb-1 inline-flex items-center gap-1.5 text-[12px] text-[var(--bt-ink-3)]">
                              <Terminal
                                className="size-3.5 shrink-0 text-[var(--bt-accent-fg)]"
                                strokeWidth={1.75}
                              />
                              <span>Coding Agent 任务回传</span>
                            </div>
                          )}

                          {msg.meta?.kind === "task_dispatched" &&
                          msg.meta.tasks &&
                          msg.meta.tasks.length > 0 ? (
                            <DispatchedTaskPills
                              tasks={msg.meta.tasks}
                              statusOverrides={latestTaskStatusByThreadId}
                              className="mt-0"
                            />
                          ) : (
                            <>
                              {uiPrefs.layout === "flat" && !groupedWithPrev && (
                                <div className="mb-1 flex items-center gap-1.5 text-[12px] text-[var(--bt-ink-3)]">
                                  <BotAvatar size={18} />
                                  <span className="font-medium text-[var(--bt-ink)]">
                                    {BOT_NAME}
                                  </span>
                                  <span className="tabular-nums">
                                    {timeFormatter.format(new Date(msg.createdAt))}
                                  </span>
                                </div>
                              )}
                              {msg.meta?.tools && msg.meta.tools.length > 0 && (
                                <ActivityCaption tools={msg.meta.tools} />
                              )}
                              {uiPrefs.showReasoning && msg.reasoning && (
                                <ReasoningLine text={msg.reasoning} />
                              )}

                              {uiPrefs.layout === "flat" ? (
                                <div
                                  data-bot-assistant-msg={msg.id}
                                  style={{ maxWidth: `min(100%, ${uiPrefs.flatWidth}%)` }}
                                  className="dsb-flat-message relative w-full min-w-0 max-w-full overflow-x-hidden text-[14.5px] leading-[1.68] text-[var(--bt-ink)]"
                                >
                                  <Markdown>{msg.content}</Markdown>
                                  <button
                                    type="button"
                                    aria-label="复制回复"
                                    title="复制回复"
                                    onClick={() => void handleCopy(msg.id, msg.content)}
                                    className="absolute top-0 right-0 inline-flex size-7 items-center justify-center rounded-full bg-[var(--bt-bg)]/90 text-[var(--bt-ink-3)] opacity-0 transition-opacity group-hover:opacity-100 hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink)] focus:opacity-100"
                                  >
                                    {copiedId === msg.id ? (
                                      <Check
                                        className="size-3.5 text-[var(--bt-accent-fg)]"
                                        strokeWidth={2}
                                      />
                                    ) : (
                                      <Copy className="size-3.5" strokeWidth={1.75} />
                                    )}
                                  </button>
                                </div>
                              ) : (
                                <div
                                  data-bot-assistant-msg={msg.id}
                                  style={{ maxWidth: `min(100%, ${uiPrefs.bubbleWidth}%)` }}
                                  className="flex min-w-0 max-w-full items-end gap-1.5"
                                >
                                  <div
                                    className={cn(
                                      "dsb-bot-bubble min-w-0 max-w-full overflow-x-hidden",
                                      bubbleRadiusClass,
                                    )}
                                  >
                                    <Markdown>{msg.content}</Markdown>
                                  </div>
                                  <button
                                    type="button"
                                    aria-label="复制回复"
                                    title="复制回复"
                                    onClick={() => void handleCopy(msg.id, msg.content)}
                                    className="mb-1 inline-flex size-7 shrink-0 items-center justify-center rounded-full text-[var(--bt-ink-3)] opacity-0 transition-opacity group-hover:opacity-100 hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink)] focus:opacity-100"
                                  >
                                    {copiedId === msg.id ? (
                                      <Check
                                        className="size-3.5 text-[var(--bt-accent-fg)]"
                                        strokeWidth={2}
                                      />
                                    ) : (
                                      <Copy className="size-3.5" strokeWidth={1.75} />
                                    )}
                                  </button>
                                </div>
                              )}

                              {(() => {
                                const rawTasks = msg.meta?.tasks ?? [];
                                const visibleTasks =
                                  msg.meta?.kind === "task_result"
                                    ? rawTasks
                                    : rawTasks.filter(
                                        (t) => !dispatchedCardThreadIds.has(t.threadId),
                                      );
                                return visibleTasks.length > 0 ? (
                                  <DispatchedTaskPills
                                    tasks={visibleTasks}
                                    statusOverrides={latestTaskStatusByThreadId}
                                  />
                                ) : null;
                              })()}
                            </>
                          )}

                          {isLastMessage &&
                            !streaming &&
                            msg.meta?.choices &&
                            msg.meta.choices.length > 0 && (
                              <QuickReplyChoices
                                choices={msg.meta.choices}
                                disabled={streaming}
                                onSelect={(choice) => onSendQuickText(choice.value)}
                              />
                            )}
                        </div>
                      )}

                      {showCompactedDividerAfter && (
                        <CompactedDivider onOpenMemory={onOpenMemory} />
                      )}
                    </div>
                  );
                },
              )}

              {/* 正在流式生成的回复 */}
              {streaming && (
                <div
                  className={cn(
                    "flex w-full min-w-0 flex-col items-start",
                    lastMessageIsNormalAssistant ? "mt-1" : "mt-3",
                  )}
                >
                  {liveTools.length > 0 &&
                    (!streamingContent || liveTools.some((t) => t.status === "running")) && (
                      <div className="mb-1.5 inline-flex max-w-full items-center gap-1.5 text-[12.5px] leading-5 text-[var(--bt-ink-3)]">
                        <Loader2 className="size-3.5 shrink-0 animate-spin text-[var(--bt-accent-fg)]" />
                        <span className="min-w-0 break-words">
                          {describeLiveActivity(liveTools)}
                        </span>
                      </div>
                    )}
                  {uiPrefs.showReasoning && streamingReasoning && (
                    <ReasoningLine text={streamingReasoning} streaming />
                  )}
                  {!uiPrefs.showReasoning &&
                    streamingReasoning &&
                    !streamingContent &&
                    liveTools.length === 0 && (
                      <div className="mb-1.5 inline-flex items-center gap-1.5 text-[12.5px] leading-5 text-[var(--bt-ink-3)]">
                        <Loader2 className="size-3.5 animate-spin text-[var(--bt-accent-fg)]" />
                        <span>正在思考…</span>
                      </div>
                    )}
                  {streamingContent ? (
                    uiPrefs.layout === "flat" ? (
                      <div
                        style={{ maxWidth: `min(100%, ${uiPrefs.flatWidth}%)` }}
                        className="dsb-flat-message w-full min-w-0 max-w-full overflow-x-hidden text-[14.5px] leading-[1.68] text-[var(--bt-ink)]"
                      >
                        <Markdown>{streamingContent}</Markdown>
                      </div>
                    ) : (
                      <div
                        style={{ maxWidth: `min(100%, ${uiPrefs.bubbleWidth}%)` }}
                        className={cn(
                          "dsb-bot-bubble min-w-0 max-w-full overflow-x-hidden",
                          lastMessageIsNormalAssistant ? "dsb-bot-bubble-bot" : "",
                        )}
                      >
                        <Markdown>{streamingContent}</Markdown>
                      </div>
                    )
                  ) : !streamingReasoning && liveTools.length === 0 ? (
                    <div
                      className="dsb-bot-bubble inline-flex items-center gap-1.5 px-4 py-3"
                      aria-label="正在思考回复"
                    >
                      <span className="dsb-typing-dot size-1.5 rounded-full bg-[var(--bt-ink-2)]" />
                      <span className="dsb-typing-dot size-1.5 rounded-full bg-[var(--bt-ink-2)]" />
                      <span className="dsb-typing-dot size-1.5 rounded-full bg-[var(--bt-ink-2)]" />
                    </div>
                  ) : null}
                  {pendingLiveTasks.length > 0 && (
                    <DispatchedTaskPills
                      tasks={pendingLiveTasks}
                      statusOverrides={latestTaskStatusByThreadId}
                    />
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* 回到底部悬浮小按钮 */}
      {showScrollBottom && (
        <button
          type="button"
          aria-label="回到底部"
          onClick={() => scrollToBottom("smooth")}
          className="dsb-round-btn absolute right-4 bottom-[calc(88px+env(safe-area-inset-bottom))] z-20 flex size-8 items-center justify-center rounded-full shadow-sm sm:right-6"
        >
          <ArrowDown className="size-4" strokeWidth={1.75} />
        </button>
      )}
    </>
  );
}
