import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  ArrowLeft,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Hash,
  Loader2,
  MessageCircle,
  Pencil,
  RefreshCw,
  Search,
  Settings,
  Terminal,
  Trash2,
  User,
  Users,
  X,
} from "lucide-react";
import { useApp } from "../lib/store";
import type { BotDispatchedTaskRef, BotMessage, BotToolTrace } from "../lib/botClient";
import {
  deleteQqThread,
  fetchQqThreadDetail,
  fetchQqThreads,
  renameQqThread,
  subscribeQqEvents,
  type QqBotThread,
  type QqChatKind,
  type QqConnectorSummary,
} from "../lib/qqClient";
import { Markdown } from "../components/Markdown";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "../lib/utils";

type FilterKind = "all" | QqChatKind;

const KIND_LABELS: Record<QqChatKind, string> = {
  private: "私聊",
  group: "群聊",
  channel: "频道",
};

const timeFmt = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const dateTimeFmt = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatRelativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}分钟前`;
  if (diff < 86_400_000) return timeFmt.format(new Date(ts));
  return dateTimeFmt.format(new Date(ts));
}

function shortPeerId(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length <= 12) return trimmed;
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

function extractQqSender(message: BotMessage): string | null {
  const meta = message.meta as { qq?: { senderId?: string } } | undefined;
  return meta?.qq?.senderId?.trim() || null;
}

function ChatKindIcon({ kind, className }: { kind: QqChatKind; className?: string }) {
  if (kind === "group") return <Users className={cn("size-4", className)} strokeWidth={1.8} />;
  if (kind === "channel") return <Hash className={cn("size-4", className)} strokeWidth={1.8} />;
  return <User className={cn("size-4", className)} strokeWidth={1.8} />;
}

function ToolTraceList({ tools }: { tools: BotToolTrace[] }) {
  const [open, setOpen] = useState(false);
  if (tools.length === 0) return null;
  return (
    <div className="mb-1.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        <span>调用了 {tools.length} 个工具</span>
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
      </button>
      {open && (
        <div className="mt-1 space-y-1 border-l-2 border-border pl-2.5 text-xs text-muted-foreground">
          {tools.map((t, idx) => (
            <div key={`${t.name}-${idx}`} className="flex min-w-0 items-center gap-1.5">
              <span className={cn("shrink-0", t.ok ? "text-success-foreground" : "text-error-foreground")}>
                {t.ok ? "✓" : "✕"}
              </span>
              <span className="shrink-0 font-medium text-foreground/80">{t.label}</span>
              <span className="min-w-0 truncate">{t.summary}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ReasoningCollapse({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mb-1.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        <span>思考过程</span>
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
      </button>
      {open && (
        <div className="mt-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere] border-l-2 border-border pl-2.5 text-xs leading-5 text-muted-foreground">
          {text}
        </div>
      )}
    </div>
  );
}

function QqTaskCards({
  tasks,
  statusOverrides,
}: {
  tasks: BotDispatchedTaskRef[];
  statusOverrides: Map<string, BotDispatchedTaskRef["status"]>;
}) {
  if (tasks.length === 0) return null;
  return (
    <div className="mt-2 flex flex-col gap-1.5">
      {tasks.map((task) => {
        const status = statusOverrides.get(task.threadId) ?? task.status;
        const statusLabel =
          status === "completed" ? "已完成" : status === "failed" ? "执行失败" : "运行中";
        const statusClass =
          status === "completed"
            ? "bg-success/15 text-success-foreground"
            : status === "failed"
              ? "bg-error-surface text-error-foreground"
              : "bg-update-surface text-info-foreground";
        const href = task.link || `/thread/${encodeURIComponent(task.threadId)}`;
        return (
          <Link
            key={`${task.threadId}-${status}`}
            to={href}
            className="flex w-full min-w-0 max-w-full items-center justify-between gap-2 overflow-hidden rounded-lg border border-border bg-muted/50 px-2.5 py-1.5 text-xs transition-colors hover:bg-accent"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <Terminal className="size-3.5 shrink-0 text-info-foreground" strokeWidth={1.75} />
              <span className="shrink-0 font-medium text-foreground/80">[{task.projectName}]</span>
              <span className="min-w-0 truncate text-foreground">{task.title}</span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <span className={cn("rounded-full px-1.5 py-0.5 text-[10px] font-medium", statusClass)}>
                {statusLabel}
              </span>
              <ExternalLink className="size-3 text-muted-foreground" />
            </div>
          </Link>
        );
      })}
    </div>
  );
}

export function QqThreadsPage() {
  const { threadId: routeThreadId } = useParams<{ threadId?: string }>();
  const navigate = useNavigate();
  const user = useApp((s) => s.user);

  const [threads, setThreads] = useState<QqBotThread[]>([]);
  const [connectors, setConnectors] = useState<QqConnectorSummary[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState("");
  const [filterKind, setFilterKind] = useState<FilterKind>("all");
  const [search, setSearch] = useState("");
  const [sseConnected, setSseConnected] = useState(false);

  const [activeId, setActiveId] = useState<string | null>(routeThreadId ?? null);
  const [activeMessages, setActiveMessages] = useState<BotMessage[]>([]);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [liveActivityByThread, setLiveActivityByThread] = useState<Record<string, string>>({});

  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameSaving, setRenameSaving] = useState(false);
  const [copiedPeerId, setCopiedPeerId] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<QqBotThread | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const activeIdRef = useRef<string | null>(activeId);
  activeIdRef.current = activeId;

  useEffect(() => {
    if (routeThreadId) {
      setActiveId(routeThreadId);
    }
  }, [routeThreadId]);

  const loadThreads = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoadingList(true);
    setListError("");
    try {
      const snapshot = await fetchQqThreads();
      setThreads(snapshot.threads);
      setConnectors(snapshot.connectors);
      setActiveId((prev) => {
        if (prev && snapshot.threads.some((t) => t.id === prev)) return prev;
        return snapshot.threads[0]?.id ?? null;
      });
    } catch (err) {
      setListError(err instanceof Error ? err.message : "加载 QQ 会话列表失败");
    } finally {
      if (!opts?.silent) setLoadingList(false);
    }
  }, []);

  const loadDetail = useCallback(async (id: string, opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoadingDetail(true);
    setDetailError("");
    try {
      const detail = await fetchQqThreadDetail(id);
      if (activeIdRef.current !== id) return;
      setActiveMessages(detail.messages);
      setThreads((prev) => {
        const idx = prev.findIndex((t) => t.id === detail.thread.id);
        if (idx < 0) return [detail.thread, ...prev];
        const next = [...prev];
        next[idx] = detail.thread;
        return next;
      });
    } catch (err) {
      if (activeIdRef.current === id) {
        setDetailError(err instanceof Error ? err.message : "加载会话消息失败");
      }
    } finally {
      if (!opts?.silent) setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    void loadThreads();
  }, [loadThreads]);

  useEffect(() => {
    if (!activeId) {
      setActiveMessages([]);
      return;
    }
    setRenaming(false);
    void loadDetail(activeId);
  }, [activeId, loadDetail]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [activeMessages.length, activeId]);

  // 订阅全局 QQ 会话实时事件（全员实时同步）
  useEffect(() => {
    const upsertThread = (incoming: QqBotThread) => {
      setThreads((prev) => {
        const filtered = prev.filter((t) => t.id !== incoming.id);
        return [incoming, ...filtered].sort((a, b) => b.updatedAt - a.updatedAt);
      });
    };

    return subscribeQqEvents({
      onConnected: () => setSseConnected(true),
      onDisconnected: () => setSseConnected(false),
      onThreadUpdated: (thread) => {
        upsertThread(thread);
      },
      onThreadDeleted: (deletedId) => {
        setThreads((prev) => prev.filter((t) => t.id !== deletedId));
        if (activeIdRef.current === deletedId) {
          setActiveId(null);
          setActiveMessages([]);
          navigate("/qq", { replace: true });
        }
      },
      onMessageAppended: ({ threadId, message, thread }) => {
        if (thread) upsertThread(thread);
        if (activeIdRef.current === threadId) {
          setActiveMessages((prev) =>
            prev.some((m) => m.id === message.id) ? prev : [...prev, message],
          );
        }
      },
      onTurnStart: (threadId) => {
        setThreads((prev) => prev.map((t) => (t.id === threadId ? { ...t, running: true } : t)));
        setLiveActivityByThread((prev) => ({ ...prev, [threadId]: "个人助手正在思考回复…" }));
      },
      onToolStart: (ev) => {
        setLiveActivityByThread((prev) => ({
          ...prev,
          [ev.threadId]: ev.activity || `正在${ev.label}…`,
        }));
      },
      onToolEnd: (ev) => {
        setLiveActivityByThread((prev) => ({
          ...prev,
          [ev.threadId]:
            ev.name === "dispatch_coding_task"
              ? "任务已交给后台，正在回复…"
              : "正在组织回复…",
        }));
      },
      onTurnEnd: ({ threadId, thread }) => {
        if (thread) {
          upsertThread({ ...thread, running: false });
        } else {
          setThreads((prev) => prev.map((t) => (t.id === threadId ? { ...t, running: false } : t)));
        }
        setLiveActivityByThread((prev) => {
          const next = { ...prev };
          delete next[threadId];
          return next;
        });
      },
    });
  }, [navigate]);

  const { latestTaskStatusByThreadId, dispatchedCardThreadIds } = useMemo(() => {
    const statusMap = new Map<string, BotDispatchedTaskRef["status"]>();
    const dispatchedIds = new Set<string>();
    for (const msg of activeMessages) {
      if (msg.meta?.kind === "task_dispatched") {
        for (const task of msg.meta.tasks ?? []) {
          dispatchedIds.add(task.threadId);
          if (!statusMap.has(task.threadId)) {
            statusMap.set(task.threadId, task.status);
          }
        }
      } else if (msg.meta?.kind === "task_result") {
        for (const task of msg.meta.tasks ?? []) {
          statusMap.set(task.threadId, task.status);
        }
      }
    }
    return {
      latestTaskStatusByThreadId: statusMap,
      dispatchedCardThreadIds: dispatchedIds,
    };
  }, [activeMessages]);

  const counts = useMemo(() => {
    let privateCount = 0;
    let groupCount = 0;
    let channelCount = 0;
    for (const t of threads) {
      if (t.chatKind === "private") privateCount += 1;
      else if (t.chatKind === "group") groupCount += 1;
      else channelCount += 1;
    }
    return { all: threads.length, private: privateCount, group: groupCount, channel: channelCount };
  }, [threads]);

  const filteredThreads = useMemo(() => {
    const q = search.trim().toLowerCase();
    return threads.filter((t) => {
      if (filterKind !== "all" && t.chatKind !== filterKind) return false;
      if (!q) return true;
      return `${t.title} ${t.peerId} ${t.connectorName} ${t.lastMessagePreview ?? ""}`
        .toLowerCase()
        .includes(q);
    });
  }, [threads, filterKind, search]);

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeId) ?? null,
    [threads, activeId],
  );

  const selectThread = (id: string) => {
    setActiveId(id);
    navigate(`/qq/${encodeURIComponent(id)}`);
  };

  const startRename = () => {
    if (!activeThread) return;
    setRenameDraft(activeThread.title);
    setRenaming(true);
  };

  const commitRename = async () => {
    if (!activeThread || renameSaving) return;
    const trimmed = renameDraft.trim();
    if (!trimmed || trimmed === activeThread.title) {
      setRenaming(false);
      return;
    }
    setRenameSaving(true);
    try {
      const res = await renameQqThread(activeThread.id, trimmed);
      setThreads((prev) => prev.map((t) => (t.id === res.thread.id ? res.thread : t)));
      setRenaming(false);
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : "重命名失败");
    } finally {
      setRenameSaving(false);
    }
  };

  const handleCopyPeerId = async () => {
    if (!activeThread) return;
    try {
      await navigator.clipboard.writeText(activeThread.peerId);
      setCopiedPeerId(true);
      window.setTimeout(() => setCopiedPeerId(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleDeleteThread = async () => {
    if (!confirmDelete) return;
    const id = confirmDelete.id;
    setConfirmDelete(null);
    try {
      await deleteQqThread(id);
      setThreads((prev) => prev.filter((t) => t.id !== id));
      if (activeId === id) {
        setActiveId(null);
        setActiveMessages([]);
        navigate("/qq", { replace: true });
      }
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : "删除会话失败");
    }
  };

  const enabledConnectors = connectors.filter((c) => c.enabled);
  const liveActivity = activeThread ? liveActivityByThread[activeThread.id] : undefined;

  return (
    <div className="flex h-full min-h-0 w-full overflow-hidden bg-background text-foreground">
      {/* 左侧 QQ 会话列表 */}
      <aside
        className={cn(
          "flex h-full w-full shrink-0 flex-col border-r border-sidebar-border bg-sidebar md:w-[310px]",
          activeThread ? "hidden md:flex" : "flex",
        )}
      >
        <div className="flex h-[var(--workspace-topbar-height)] shrink-0 items-center justify-between gap-2 border-b border-sidebar-border px-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <MessageCircle className="size-4 shrink-0 text-info-foreground" strokeWidth={1.75} />
            <h1 className="truncate text-sm font-semibold text-sidebar-foreground">QQ 会话</h1>
            <span
              title={sseConnected ? "实时同步已连接" : "正在连接实时流"}
              className={cn(
                "size-2 shrink-0 rounded-full",
                sseConnected ? "bg-success" : "bg-muted-foreground/40",
              )}
            />
          </div>
          <div className="flex items-center gap-1">
            {user?.role === "admin" && (
              <Link
                to="/settings/connectors"
                title="管理 QQ 连接器"
                className="flex size-7 items-center justify-center rounded-md text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
              >
                <Settings className="size-3.5" />
              </Link>
            )}
            <button
              type="button"
              title="刷新列表"
              aria-label="刷新列表"
              onClick={() => void loadThreads()}
              className="flex size-7 items-center justify-center rounded-md text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            >
              <RefreshCw className={cn("size-3.5", loadingList && "animate-spin")} />
            </button>
          </div>
        </div>

        <div className="shrink-0 space-y-2 border-b border-sidebar-border px-3 py-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索私聊、群聊或消息…"
              className="h-8 bg-background pl-8 text-xs"
            />
          </div>
          <div className="flex flex-wrap gap-1">
            {(
              [
                { value: "all", label: `全部 (${counts.all})` },
                { value: "private", label: `私聊 (${counts.private})` },
                { value: "group", label: `群聊 (${counts.group})` },
                ...(counts.channel > 0 ? [{ value: "channel" as const, label: `频道 (${counts.channel})` }] : []),
              ] as Array<{ value: FilterKind; label: string }>
            ).map((item) => (
              <button
                key={item.value}
                type="button"
                onClick={() => setFilterKind(item.value)}
                className={cn(
                  "rounded-full border px-2.5 py-0.5 text-[11px] transition-colors",
                  filterKind === item.value
                    ? "border-border bg-sidebar-row-active font-medium text-sidebar-foreground"
                    : "border-transparent text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                )}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {listError && (
            <div className="mb-2 rounded-lg border border-error/20 bg-error-surface px-3 py-2 text-xs text-error-foreground">
              {listError}
            </div>
          )}

          {loadingList && threads.length === 0 ? (
            <div className="flex items-center justify-center py-12 text-xs text-muted-foreground">
              <Loader2 className="mr-2 size-4 animate-spin" />
              正在加载 QQ 会话…
            </div>
          ) : filteredThreads.length === 0 ? (
            <div className="px-3 py-10 text-center text-xs leading-6 text-muted-foreground">
              {threads.length === 0 ? (
                <>
                  <p className="font-medium text-foreground/80">暂无 QQ 聊天线程</p>
                  <p className="mt-1">
                    {enabledConnectors.length > 0
                      ? "向 QQ 机器人发私聊或在群里 @机器人，就会自动在此生成独立线程（全员可见）。"
                      : "尚未启用 QQ 连接器。管理员可在「设置 → 连接器」中添加并启用 QQ 机器人。"}
                  </p>
                </>
              ) : (
                "没有匹配的 QQ 会话"
              )}
            </div>
          ) : (
            <div className="space-y-1">
              {filteredThreads.map((t) => {
                const selected = t.id === activeId;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => selectThread(t.id)}
                    className={cn(
                      "flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2.5 text-left transition-colors",
                      selected
                        ? "bg-sidebar-row-active text-sidebar-foreground"
                        : "text-sidebar-foreground/85 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                    )}
                  >
                    <div
                      className={cn(
                        "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full",
                        t.chatKind === "group"
                          ? "bg-success/15 text-success-foreground"
                          : t.chatKind === "channel"
                            ? "bg-secondary text-secondary-foreground"
                            : "bg-update-surface text-info-foreground",
                      )}
                    >
                      <ChatKindIcon kind={t.chatKind} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-[13px] font-medium">{t.title}</span>
                        <span className="shrink-0 text-[10.5px] tabular-nums text-sidebar-muted-foreground">
                          {formatRelativeTime(t.updatedAt)}
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-sidebar-muted-foreground">
                        <span className="rounded bg-sidebar-control-surface px-1 py-0.2 text-[10px]">
                          {KIND_LABELS[t.chatKind]}
                        </span>
                        <span className="truncate">{t.connectorName}</span>
                        <span className="ml-auto shrink-0 tabular-nums">{t.messageCount} 条</span>
                      </div>
                      <div className="mt-1 flex items-center gap-1.5 text-xs text-sidebar-muted-foreground">
                        {t.running ? (
                          <span className="inline-flex items-center gap-1 text-info-foreground">
                            <Loader2 className="size-3 animate-spin" />
                            <span>回复中…</span>
                          </span>
                        ) : (
                          <span className="truncate">{t.lastMessagePreview || "暂无消息"}</span>
                        )}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="shrink-0 border-t border-border px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] text-[11px] text-muted-foreground">
          {enabledConnectors.length > 0 ? (
            <span>已启用 {enabledConnectors.length} 个 QQ 连接器 · 全员可见</span>
          ) : (
            <span>全员可见 · 每人/每群独立线程</span>
          )}
        </div>
      </aside>

      {/* 右侧对话详情区 */}
      <main
        className={cn(
          "flex min-w-0 flex-1 flex-col overflow-hidden bg-background",
          activeThread ? "flex" : "hidden md:flex",
        )}
      >
        {!activeThread ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-muted-foreground">
            <MessageCircle className="size-10 opacity-30" strokeWidth={1.5} />
            <div className="text-sm font-medium text-foreground/80">QQ 个人助手会话</div>
            <p className="max-w-sm text-xs leading-5">
              每个 QQ 私聊好友与每个 QQ 群各自拥有独立的对话线程与长期记忆，所有登录用户均可在此实时查看。
            </p>
          </div>
        ) : (
          <>
            <header className="flex h-[var(--workspace-topbar-height)] shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-3 sm:px-4">
              <div className="flex min-w-0 items-center gap-2">
                <button
                  type="button"
                  aria-label="返回列表"
                  onClick={() => {
                    setActiveId(null);
                    navigate("/qq");
                  }}
                  className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground md:hidden"
                >
                  <ArrowLeft className="size-4" />
                </button>
                <Badge variant="secondary" className="shrink-0 text-[11px] font-normal">
                  {KIND_LABELS[activeThread.chatKind]}
                </Badge>

                {renaming ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void commitRename();
                    }}
                    className="flex min-w-0 flex-1 items-center gap-1.5"
                  >
                    <Input
                      autoFocus
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      maxLength={80}
                      className="h-7 min-w-0 flex-1 max-w-64 text-xs"
                    />
                    <Button type="submit" size="sm" className="h-7 px-2 text-xs" disabled={renameSaving}>
                      <Check className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      onClick={() => setRenaming(false)}
                    >
                      <X className="size-3.5" />
                    </Button>
                  </form>
                ) : (
                  <div className="flex min-w-0 items-center gap-1.5">
                    <h2 className="truncate text-sm font-semibold">{activeThread.title}</h2>
                    <button
                      type="button"
                      title="重命名线程（例如备注群名或好友昵称）"
                      aria-label="重命名线程"
                      onClick={startRename}
                      className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <Pencil className="size-3" />
                    </button>
                  </div>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleCopyPeerId()}
                  title={`点击复制原始 ID: ${activeThread.peerId}`}
                  className="hidden items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground sm:inline-flex"
                >
                  <span className="font-mono">{shortPeerId(activeThread.peerId)}</span>
                  {copiedPeerId ? <Check className="size-3 text-success-foreground" /> : <Copy className="size-3" />}
                </button>
                <button
                  type="button"
                  title="刷新消息"
                  aria-label="刷新消息"
                  onClick={() => void loadDetail(activeThread.id)}
                  className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <RefreshCw className={cn("size-3.5", loadingDetail && "animate-spin")} />
                </button>
                {user?.role === "admin" && (
                  <button
                    type="button"
                    title="删除此 QQ 线程"
                    aria-label="删除此 QQ 线程"
                    onClick={() => setConfirmDelete(activeThread)}
                    className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                )}
              </div>
            </header>

            <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3 py-4 sm:px-4">
              <div className="mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-4">
                {detailError && (
                  <div className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
                    {detailError}
                  </div>
                )}

                {loadingDetail && activeMessages.length === 0 ? (
                  <div className="flex items-center justify-center py-16 text-xs text-muted-foreground">
                    <Loader2 className="mr-2 size-4 animate-spin" />
                    正在加载消息记录…
                  </div>
                ) : activeMessages.length === 0 ? (
                  <div className="py-16 text-center text-xs text-muted-foreground">
                    该线程暂无消息记录
                  </div>
                ) : (
                  activeMessages.map((msg) => {
                    const isUser = msg.role === "user";
                    const senderId = isUser ? extractQqSender(msg) : null;
                    const tools = msg.meta?.tools ?? [];
                    const rawTasks = msg.meta?.tasks ?? [];
                    const isTaskDispatched = msg.meta?.kind === "task_dispatched";
                    const isTaskResult = msg.meta?.kind === "task_result";
                    const visibleTasks =
                      isTaskDispatched || isTaskResult
                        ? rawTasks
                        : rawTasks.filter((t) => !dispatchedCardThreadIds.has(t.threadId));
                    return (
                      <div
                        key={msg.id}
                        className={cn("flex w-full min-w-0 flex-col", isUser ? "items-end" : "items-start")}
                      >
                        <div className="mb-1 flex max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
                          {isUser ? (
                            <>
                              {activeThread.chatKind !== "private" && senderId && (
                                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">
                                  成员 {shortPeerId(senderId)}
                                </span>
                              )}
                              <span>{dateTimeFmt.format(new Date(msg.createdAt))}</span>
                            </>
                          ) : (
                            <>
                              {isTaskDispatched || isTaskResult ? (
                                <Terminal className="size-3.5 shrink-0 text-info-foreground" />
                              ) : (
                                <Bot className="size-3.5 shrink-0 text-info-foreground" />
                              )}
                              <span>
                                {isTaskDispatched
                                  ? "已提交 Coding Agent 任务"
                                  : isTaskResult
                                    ? "Coding Agent 任务回传"
                                    : "个人助手"}
                              </span>
                              {msg.modelLabel && (
                                <span className="text-[10.5px] opacity-75">· {msg.modelLabel}</span>
                              )}
                              <span>· {dateTimeFmt.format(new Date(msg.createdAt))}</span>
                            </>
                          )}
                        </div>

                        {isUser ? (
                          <div className="max-w-[85%] min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-2xl rounded-tr-sm bg-message px-3.5 py-2 text-[13.5px] leading-6 text-message-foreground">
                            {msg.content}
                          </div>
                        ) : (
                          <div className="max-w-full sm:max-w-[90%] min-w-0 overflow-x-hidden break-words [overflow-wrap:anywhere] rounded-2xl rounded-tl-sm border border-border bg-card px-4 py-2.5 text-[13.5px] leading-6 text-card-foreground">
                            {msg.reasoning && <ReasoningCollapse text={msg.reasoning} />}
                            {tools.length > 0 && <ToolTraceList tools={tools} />}
                            <Markdown>{msg.content}</Markdown>
                            {visibleTasks.length > 0 && (
                              <QqTaskCards
                                tasks={visibleTasks}
                                statusOverrides={latestTaskStatusByThreadId}
                              />
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}

                {activeThread.running && (
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Loader2 className="size-3.5 animate-spin text-info-foreground" />
                    <span>{liveActivity || "个人助手正在回复…"}</span>
                  </div>
                )}

                <div ref={messagesEndRef} />
              </div>
            </div>

            <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-muted/20 px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] text-[11.5px] text-muted-foreground sm:px-4">
              <span className="min-w-0 truncate sm:whitespace-normal">
                来自连接器「{activeThread.connectorName}」· 实时同步 QQ 与个人助手的对话流（所有用户可见）
              </span>
              <span className="shrink-0 tabular-nums">共 {activeMessages.length} 条消息</span>
            </footer>
          </>
        )}
      </main>

      <ConfirmDialog
        open={confirmDelete !== null}
        onOpenChange={(open) => !open && setConfirmDelete(null)}
        title="删除此 QQ 会话线程？"
        description={
          confirmDelete
            ? `将清空「${confirmDelete.title}」的全部聊天记录和独立长期记忆，后续 QQ 再发消息时会自动重建新线程。`
            : ""
        }
        confirmLabel="删除"
        destructive
        onConfirm={() => void handleDeleteThread()}
      />
    </div>
  );
}
