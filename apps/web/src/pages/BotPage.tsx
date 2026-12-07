import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Square,
  Trash2,
  X,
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
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select";
import { cn } from "../lib/utils";
import "./bot.css";

const BOT_NAME = "个人助手";
const TIMESTAMP_GAP_MS = 15 * 60 * 1000;

const STARTER_PROMPTS = [
  "帮我快速梳理今天最重要的三件事",
  "把一段想法润色成更简洁清晰的表达",
  "用 3 分钟速览讲清楚一个技术概念",
];

const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "numeric",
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

function formatTimestampLabel(ts: number): string {
  const target = new Date(ts);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const targetStart = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const diffDays = Math.round((todayStart - targetStart) / (24 * 60 * 60 * 1000));
  const hm = timeFormatter.format(target);
  if (diffDays === 0) return `今天 ${hm}`;
  if (diffDays === 1) return `昨天 ${hm}`;
  if (target.getFullYear() === now.getFullYear()) {
    return `${target.getMonth() + 1}月${target.getDate()}日 ${hm}`;
  }
  return `${target.getFullYear()}年${target.getMonth() + 1}月${target.getDate()}日 ${hm}`;
}

function sameCalendarDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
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

/** DS-Bot 风格的简洁蓝色鲸鱼头像徽标 */
function BotAvatar({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 40 40"
      fill="none"
      aria-hidden="true"
      className={cn("shrink-0 select-none", className)}
    >
      <path
        d="M34.2 18.6c-.4-5.4-4.7-9.6-10.4-9.6-4.4 0-7.8 2.4-9.5 5.8-1.4-2.1-3.9-3.5-6.6-3.4-.7 0-1.1.7-.8 1.3 1.1 2.1 1.3 4.2.4 6.1-.8 1.6-2.2 2.4-2.6 3-.3.5-.1 1.1.4 1.3 2.2.9 4.7.8 6.8-.3 2.1 4.1 6.4 6.8 11.4 6.8 6.4 0 11.4-4.8 10.9-11z"
        fill="#4D6BFE"
      />
      <ellipse cx="24.5" cy="18.2" rx="1.6" ry="2.2" fill="#FFFFFF" />
      <ellipse cx="29.4" cy="18.2" rx="1.6" ry="2.2" fill="#FFFFFF" />
    </svg>
  );
}

