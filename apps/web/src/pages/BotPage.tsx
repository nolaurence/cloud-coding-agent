import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowDown,
  ArrowUp,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Loader2,
  RefreshCw,
  Sparkles,
  Square,
  Trash2,
} from "lucide-react";
import {
  clearBotMemory,
  clearBotMessages,
  fetchBotStream,
  sendBotMessage,
  updateBotModel,
  type BotMessage,
  type BotModelOption,
  type BotModelSelection,
} from "../lib/botClient";
import { useApp } from "../lib/store";
import { Markdown } from "../components/Markdown";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "../lib/utils";

const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const STARTER_PROMPTS = [
  "帮我快速梳理今天最重要的三件事",
  "把下面这段想法润色成更简洁清晰的表达",
  "给我一个 3 分钟能读完的技术概念速览",
  "帮我起草一封简短直接的沟通消息",
];

function dayKey(ts: number): string {
  const date = new Date(ts);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function dayLabel(ts: number): string {
  const target = new Date(ts);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const targetStart = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const diffDays = Math.round((todayStart - targetStart) / (24 * 60 * 60 * 1000));
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  if (target.getFullYear() === now.getFullYear()) {
    return `${target.getMonth() + 1}月${target.getDate()}日`;
  }
  return `${target.getFullYear()}年${target.getMonth() + 1}月${target.getDate()}日`;
}

function modelKey(model: BotModelSelection | null): string {
  return model ? `${model.providerId}::${model.modelId}` : "";
}

function parseModelKey(key: string): BotModelSelection | null {
  const idx = key.indexOf("::");
  if (idx <= 0) return null;
  const providerId = key.slice(0, idx);
  const modelId = key.slice(idx + 2);
  return providerId && modelId ? { providerId, modelId } : null;
}

function BotReasoningDisclosure({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const [open, setOpen] = useState(streaming);

  useEffect(() => {
    setOpen(streaming);
  }, [streaming]);

  return (
    <div className="mb-2 min-w-0">
      <button
        type="button"
        aria-expanded={open}
        className="flex items-center gap-1.5 text-[12px] leading-5 text-label-2 transition-colors hover:text-label-1"
        onClick={() => setOpen((value) => !value)}
      >
        <Brain className="size-3.5 shrink-0 text-label-3" strokeWidth={1.8} />
        <span>{streaming ? "正在思考…" : "思考过程"}</span>
        {open ? (
          <ChevronDown className="size-3.5 text-label-3" />
        ) : (
          <ChevronRight className="size-3.5 text-label-3" />
        )}
      </button>
      {open && (
        <div className="mt-1.5 border-l-2 border-line-2 pl-3 text-[13px] leading-5 whitespace-pre-wrap text-label-3">
          {text}
        </div>
      )}
    </div>
  );
}

export function BotPage() {
  const user = useApp((s) => s.user);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [messages, setMessages] = useState<BotMessage[]>([]);
  const [summary, setSummary] = useState("");
  const [compactedCount, setCompactedCount] = useState(0);
  const [lastCompactedAt, setLastCompactedAt] = useState<number | null>(null);
  const [retentionHours, setRetentionHours] = useState(48);
  const [models, setModels] = useState<BotModelOption[]>([]);
  const [selectedModel, setSelectedModel] = useState<BotModelSelection | null>(null);

  const [memoryOpen, setMemoryOpen] = useState(false);
  const [input, setInput] = useState("");
  const [composing, setComposing] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [streamingContent, setStreamingContent] = useState("");
  const [streamingReasoning, setStreamingReasoning] = useState("");
  const [streamingModelLabel, setStreamingModelLabel] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [clearDialog, setClearDialog] = useState<"messages" | "memory" | "all" | null>(null);
  const [clearing, setClearing] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const stickToBottomRef = useRef(true);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    stickToBottomRef.current = true;
    setShowScrollBottom(false);
  }, []);

  const loadStream = useCallback(async (opts: { silent?: boolean } = {}) => {
    if (opts.silent) setRefreshing(true);
    else setLoading(true);
    setError("");
    try {
      const snapshot = await fetchBotStream();
      setMessages(snapshot.messages);
      setSummary(snapshot.summary);
      setCompactedCount(snapshot.compactedCount);
      setLastCompactedAt(snapshot.lastCompactedAt);
      setRetentionHours(snapshot.retentionHours);
      setModels(snapshot.models);
      setSelectedModel(snapshot.model);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载个人助手失败");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadStream();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadStream]);

  useEffect(() => {
    if (stickToBottomRef.current) {
      scrollToBottom("auto");
    }
  }, [messages, streamingContent, streamingReasoning, scrollToBottom]);

  const adjustTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, []);

  useEffect(() => {
    adjustTextareaHeight();
  }, [input, adjustTextareaHeight]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distance < 72;
    stickToBottomRef.current = atBottom;
    setShowScrollBottom(!atBottom);
  };

  const handleModelChange = async (value: string) => {
    const next = parseModelKey(value);
    if (!next) return;
    setSelectedModel(next);
    setError("");
    try {
      await updateBotModel(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "切换模型失败");
    }
  };

  const handleStop = () => {
    abortRef.current?.abort();
  };

  const handleSend = async (rawText?: string) => {
    const text = (rawText ?? input).trim();
    if (!text || streaming) return;
    if (models.length === 0) {
      setError("尚未配置可用的模型服务，请先在「设置 → 模型服务」中添加模型");
      return;
    }

    setError("");
    if (rawText === undefined) setInput("");
    setStreaming(true);
    setStreamingContent("");
    setStreamingReasoning("");
    setStreamingModelLabel("");
    stickToBottomRef.current = true;

    const optimisticId = `pending-${Date.now()}`;
    const optimisticUserMsg: BotMessage = {
      id: optimisticId,
      userId: user?.username ?? "",
      role: "user",
      content: text,
      createdAt: Date.now(),
    };
    setMessages((prev) => [...prev, optimisticUserMsg]);

    const controller = new AbortController();
    abortRef.current = controller;
    let receivedDone = false;
    let userMsgPersisted = false;

    try {
      await sendBotMessage(
        { content: text, model: selectedModel },
        {
          onInit: (init) => {
            userMsgPersisted = true;
            setSelectedModel(init.model);
            setStreamingModelLabel(init.modelLabel);
            setSummary(init.summary);
            setCompactedCount(init.compactedCount);
            setLastCompactedAt(init.lastCompactedAt);
            setMessages((prev) => {
              const cutoff = Date.now() - retentionHours * 60 * 60 * 1000;
              const pruned = init.compactedNow > 0
                ? prev.filter((item) => item.id === optimisticId || item.createdAt > cutoff)
                : prev;
              return pruned.map((item) => (item.id === optimisticId ? init.userMessage : item));
            });
          },
          onReasoning: (delta) => {
            setStreamingReasoning((prev) => prev + delta);
          },
          onDelta: (delta) => {
            setStreamingContent((prev) => prev + delta);
          },
          onDone: (done) => {
            receivedDone = true;
            setMessages((prev) => [...prev, done.assistantMessage]);
            setStreamingContent("");
            setStreamingReasoning("");
          },
        },
        controller.signal,
      );
    } catch (err) {
      const isAbort =
        controller.signal.aborted || (err instanceof Error && err.name === "AbortError");
      if (isAbort) {
        // Re-sync with server in case partial content was persisted on abort
        if (userMsgPersisted) {
          void loadStream({ silent: true });
        }
      } else {
        if (!userMsgPersisted) {
          setMessages((prev) => prev.filter((item) => item.id !== optimisticId));
          if (rawText === undefined) setInput(text);
        }
        setError(err instanceof Error ? err.message : "发送失败");
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setStreaming(false);
      if (!receivedDone) {
        setStreamingContent("");
        setStreamingReasoning("");
      }
      textareaRef.current?.focus();
    }
  };

  const handleConfirmClear = async () => {
    if (!clearDialog || clearing) return;
    setClearing(true);
    setError("");
    try {
      if (clearDialog === "memory") {
        const res = await clearBotMemory();
        setSummary(res.summary);
        setCompactedCount(res.compactedCount);
        setLastCompactedAt(res.lastCompactedAt);
        setMemoryOpen(false);
      } else {
        const includeMemory = clearDialog === "all";
        const res = await clearBotMessages(includeMemory);
        setMessages([]);
        setSummary(res.summary);
        setCompactedCount(res.compactedCount);
        setLastCompactedAt(res.lastCompactedAt);
        if (includeMemory) setMemoryOpen(false);
      }
      setClearDialog(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "清理失败");
    } finally {
      setClearing(false);
    }
  };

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

  const groupedMessages = useMemo(() => {
    const groups: Array<{ key: string; label: string; items: BotMessage[] }> = [];
    for (const msg of messages) {
      const key = dayKey(msg.createdAt);
      const last = groups.at(-1);
      if (last && last.key === key) {
        last.items.push(msg);
      } else {
        groups.push({ key, label: dayLabel(msg.createdAt), items: [msg] });
      }
    }
    return groups;
  }, [messages]);

  const currentModelValue = modelKey(selectedModel);
  const hasMemory = Boolean(summary.trim());

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-background">
      {/* 顶部工具栏：模型选择、48h 自动压缩状态、记忆与清理 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b-[0.5px] border-line-2 bg-background/95 px-4 py-2 backdrop-blur">
        <div className="flex min-w-0 items-center gap-2">
          <Select
            value={currentModelValue}
            onValueChange={handleModelChange}
            disabled={streaming || models.length === 0}
          >
            <SelectTrigger className="h-8 w-auto max-w-[240px] gap-1.5 rounded-[10px] border-line-2 bg-elevated px-2.5 text-[12px] text-label-1 shadow-none">
              <SelectValue placeholder="未配置可用模型" />
            </SelectTrigger>
            <SelectContent align="start">
              {models.map((item) => {
                const value = `${item.providerId}::${item.modelId}`;
                return (
                  <SelectItem key={value} value={value} className="text-[12px]">
                    {item.label}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>

          <span
            className="hidden items-center gap-1 rounded-full border-[0.5px] border-line-2 bg-panel px-2.5 py-0.5 text-[11px] text-label-3 sm:inline-flex"
            title={`每人仅保留一条个人对话流，超过 ${retentionHours} 小时的旧消息会自动压缩进长期记忆并清理原文`}
          >
            <Clock className="size-3 shrink-0" strokeWidth={1.8} />
            <span>{retentionHours}h 自动压缩清理</span>
          </span>
        </div>

        <div className="ml-auto flex items-center gap-1">
          {hasMemory && (
            <button
              type="button"
              onClick={() => setMemoryOpen((open) => !open)}
              className={cn(
                "inline-flex h-8 items-center gap-1.5 rounded-[10px] border-[0.5px] px-2.5 text-[12px] transition-colors",
                memoryOpen
                  ? "border-line-3 bg-hover text-label-1"
                  : "border-line-2 bg-transparent text-label-2 hover:bg-hover hover:text-label-1",
              )}
            >
              <Sparkles className="size-3.5 shrink-0 text-[var(--ds-link)]" strokeWidth={1.8} />
              <span>长期记忆</span>
              {compactedCount > 0 && (
                <span className="rounded-full bg-panel px-1.5 text-[11px] text-label-3">
                  {compactedCount}
                </span>
              )}
            </button>
          )}

          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 rounded-[10px] text-label-2 hover:text-label-1"
            title="刷新并检查 48h 自动压缩"
            aria-label="刷新对话"
            disabled={refreshing || streaming}
            onClick={() => void loadStream({ silent: true })}
          >
            <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} strokeWidth={1.8} />
          </Button>

          {(messages.length > 0 || hasMemory) && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 rounded-[10px] text-label-2 hover:text-destructive"
              title="清空当前对话"
              aria-label="清空当前对话"
              disabled={streaming}
              onClick={() => setClearDialog("messages")}
            >
              <Trash2 className="size-3.5" strokeWidth={1.8} />
            </Button>
          )}
        </div>
      </div>

      {/* 长期记忆折叠区 */}
      {hasMemory && memoryOpen && (
        <div className="shrink-0 border-b-[0.5px] border-line-2 bg-panel/70 px-4 py-3">
          <div className="mx-auto max-w-3xl">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[12px] font-medium text-label-1">
                <Sparkles className="size-3.5 text-[var(--ds-link)]" strokeWidth={1.8} />
                <span>长期记忆摘要</span>
                <span className="font-normal text-label-3">
                  已压缩清理 {compactedCount} 条旧消息
                  {lastCompactedAt ? ` · 更新于 ${dateTimeFormatter.format(new Date(lastCompactedAt))}` : ""}
                </span>
              </div>
              <button
                type="button"
                className="text-[12px] text-label-3 transition-colors hover:text-destructive"
                onClick={() => setClearDialog("memory")}
              >
                清除记忆
              </button>
            </div>
            <div className="max-h-48 overflow-y-auto rounded-[12px] border-[0.5px] border-line-2 bg-background px-3.5 py-2.5 text-[13px] leading-6 text-label-2">
              <Markdown>{summary}</Markdown>
            </div>
          </div>
        </div>
      )}

      {/* 消息流主体 */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-5"
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-5">
          {loading ? (
            <div className="flex items-center justify-center py-24 text-label-3">
              <Loader2 className="mr-2 size-4 animate-spin" />
              <span className="text-sm">正在加载个人对话流…</span>
            </div>
          ) : messages.length === 0 && !streaming ? (
            <div className="flex flex-col items-center justify-center py-14 text-center">
              <div className="mb-4 flex size-12 items-center justify-center rounded-2xl border-[0.5px] border-line-2 bg-panel text-label-1">
                <Bot className="size-6" strokeWidth={1.7} />
              </div>
              <h1 className="text-lg font-semibold text-label-1">个人助手</h1>
              <p className="mt-1.5 max-w-md text-[13px] leading-6 text-label-3">
                独立于代码会话的轻量快问通道。每人仅维护一条持续对话流，超过 {retentionHours} 小时的旧消息会自动压缩为长期记忆并清理原文。
              </p>

              {models.length === 0 ? (
                <div className="mt-5 rounded-[14px] border-[0.5px] border-line-2 bg-panel px-4 py-3 text-[13px] text-label-2">
                  尚未配置可用模型服务。
                  {user?.role === "admin" ? (
                    <>
                      请先前往{" "}
                      <Link
                        to="/settings/providers"
                        className="font-medium text-[var(--ds-link)] underline underline-offset-2"
                      >
                        设置 → 模型服务
                      </Link>{" "}
                      添加模型。
                    </>
                  ) : (
                    "请联系管理员在「设置 → 模型服务」中添加模型。"
                  )}
                </div>
              ) : (
                <div className="mt-6 grid w-full max-w-xl grid-cols-1 gap-2 sm:grid-cols-2">
                  {STARTER_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => void handleSend(prompt)}
                      className="rounded-[12px] border-[0.5px] border-line-2 bg-panel/60 px-3.5 py-2.5 text-left text-[13px] leading-5 text-label-2 transition-colors hover:border-line-3 hover:bg-hover hover:text-label-1"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <>
              {hasMemory && !memoryOpen && (
                <button
                  type="button"
                  onClick={() => setMemoryOpen(true)}
                  className="mx-auto inline-flex items-center gap-1.5 rounded-full border-[0.5px] border-line-2 bg-panel px-3 py-1 text-[12px] text-label-3 transition-colors hover:border-line-3 hover:text-label-1"
                >
                  <Sparkles className="size-3 text-[var(--ds-link)]" strokeWidth={1.8} />
                  <span>已自动压缩 {compactedCount} 条 {retentionHours}h 前的历史消息 · 点击查看长期记忆</span>
                </button>
              )}

              {groupedMessages.map((group) => (
                <div key={group.key} className="flex flex-col gap-5">
                  <div className="flex items-center gap-3">
                    <div className="h-px flex-1 bg-line-1" />
                    <span className="text-[11px] font-medium text-label-caption">
                      {group.label}
                    </span>
                    <div className="h-px flex-1 bg-line-1" />
                  </div>

                  {group.items.map((msg) =>
                    msg.role === "user" ? (
                      <div key={msg.id} className="flex flex-col items-end gap-1">
                        <div className="max-w-[85%] rounded-[18px] bg-[var(--ds-bubble)] px-4 py-2.5 text-[14px] leading-6 whitespace-pre-wrap break-words text-label-1">
                          {msg.content}
                        </div>
                        <span className="px-1 text-[11px] text-label-caption">
                          {timeFormatter.format(new Date(msg.createdAt))}
                        </span>
                      </div>
                    ) : (
                      <div key={msg.id} className="group flex items-start gap-3">
                        <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full border-[0.5px] border-line-2 bg-panel text-label-2">
                          <Bot className="size-3.5" strokeWidth={1.8} />
                        </div>
                        <div className="min-w-0 flex-1">
                          {msg.reasoning && <BotReasoningDisclosure text={msg.reasoning} />}
                          <div className="text-label-1">
                            <Markdown>{msg.content}</Markdown>
                          </div>
                          <div className="mt-1.5 flex items-center gap-2 text-[11px] text-label-caption">
                            <span>{timeFormatter.format(new Date(msg.createdAt))}</span>
                            {msg.modelLabel && (
                              <>
                                <span>·</span>
                                <span className="truncate">{msg.modelLabel}</span>
                              </>
                            )}
                            <button
                              type="button"
                              aria-label="复制回复"
                              title="复制回复"
                              onClick={() => void handleCopy(msg.id, msg.content)}
                              className="ml-1 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-label-3 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-hover hover:text-label-1 focus:opacity-100"
                            >
                              {copiedId === msg.id ? (
                                <>
                                  <Check className="size-3" />
                                  <span>已复制</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="size-3" />
                                  <span>复制</span>
                                </>
                              )}
                            </button>
                          </div>
                        </div>
                      </div>
                    ),
                  )}
                </div>
              ))}

              {streaming && (
                <div className="flex items-start gap-3">
                  <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full border-[0.5px] border-line-2 bg-panel text-label-2">
                    <Bot className="size-3.5" strokeWidth={1.8} />
                  </div>
                  <div className="min-w-0 flex-1">
                    {streamingReasoning && (
                      <BotReasoningDisclosure text={streamingReasoning} streaming />
                    )}
                    {streamingContent ? (
                      <div className="text-label-1">
                        <Markdown>{streamingContent}</Markdown>
                      </div>
                    ) : !streamingReasoning ? (
                      <div className="flex items-center gap-2 py-1 text-[13px] text-label-3">
                        <Loader2 className="size-3.5 animate-spin" />
                        <span>正在思考回复…</span>
                      </div>
                    ) : null}
                    {streamingModelLabel && (
                      <div className="mt-1.5 text-[11px] text-label-caption">
                        {streamingModelLabel}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {showScrollBottom && (
        <button
          type="button"
          aria-label="回到底部"
          onClick={() => scrollToBottom("smooth")}
          className="absolute right-6 bottom-28 z-10 flex size-8 items-center justify-center rounded-full border-[0.5px] border-line-3 bg-elevated text-label-2 shadow-sm transition-colors hover:bg-hover-solid hover:text-label-1"
        >
          <ArrowDown className="size-4" />
        </button>
      )}

      {/* 底部独立输入区 */}
      <div className="shrink-0 bg-background px-4 pt-2 pb-4">
        <div className="mx-auto w-full max-w-3xl">
          {error && (
            <div
              role="alert"
              className="mb-2 flex items-center justify-between gap-2 rounded-[10px] bg-red-50 px-3 py-2 text-[12px] leading-5 text-red-700 dark:bg-red-950/40 dark:text-red-300"
            >
              <span className="min-w-0 flex-1 break-words">{error}</span>
              <button
                type="button"
                className="shrink-0 text-[11px] underline"
                onClick={() => setError("")}
              >
                关闭
              </button>
            </div>
          )}

          <div className="flex items-end gap-2 rounded-[18px] border-[0.5px] border-line-3 bg-elevated px-3.5 py-2.5 shadow-xs focus-within:border-[var(--ds-label-caption)]">
            <textarea
              ref={textareaRef}
              rows={1}
              value={input}
              disabled={loading}
              onChange={(event) => setInput(event.target.value)}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !composing && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void handleSend();
                }
              }}
              placeholder={
                models.length === 0
                  ? "请先在「设置 → 模型服务」中配置模型"
                  : "随时发消息给个人助手（Enter 发送，Shift + Enter 换行）"
              }
              className="max-h-[180px] min-h-[24px] min-w-0 flex-1 resize-none bg-transparent text-[14px] leading-6 text-label-1 outline-none placeholder:text-label-3"
            />
            {streaming ? (
              <button
                type="button"
                aria-label="停止生成"
                title="停止生成"
                onClick={handleStop}
                className="flex size-8 shrink-0 items-center justify-center rounded-full bg-label-1 text-background transition-opacity hover:opacity-85"
              >
                <Square className="size-3.5 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                aria-label="发送消息"
                title="发送消息"
                disabled={!input.trim() || models.length === 0}
                onClick={() => void handleSend()}
                className={cn(
                  "flex size-8 shrink-0 items-center justify-center rounded-full transition-colors",
                  input.trim() && models.length > 0
                    ? "bg-label-1 text-background hover:opacity-85"
                    : "bg-panel text-label-caption",
                )}
              >
                <ArrowUp className="size-4" strokeWidth={2} />
              </button>
            )}
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={clearDialog !== null}
        onOpenChange={(open) => {
          if (!open && !clearing) setClearDialog(null);
        }}
        title={
          clearDialog === "memory"
            ? "清除长期记忆？"
            : clearDialog === "all"
              ? "清空对话与长期记忆？"
              : "清空当前对话消息？"
        }
        description={
          clearDialog === "memory"
            ? "将清空已压缩的长期记忆摘要，当前 48 小时内的活跃消息会保留。"
            : clearDialog === "all"
              ? "将同时清空当前消息和已压缩的长期记忆，此操作不可恢复。"
              : hasMemory
                ? "将清空当前活跃消息，已压缩的长期记忆摘要默认保留。如需一并重置，可点击下方按钮清除记忆。"
                : "将清空当前个人对话流中的所有消息，此操作不可恢复。"
        }
        confirmLabel={clearing ? "处理中…" : "确认清空"}
        destructive
        onConfirm={() => void handleConfirmClear()}
      />
    </div>
  );
}