function ReasoningLine({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const [open, setOpen] = useState(false);

  return (
    <div className="mb-1.5 min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex items-center gap-1 py-0.5 text-[13px] leading-5 text-[var(--bt-ink-3)] transition-colors hover:text-[var(--bt-ink-2)]"
      >
        <span>{streaming ? "正在思考…" : "思考过程"}</span>
        {open ? (
          <ChevronDown className="size-3.5" strokeWidth={1.8} />
        ) : (
          <ChevronRight className="size-3.5" strokeWidth={1.8} />
        )}
      </button>
      {open && (
        <div className="mt-1 mb-1 max-w-[82%] border-l-2 border-[var(--bt-line-2)] pl-3 text-[13px] leading-5 whitespace-pre-wrap text-[var(--bt-ink-2)]">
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

  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailsView, setDetailsView] = useState<"overview" | "memory">("overview");
  const [memoryFlash, setMemoryFlash] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);

  const [input, setInput] = useState("");
  const [composing, setComposing] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [streamingContent, setStreamingContent] = useState("");
  const [streamingReasoning, setStreamingReasoning] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [clearDialog, setClearDialog] = useState<"messages" | "memory" | null>(null);
  const [clearing, setClearing] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const plusMenuRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const stickToBottomRef = useRef(true);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    stickToBottomRef.current = true;
    setShowScrollBottom(false);
  }, []);

  const flashMemoryUpdated = useCallback(() => {
    setMemoryFlash(true);
    window.setTimeout(() => setMemoryFlash(false), 3200);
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

  useEffect(() => {
    if (!plusMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (plusMenuRef.current && !plusMenuRef.current.contains(event.target as Node)) {
        setPlusMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPlusMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [plusMenuOpen]);

  const adjustTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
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
      setDetailsOpen(true);
      setDetailsView("overview");
      return;
    }

    setError("");
    setPlusMenuOpen(false);
    if (rawText === undefined) setInput("");
    setStreaming(true);
    setStreamingContent("");
    setStreamingReasoning("");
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
            setSummary(init.summary);
            setCompactedCount(init.compactedCount);
            setLastCompactedAt(init.lastCompactedAt);
            if (init.compactedNow > 0) flashMemoryUpdated();
            setMessages((prev) => {
              const cutoff = Date.now() - retentionHours * 60 * 60 * 1000;
              const pruned =
                init.compactedNow > 0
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
        setDetailsView("overview");
      } else {
        const res = await clearBotMessages(false);
        setMessages([]);
        setSummary(res.summary);
        setCompactedCount(res.compactedCount);
        setLastCompactedAt(res.lastCompactedAt);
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

  const openMemoryDrawer = () => {
    setPlusMenuOpen(false);
    setDetailsOpen(true);
    setDetailsView("memory");
  };

  const selectedModelOption = useMemo(
    () =>
      models.find(
        (m) =>
          selectedModel &&
          m.providerId === selectedModel.providerId &&
          m.modelId === selectedModel.modelId,
      ) ?? null,
    [models, selectedModel],
  );

  const currentModelValue = modelKey(selectedModel);
  const hasMemory = Boolean(summary.trim());

  const messageRows = useMemo(() => {
    return messages.map((msg, idx) => {
      const prev = idx > 0 ? messages[idx - 1] : undefined;
      const showTime =
        !prev ||
        !sameCalendarDay(prev.createdAt, msg.createdAt) ||
        msg.createdAt - prev.createdAt >= TIMESTAMP_GAP_MS;
      return { msg, showTime };
    });
  }, [messages]);

  return (
    <div className="dsb-root relative flex h-full min-h-0 w-full overflow-hidden">
      {/* 左侧主对话区 */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {/* 顶部居中悬浮玻璃胶囊（点击展开/收起右侧详情） */}
        <div className="dsb-fade-top pointer-events-none absolute inset-x-0 top-0 z-20 flex h-[62px] items-center justify-center px-4">
          <button
            type="button"
            aria-expanded={detailsOpen}
            aria-label={detailsOpen ? "收起助手详情" : "打开助手详情"}
            onClick={() => {
              setDetailsOpen((open) => {
                if (!open) setDetailsView("overview");
                return !open;
              });
            }}
            className="dsb-pill group pointer-events-auto inline-flex h-[40px] max-w-[78%] items-center gap-2 rounded-full pr-3.5 pl-2.5 text-[14px] font-medium"
          >
            <BotAvatar size={24} />
            <span className="truncate">{BOT_NAME}</span>
            {memoryFlash ? (
              <span className="inline-flex items-center gap-1 border-l border-[var(--bt-line-2)] pl-2 text-[12px] font-medium text-[var(--bt-accent)]">
                <Sparkles className="size-3.5" strokeWidth={1.8} />
                <span>记忆已更新</span>
              </span>
            ) : (
              <span
                className={cn(
                  "inline-flex items-center text-[var(--bt-ink-3)] transition-all duration-150",
                  detailsOpen
                    ? "w-4 opacity-100"
                    : "w-0 overflow-hidden opacity-0 group-hover:w-4 group-hover:opacity-100",
                )}
              >
                {detailsOpen ? (
                  <ArrowLeft className="size-3.5" strokeWidth={1.8} />
                ) : (
                  <ArrowRight className="size-3.5" strokeWidth={1.8} />
                )}
              </span>
            )}
          </button>
        </div>

        {/* 连续单流消息列表 */}
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="min-h-0 flex-1 overflow-y-auto px-4 pt-[72px] pb-32 sm:px-6"
        >
          <div className="mx-auto flex w-full max-w-[748px] flex-col gap-3">
            {loading ? (
              <div className="flex items-center justify-center py-28 text-[13px] text-[var(--bt-ink-3)]">
                <Loader2 className="mr-2 size-4 animate-spin" />
                <span>正在加载对话…</span>
              </div>
            ) : (
              <>
                {/* 48h 压缩事件居中提示（DS-Bot 居中事件行风格） */}
                {hasMemory && (
                  <div className="flex justify-center py-1">
                    <button
                      type="button"
                      onClick={openMemoryDrawer}
                      className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] text-[var(--bt-ink-3)] transition-colors hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink-2)]"
                    >
                      <BookOpen className="size-3.5 text-[var(--bt-accent)]" strokeWidth={1.8} />
                      <span>
                        已自动压缩 {compactedCount} 条 {retentionHours} 小时前的对话
                      </span>
                      <ChevronRight className="size-3" />
                    </button>
                  </div>
                )}

                {/* 空流时展示 DS-Bot 风格的自然问候气泡 */}
                {messages.length === 0 && !streaming && (
                  <div className="flex flex-col gap-3">
                    <div className="py-1 text-center text-[12px] text-[var(--bt-ink-3)]">
                      {formatTimestampLabel(Date.now())}
                    </div>

                    <div className="flex flex-col items-start gap-2.5">
                      <div className="dsb-bot-bubble max-w-[82%]">
                        <p>
                          你好！我是你的{BOT_NAME}，随时发消息聊想法、查问题或整理思路就行。
                        </p>
                        <p className="mt-2">
                          我们之间只有这一条持续对话流，超过 {retentionHours} 小时的旧对话会自动压缩成长期记忆并清理原文。
                        </p>
                        <p className="mt-2">先问一句：现在有什么可以帮你？</p>
                      </div>

                      {models.length === 0 ? (
                        <div className="rounded-[12px] border border-[var(--bt-line-2)] bg-[var(--bt-card)] px-3.5 py-2.5 text-[13px] text-[var(--bt-ink-2)]">
                          尚未配置可用模型服务。
                          {user?.role === "admin" ? (
                            <>
                              请前往{" "}
                              <Link
                                to="/settings/providers"
                                className="font-medium text-[var(--bt-accent)] underline underline-offset-2"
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
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {STARTER_PROMPTS.map((prompt) => (
                            <button
                              key={prompt}
                              type="button"
                              onClick={() => void handleSend(prompt)}
                              className="rounded-full border border-[var(--bt-line-2)] bg-[var(--bt-card)] px-3 py-1.5 text-[12.5px] text-[var(--bt-ink-2)] transition-colors hover:border-[var(--bt-accent)]/40 hover:text-[var(--bt-ink)]"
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
                {messageRows.map(({ msg, showTime }) => (
                  <div key={msg.id} className="flex flex-col gap-2">
                    {showTime && (
                      <div className="pt-2 pb-0.5 text-center text-[12px] text-[var(--bt-ink-3)] tabular-nums">
                        {formatTimestampLabel(msg.createdAt)}
                      </div>
                    )}

                    {msg.role === "user" ? (
                      <div className="flex justify-end">
                        <div className="dsb-user-bubble max-w-[76%] whitespace-pre-wrap">
                          {msg.content}
                        </div>
                      </div>
                    ) : (
                      <div className="group flex flex-col items-start">
                        {msg.reasoning && <ReasoningLine text={msg.reasoning} />}
                        <div className="flex max-w-[84%] items-end gap-1.5">
                          <div className="dsb-bot-bubble min-w-0">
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
                              <Check className="size-3.5 text-[var(--bt-accent)]" strokeWidth={2} />
                            ) : (
                              <Copy className="size-3.5" strokeWidth={1.8} />
                            )}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                ))}

                {/* 正在流式生成的回复 */}
                {streaming && (
                  <div className="flex flex-col items-start pt-1">
                    {streamingReasoning && (
                      <ReasoningLine text={streamingReasoning} streaming />
                    )}
                    {streamingContent ? (
                      <div className="dsb-bot-bubble max-w-[84%]">
                        <Markdown>{streamingContent}</Markdown>
                      </div>
                    ) : !streamingReasoning ? (
                      <div
                        className="dsb-bot-bubble inline-flex items-center gap-1.5 px-4 py-3"
                        aria-label="正在思考回复"
                      >
                        <span className="dsb-typing-dot size-1.5 rounded-full bg-[var(--bt-ink-2)]" />
                        <span className="dsb-typing-dot size-1.5 rounded-full bg-[var(--bt-ink-2)]" />
                        <span className="dsb-typing-dot size-1.5 rounded-full bg-[var(--bt-ink-2)]" />
                      </div>
                    ) : null}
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
            className="dsb-round-btn absolute right-6 bottom-[88px] z-20 flex size-8 items-center justify-center rounded-full shadow-sm"
          >
            <ArrowDown className="size-4" strokeWidth={1.8} />
          </button>
        )}

        {/* 底部渐隐区 + DS-Bot 胶囊输入框 */}
        <div className="dsb-fade-bottom pointer-events-none absolute inset-x-0 bottom-0 z-20 px-4 pt-6 pb-4 sm:px-6 sm:pb-5">
          <div className="pointer-events-auto mx-auto w-full max-w-[748px]">
            {error && (
              <div
                role="alert"
                className="mb-2.5 flex items-center justify-between gap-2 rounded-[12px] border border-red-200/80 bg-red-50/95 px-3.5 py-2 text-[12.5px] leading-5 text-red-700 dark:border-red-900/60 dark:bg-red-950/80 dark:text-red-300"
              >
                <span className="min-w-0 flex-1 break-words">{error}</span>
                <button
                  type="button"
                  className="shrink-0 text-[12px] underline underline-offset-2"
                  onClick={() => setError("")}
                >
                  关闭
                </button>
              </div>
            )}

            <div className="dsb-composer-capsule flex items-end gap-2 rounded-[26px] py-2 pr-2 pl-2.5">
              {/* 左侧 "+" 快捷操作菜单（不支持新建机器人） */}
              <div ref={plusMenuRef} className="relative shrink-0">
                <button
                  type="button"
                  aria-label="更多操作"
                  aria-expanded={plusMenuOpen}
                  disabled={streaming}
                  onClick={() => setPlusMenuOpen((open) => !open)}
                  className="flex size-8 items-center justify-center rounded-full text-[var(--bt-ink-2)] transition-colors hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink)] disabled:opacity-40"
                >
                  <Plus className="size-[18px]" strokeWidth={1.8} />
                </button>

                {plusMenuOpen && (
                  <div className="dsb-detail-card absolute bottom-11 left-0 z-30 w-48 overflow-hidden p-1 shadow-lg">
                    <button
                      type="button"
                      onClick={openMemoryDrawer}
                      className="flex w-full items-center gap-2 rounded-[8px] px-2.5 py-2 text-left text-[13px] text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
                    >
                      <BookOpen className="size-3.5 text-[var(--bt-ink-2)]" strokeWidth={1.8} />
                      <span>查看长期记忆</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPlusMenuOpen(false);
                        void loadStream({ silent: true });
                      }}
                      className="flex w-full items-center gap-2 rounded-[8px] px-2.5 py-2 text-left text-[13px] text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
                    >
                      <RefreshCw className="size-3.5 text-[var(--bt-ink-2)]" strokeWidth={1.8} />
                      <span>立即检查 48h 压缩</span>
                    </button>
                    <div className="my-1 h-px bg-[var(--bt-line)]" />
                    <button
                      type="button"
                      disabled={messages.length === 0}
                      onClick={() => {
                        setPlusMenuOpen(false);
                        setClearDialog("messages");
                      }}
                      className="flex w-full items-center gap-2 rounded-[8px] px-2.5 py-2 text-left text-[13px] text-[var(--bt-danger)] transition-colors hover:bg-[var(--bt-hover)] disabled:opacity-40"
                    >
                      <Trash2 className="size-3.5" strokeWidth={1.8} />
                      <span>清空当前对话</span>
                    </button>
                  </div>
                )}
              </div>

              <textarea
                ref={textareaRef}
                rows={1}
                value={input}
                disabled={loading}
                onChange={(event) => setInput(event.target.value)}
                onCompositionStart={() => setComposing(true)}
                onCompositionEnd={() => setComposing(false)}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    !event.shiftKey &&
                    !composing &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    void handleSend();
                  }
                }}
                placeholder={
                  models.length === 0
                    ? "请先在「设置 → 模型服务」中配置模型"
                    : `给 ${BOT_NAME} 发消息`
                }
                className="max-h-[168px] min-h-[32px] min-w-0 flex-1 resize-none bg-transparent py-1 text-[14px] leading-6 text-[var(--bt-ink)] outline-none placeholder:text-[var(--bt-ink-3)]"
              />

              {streaming ? (
                <button
                  type="button"
                  aria-label="停止生成"
                  title="停止生成"
                  onClick={handleStop}
                  className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--bt-user)] text-[var(--bt-user-ink)] transition-opacity hover:opacity-85"
                >
                  <Square className="size-3 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  aria-label="发送消息"
                  title="发送消息"
                  disabled={!input.trim() || models.length === 0}
                  onClick={() => void handleSend()}
                  className={cn(
                    "flex size-8 shrink-0 items-center justify-center rounded-full transition-all",
                    input.trim() && models.length > 0
                      ? "bg-[var(--bt-accent)] text-white hover:bg-[var(--bt-accent-hover)]"
                      : "bg-[var(--bt-hover)] text-[var(--bt-ink-3)]",
                  )}
                >
                  <ArrowUp className="size-4" strokeWidth={2.2} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 移动端点击详情面板时的背景遮罩 */}
      {detailsOpen && (
        <div
          aria-hidden="true"
          onClick={() => setDetailsOpen(false)}
          className="fixed inset-0 z-30 bg-black/25 backdrop-blur-[1px] lg:hidden"
        />
      )}

      {/* 右侧 DS-Bot 风格详情抽屉（模型、记忆管理、48h 策略，无新建机器人） */}
      {detailsOpen && (
        <aside
          aria-label="个人助手详情"
          className="fixed inset-y-0 right-0 z-40 flex w-[min(90vw,324px)] shrink-0 flex-col border-l border-[var(--bt-line)] bg-[var(--bt-panel)] lg:static lg:z-auto lg:w-[320px]"
        >
          {detailsView === "overview" ? (
            <>
              <div className="flex h-[56px] shrink-0 items-center justify-end gap-1.5 px-3.5">
                <button
                  type="button"
                  aria-label="刷新并检查 48h 压缩"
                  title="刷新并检查 48h 压缩"
                  disabled={refreshing || streaming}
                  onClick={() => void loadStream({ silent: true })}
                  className="dsb-round-btn flex size-8 items-center justify-center rounded-full disabled:opacity-40"
                >
                  <RefreshCw
                    className={cn("size-3.5", refreshing && "animate-spin")}
                    strokeWidth={1.8}
                  />
                </button>
                <button
                  type="button"
                  aria-label="关闭详情"
                  title="关闭详情"
                  onClick={() => setDetailsOpen(false)}
                  className="dsb-round-btn flex size-8 items-center justify-center rounded-full"
                >
                  <X className="size-4" strokeWidth={1.8} />
                </button>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-6">
                {/* 居中 Bot 身份区 */}
                <div className="flex flex-col items-center pt-1 pb-6 text-center">
                  <BotAvatar size={56} />
                  <h2 className="mt-3 text-[16px] font-semibold text-[var(--bt-ink)]">
                    {BOT_NAME}
                  </h2>
                  <p className="mt-0.5 text-[12px] text-[var(--bt-ink-3)]">
                    单一持续对话流 · {retentionHours}h 自动压缩
                  </p>
                </div>

                {/* 模型区块 */}
                <section className="mb-6">
                  <div className="mb-2 text-[12px] font-medium text-[var(--bt-ink-2)]">模型</div>
                  {models.length === 0 ? (
                    <div className="dsb-detail-card px-3.5 py-3 text-[12.5px] leading-5 text-[var(--bt-ink-2)]">
                      暂未配置模型服务。
                      {user?.role === "admin" && (
                        <Link
                          to="/settings/providers"
                          className="ml-1 font-medium text-[var(--bt-accent)] underline underline-offset-2"
                        >
                          去配置
                        </Link>
                      )}
                    </div>
                  ) : (
                    <Select
                      value={currentModelValue}
                      onValueChange={handleModelChange}
                      disabled={streaming}
                    >
                      <SelectTrigger className="dsb-detail-card h-auto w-full justify-between px-3.5 py-2.5 text-left shadow-none hover:bg-[var(--bt-hover)]">
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13.5px] font-medium text-[var(--bt-ink)]">
                            {selectedModelOption?.modelId ?? "选择模型"}
                          </div>
                          <div className="truncate text-[12px] text-[var(--bt-ink-3)]">
                            {selectedModelOption?.providerName ?? "模型服务"}
                          </div>
                        </div>
                      </SelectTrigger>
                      <SelectContent align="end">
                        {models.map((item) => {
                          const value = `${item.providerId}::${item.modelId}`;
                          return (
                            <SelectItem key={value} value={value} className="text-[13px]">
                              {item.label}
                            </SelectItem>
                          );
                        })}
                      </SelectContent>
                    </Select>
                  )}
                </section>

                {/* 记忆区块（点击进入记忆详情子视图） */}
                <section className="mb-6">
                  <div className="mb-2 text-[12px] font-medium text-[var(--bt-ink-2)]">记忆</div>
                  <button
                    type="button"
                    onClick={() => setDetailsView("memory")}
                    className="dsb-detail-card flex w-full items-center justify-between gap-2 px-3.5 py-3 text-left transition-colors hover:bg-[var(--bt-hover)]"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2 text-[13.5px] text-[var(--bt-ink)]">
                      <BookOpen className="size-4 shrink-0 text-[var(--bt-ink-2)]" strokeWidth={1.75} />
                      <span className="truncate">
                        {hasMemory ? `已压缩 ${compactedCount} 条` : "暂无长期记忆"}
                      </span>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-0.5 text-[12.5px] text-[var(--bt-ink-3)]">
                      <span>管理</span>
                      <ChevronRight className="size-3.5" />
                    </span>
                  </button>
                </section>

                {/* 对话状态区块 */}
                <section className="mb-6">
                  <div className="mb-2 text-[12px] font-medium text-[var(--bt-ink-2)]">状态</div>
                  <div className="space-y-2.5 text-[13px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[var(--bt-ink-2)]">活跃消息</span>
                      <span className="tabular-nums text-[var(--bt-ink)]">{messages.length} 条</span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[var(--bt-ink-2)]">保留窗口</span>
                      <span className="text-[var(--bt-ink)]">{retentionHours} 小时</span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[var(--bt-ink-2)]">最近压缩</span>
                      <span className="tabular-nums text-[var(--bt-ink-3)]">
                        {lastCompactedAt
                          ? dateTimeFormatter.format(new Date(lastCompactedAt))
                          : "尚未触发"}
                      </span>
                    </div>
                  </div>
                </section>

                {/* 维护操作 */}
                <section className="border-t border-[var(--bt-line)] pt-4">
                  <button
                    type="button"
                    disabled={streaming || messages.length === 0}
                    onClick={() => setClearDialog("messages")}
                    className="flex w-full items-center justify-between rounded-[10px] px-2.5 py-2 text-[13px] text-[var(--bt-danger)] transition-colors hover:bg-[var(--bt-hover)] disabled:opacity-40"
                  >
                    <span>清空当前活跃消息</span>
                    <Trash2 className="size-3.5" strokeWidth={1.8} />
                  </button>
                </section>
              </div>
            </>
          ) : (
            /* 长期记忆子视图 */
            <>
              <div className="flex h-[56px] shrink-0 items-center justify-between gap-2 border-b border-[var(--bt-line)] px-3.5">
                <button
                  type="button"
                  onClick={() => setDetailsView("overview")}
                  className="inline-flex items-center gap-1 rounded-[8px] px-1.5 py-1 text-[13px] font-medium text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
                >
                  <ChevronLeft className="size-4" strokeWidth={1.8} />
                  <span>长期记忆</span>
                </button>
                <button
                  type="button"
                  aria-label="关闭详情"
                  onClick={() => setDetailsOpen(false)}
                  className="dsb-round-btn flex size-8 items-center justify-center rounded-full"
                >
                  <X className="size-4" strokeWidth={1.8} />
                </button>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
                <p className="mb-3 text-[12px] leading-5 text-[var(--bt-ink-3)]">
                  超过 {retentionHours} 小时的旧对话会自动压缩汇总到此处并清理原文，后续对话会自动读取这份记忆。
                </p>

                {hasMemory ? (
                  <>
                    <div className="dsb-detail-card p-3.5 text-[13px] leading-6 text-[var(--bt-ink)]">
                      <Markdown>{summary}</Markdown>
                    </div>
                    <div className="mt-3 flex items-center justify-between text-[12px] text-[var(--bt-ink-3)]">
                      <span>
                        累计压缩 {compactedCount} 条
                        {lastCompactedAt
                          ? ` · ${dateTimeFormatter.format(new Date(lastCompactedAt))}`
                          : ""}
                      </span>
                      <button
                        type="button"
                        disabled={streaming}
                        onClick={() => setClearDialog("memory")}
                        className="text-[var(--bt-danger)] transition-opacity hover:opacity-80 disabled:opacity-40"
                      >
                        清除记忆
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="dsb-detail-card px-4 py-8 text-center text-[13px] text-[var(--bt-ink-3)]">
                    目前还没有超过 {retentionHours} 小时被压缩的历史记录。
                  </div>
                )}
              </div>
            </>
          )}
        </aside>
      )}

      <ConfirmDialog
        open={clearDialog !== null}
        onOpenChange={(open) => {
          if (!open && !clearing) setClearDialog(null);
        }}
        title={clearDialog === "memory" ? "清除长期记忆？" : "清空当前对话消息？"}
        description={
          clearDialog === "memory"
            ? "将清空已压缩的长期记忆摘要，当前 48 小时内的活跃消息会保留。"
            : hasMemory
              ? "将清空当前活跃消息，已压缩的长期记忆摘要会保留。"
              : "将清空当前个人对话流中的所有消息，此操作不可恢复。"
        }
        confirmLabel={clearing ? "处理中…" : "确认清空"}
        destructive
        onConfirm={() => void handleConfirmClear()}
      />
    </div>
  );
}
