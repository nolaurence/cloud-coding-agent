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
  Clock,
  Copy,
  ExternalLink,
  Globe,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  clearBotMemory,
  clearBotMessages,
  consolidateBotMemories,
  createBotCron,
  createBotMemory,
  deleteBotCron,
  deleteBotMemory,
  deleteBotMemoryEpisode,
  fetchBotMemories,
  fetchBotStream,
  restoreBotMemory,
  runBotCronNow,
  sendBotMessage,
  subscribeBotEvents,
  updateBotCron,
  updateBotMemory,
  updateBotMemorySettings,
  updateBotModel,
  updateBotPersona,
  type BotCronJob,
  type BotDispatchedTaskRef,
  type BotMemoryCategory,
  type BotMemoryEpisode,
  type BotMemoryItem,
  type BotMemoryStats,
  type BotMessage,
  type BotModelOption,
  type BotModelSelection,
  type BotPersonaConfig,
  type BotQuickReply,
  type BotToolTrace,
} from "../lib/botClient";
import { useApp } from "../lib/store";
import { Markdown } from "../components/Markdown";
import { BotMemoryPanel } from "../components/bot/BotMemoryPanel";
import {
  BotPersonaPanel,
  DEFAULT_BOT_PERSONA,
  getPersonaPresetName,
  loadBotUiPrefs,
  saveBotUiPrefs,
  type BotUiPrefs,
} from "../components/bot/BotPersonaPanel";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "../lib/utils";
import "./bot.css";

const BOT_NAME = "个人助手";
const TIMESTAMP_GAP_MS = 15 * 60 * 1000;
const BUBBLE_GROUP_GAP_MS = 2 * 60 * 1000;

const STARTER_PROMPTS = [
  "今天 AI 圈最火的开源项目有啥",
  "看看我最近在 Coding Agent 里改了啥",
  "每天早上 9 点给我推个 AI 简报",
  "派个 Coding Agent 帮我排查项目问题",
];

const CRON_PRESETS = [
  { label: "每天 09:00", expr: "0 9 * * *" },
  { label: "工作日 09:30", expr: "30 9 * * 1-5" },
  { label: "每小时", expr: "0 * * * *" },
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

function ActivityIcon({ name }: { name: string }) {
  if (name === "web_search" || name === "web_fetch") {
    return <Globe className="size-3.5 shrink-0 text-[var(--bt-accent)]/80" strokeWidth={1.8} />;
  }
  if (name === "memory_save" || name === "memory_update" || name === "memory_forget") {
    return <BookOpen className="size-3.5 shrink-0 text-[var(--bt-accent)]/80" strokeWidth={1.8} />;
  }
  if (
    name === "memory_search" ||
    name === "search_chat_history" ||
    name === "search_threads" ||
    name === "list_threads" ||
    name === "read_thread"
  ) {
    return <Search className="size-3.5 shrink-0 text-[var(--bt-accent)]/80" strokeWidth={1.8} />;
  }
  if (
    name === "list_cron_jobs" ||
    name === "create_cron_job" ||
    name === "toggle_cron_job" ||
    name === "delete_cron_job"
  ) {
    return <Clock className="size-3.5 shrink-0 text-[var(--bt-accent)]/80" strokeWidth={1.8} />;
  }
  return <Sparkles className="size-3.5 shrink-0 text-[var(--bt-accent)]/80" strokeWidth={1.8} />;
}

function fallbackRunningActivity(name: string): string {
  switch (name) {
    case "web_search":
      return "正在上网查询相关资料…";
    case "web_fetch":
      return "正在阅读网页内容…";
    case "search_chat_history":
      return "正在翻找之前的聊天记录…";
    case "ask_user":
      return "正在整理选项…";
    case "search_threads":
      return "正在翻看历史 Agent 对话…";
    case "list_threads":
      return "正在查看最近的 Agent 对话…";
    case "read_thread":
      return "正在翻阅 Agent 对话记录…";
    case "list_workspaces":
      return "正在确认你的工作区…";
    case "dispatch_coding_task":
      return "正在把任务交给后台 Agent…";
    case "memory_search":
      return "正在回忆之前记下的内容…";
    case "memory_save":
      return "正在帮你记下这件事…";
    case "memory_update":
      return "正在更新之前记下的内容…";
    case "memory_forget":
      return "正在清理那条旧记录…";
    case "list_cron_jobs":
      return "正在查看你的定时提醒…";
    case "create_cron_job":
      return "正在设置定时提醒…";
    case "toggle_cron_job":
    case "delete_cron_job":
      return "正在调整你的定时提醒…";
    default:
      return "正在处理…";
  }
}

function describeLiveActivity(tools: readonly LiveToolActivity[]): string {
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const t = tools[i]!;
    if (t.status === "running") {
      return t.activity?.trim() || fallbackRunningActivity(t.name);
    }
  }
  const last = tools[tools.length - 1];
  if (!last) return "正在整理回复…";
  if (last.name === "web_search" || last.name === "web_fetch") return "查完资料，正在整理回复…";
  if (
    last.name === "search_chat_history" ||
    last.name === "search_threads" ||
    last.name === "list_threads" ||
    last.name === "read_thread" ||
    last.name === "memory_search"
  ) {
    return "看完记录，正在整理回复…";
  }
  if (last.name === "dispatch_coding_task") return "任务已交给后台，正在回复…";
  return "正在整理回复…";
}

function extractQuotedPhrase(summary: string | undefined): string | null {
  if (!summary) return null;
  const match = summary.match(/「([^」]{1,28})」/);
  return match?.[1]?.trim() || null;
}

function describeCompletedActivities(tools: readonly BotToolTrace[]): {
  text: string;
  iconName: string;
  allFailed: boolean;
} {
  const names = new Set(tools.map((t) => t.name));
  const phrases: string[] = [];
  let primaryIcon = tools[0]?.name ?? "web_search";

  const webSearches = tools.filter((t) => t.name === "web_search");
  const webFetches = tools.filter((t) => t.name === "web_fetch");
  if (webSearches.length > 0) {
    primaryIcon = "web_search";
    const okSearch = webSearches.find((t) => t.ok);
    if (!okSearch) {
      phrases.push("上网查询暂时失败");
    } else {
      const q = webSearches.length === 1 ? extractQuotedPhrase(okSearch.summary) : null;
      const fetched = webFetches.some((t) => t.ok);
      if (q) {
        phrases.push(fetched ? `已上网查询「${q}」并阅读网页` : `已上网查询「${q}」`);
      } else {
        phrases.push(fetched ? "已上网查询并阅读相关网页" : "已上网查询相关资料");
      }
    }
  } else if (webFetches.length > 0) {
    primaryIcon = "web_fetch";
    phrases.push(webFetches.some((t) => t.ok) ? "已阅读相关网页" : "读取网页暂时失败");
  }

  if (names.has("search_chat_history")) {
    if (phrases.length === 0) primaryIcon = "search_chat_history";
    phrases.push("已翻找之前的聊天记录");
  }

  const threadTools = tools.filter(
    (t) => t.name === "search_threads" || t.name === "list_threads" || t.name === "read_thread",
  );
  if (threadTools.length > 0) {
    if (phrases.length === 0) primaryIcon = "search_threads";
    phrases.push(threadTools.some((t) => t.ok) ? "已翻阅历史 Agent 对话" : "查阅历史对话失败");
  }

  const hasListWs = names.has("list_workspaces");
  const dispatchTools = tools.filter((t) => t.name === "dispatch_coding_task");
  if (dispatchTools.length > 0) {
    if (phrases.length === 0) primaryIcon = "dispatch_coding_task";
    if (dispatchTools.some((t) => t.ok)) {
      phrases.push(hasListWs ? "已核对工作区并派发后台任务" : "已派发后台任务");
    } else {
      phrases.push("派发后台任务失败");
    }
  } else if (hasListWs) {
    if (phrases.length === 0) primaryIcon = "list_workspaces";
    phrases.push("已查看你的工作区");
  }

  if (names.has("memory_search")) {
    if (phrases.length === 0) primaryIcon = "memory_search";
    phrases.push("已回忆之前的记录");
  }
  if (names.has("memory_save")) {
    if (phrases.length === 0) primaryIcon = "memory_save";
    phrases.push("已帮你记下");
  }
  if (names.has("memory_update")) {
    if (phrases.length === 0) primaryIcon = "memory_update";
    phrases.push("已更新记忆");
  }
  if (names.has("memory_forget")) {
    if (phrases.length === 0) primaryIcon = "memory_forget";
    phrases.push("已清理旧记忆");
  }

  if (names.has("create_cron_job")) {
    if (phrases.length === 0) primaryIcon = "create_cron_job";
    phrases.push("已设置定时提醒");
  } else if (names.has("toggle_cron_job") || names.has("delete_cron_job")) {
    if (phrases.length === 0) primaryIcon = "toggle_cron_job";
    phrases.push("已调整定时提醒");
  } else if (names.has("list_cron_jobs")) {
    if (phrases.length === 0) primaryIcon = "list_cron_jobs";
    phrases.push("已查看定时提醒");
  }

  const unique = [...new Set(phrases)];
  let text: string;
  if (unique.length === 0) {
    text = "已完成处理";
  } else if (unique.length === 1) {
    text = unique[0]!;
  } else if (unique.length === 2 && unique[0]!.startsWith("已") && unique[1]!.startsWith("已")) {
    text = `${unique[0]}并${unique[1]!.slice(1)}`;
  } else {
    text = unique.join(" · ");
  }

  return {
    text,
    iconName: primaryIcon,
    allFailed: tools.every((t) => !t.ok),
  };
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

function ActivityCaption({ tools }: { tools: readonly BotToolTrace[] }) {
  if (tools.length === 0) return null;
  const { text, iconName, allFailed } = describeCompletedActivities(tools);

  return (
    <div
      className={cn(
        "mb-1 inline-flex items-center gap-1.5 text-[12px] leading-5",
        allFailed ? "text-[var(--bt-danger)]/85" : "text-[var(--bt-ink-3)]",
      )}
    >
      <ActivityIcon name={iconName} />
      <span>{text}</span>
    </div>
  );
}

function resolveTaskStatusVisual(status: BotDispatchedTaskRef["status"]) {
  if (status === "completed") {
    return { dotClass: "bg-emerald-500", statusText: "已完成" };
  }
  if (status === "failed") {
    return { dotClass: "bg-red-500", statusText: "失败" };
  }
  return { dotClass: "bg-[var(--bt-accent)] animate-pulse", statusText: "后台运行中" };
}

function DispatchedTaskPills({
  tasks,
  statusOverrides,
  className,
}: {
  tasks: readonly BotDispatchedTaskRef[];
  statusOverrides?: ReadonlyMap<string, BotDispatchedTaskRef["status"]>;
  className?: string;
}) {
  if (tasks.length === 0) return null;
  return (
    <div className={cn("mt-2 flex flex-wrap gap-1.5", className)}>
      {tasks.map((task) => {
        const effectiveStatus = statusOverrides?.get(task.threadId) ?? task.status;
        const { dotClass, statusText } = resolveTaskStatusVisual(effectiveStatus);
        return (
          <Link
            key={task.threadId}
            to={task.link}
            className="dsb-detail-card inline-flex max-w-full items-center gap-2 px-3 py-1.5 text-[12.5px] text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
          >
            <span className={cn("size-2 shrink-0 rounded-full", dotClass)} />
            <span className="shrink-0 text-[var(--bt-ink-3)]">[{task.projectName}]</span>
            <span className="truncate font-medium">{task.title}</span>
            <span className="shrink-0 text-[11.5px] text-[var(--bt-ink-3)]">{statusText}</span>
            <ExternalLink className="size-3 shrink-0 text-[var(--bt-ink-3)]" />
          </Link>
        );
      })}
    </div>
  );
}

function QuickReplyChoices({
  choices,
  disabled,
  onSelect,
}: {
  choices: readonly BotQuickReply[];
  disabled: boolean;
  onSelect: (choice: BotQuickReply) => void;
}) {
  if (choices.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {choices.map((choice) => (
        <button
          key={`${choice.label}:${choice.value}`}
          type="button"
          disabled={disabled}
          onClick={() => onSelect(choice)}
          className="dsb-choice-chip inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12.5px] font-medium disabled:opacity-45"
        >
          <span>{choice.label}</span>
        </button>
      ))}
    </div>
  );
}

interface LiveToolActivity {
  callId: string;
  name: string;
  label: string;
  activity?: string;
  status: "running" | "done" | "error";
  summary?: string;
}

export function BotPage() {
  const user = useApp((s) => s.user);
  const projects = useApp((s) => s.projects);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [messages, setMessages] = useState<BotMessage[]>([]);
  const [summary, setSummary] = useState("");
  const [compactedCount, setCompactedCount] = useState(0);
  const [lastCompactedAt, setLastCompactedAt] = useState<number | null>(null);
  const [compactedUntilAt, setCompactedUntilAt] = useState<number | null>(null);
  const [retentionHours, setRetentionHours] = useState(48);
  const [models, setModels] = useState<BotModelOption[]>([]);
  const [selectedModel, setSelectedModel] = useState<BotModelSelection | null>(null);
  const [persona, setPersona] = useState<BotPersonaConfig>(DEFAULT_BOT_PERSONA);
  const [personaSaving, setPersonaSaving] = useState(false);
  const [personaError, setPersonaError] = useState("");
  const [crons, setCrons] = useState<BotCronJob[]>([]);
  const [memoryStats, setMemoryStats] = useState<BotMemoryStats>({
    activeCount: 0,
    pinnedCount: 0,
    episodeCount: 0,
    autoExtract: true,
  });
  const [memoryItems, setMemoryItems] = useState<BotMemoryItem[]>([]);
  const [memoryEpisodes, setMemoryEpisodes] = useState<BotMemoryEpisode[]>([]);
  const [memoriesLoading, setMemoriesLoading] = useState(false);
  const [consolidating, setConsolidating] = useState(false);
  const [consolidateNotice, setConsolidateNotice] = useState("");
  const [memoryError, setMemoryError] = useState("");
  const [archivedMemories, setArchivedMemories] = useState<BotMemoryItem[]>([]);
  const [uiPrefs, setUiPrefs] = useState<BotUiPrefs>(() => loadBotUiPrefs());

  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailsView, setDetailsView] = useState<"overview" | "persona" | "memory" | "crons">(
    "overview",
  );
  const [memoryFlash, setMemoryFlash] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);

  // Cron form state inside details drawer
  const [cronName, setCronName] = useState("");
  const [cronExpr, setCronExpr] = useState("0 9 * * *");
  const [cronPrompt, setCronPrompt] = useState("");
  const [cronBusy, setCronBusy] = useState(false);
  const [runningCronId, setRunningCronId] = useState<string | null>(null);
  const [cronError, setCronError] = useState("");

  const [input, setInput] = useState("");
  const [composing, setComposing] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [streamingContent, setStreamingContent] = useState("");
  const [streamingReasoning, setStreamingReasoning] = useState("");
  const [liveTools, setLiveTools] = useState<LiveToolActivity[]>([]);
  const [liveTasks, setLiveTasks] = useState<BotDispatchedTaskRef[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<Array<{ id: string; text: string }>>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [clearDialog, setClearDialog] = useState<"messages" | "memory" | null>(null);
  const [clearing, setClearing] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [readingPill, setReadingPill] = useState<{
    messageId: string;
    activeHeadingIndex: number;
    headings: Array<{ id: string; text: string; level: number }>;
  } | null>(null);
  const [readingMenuOpen, setReadingMenuOpen] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const plusMenuRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const stickToBottomRef = useRef(true);
  const readingRafRef = useRef<number>(0);
  const steerTextRef = useRef<string | null>(null);

  const handleChangeUiPrefs = useCallback((next: BotUiPrefs) => {
    setUiPrefs(next);
    saveBotUiPrefs(next);
  }, []);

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

  const loadMemories = useCallback(async (opts: { silent?: boolean } = {}) => {
    if (!opts.silent) setMemoriesLoading(true);
    setMemoryError("");
    try {
      const snap = await fetchBotMemories();
      setMemoryItems(snap.memories);
      setArchivedMemories(snap.archivedMemories ?? []);
      setMemoryEpisodes(snap.episodes);
      setMemoryStats(snap.stats);
      setSummary(snap.legacySummary ?? "");
    } catch (err) {
      setMemoryError(err instanceof Error ? err.message : "加载记忆列表失败");
    } finally {
      setMemoriesLoading(false);
    }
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
      setCompactedUntilAt(snapshot.compactedUntilAt ?? null);
      setRetentionHours(snapshot.retentionHours);
      setModels(snapshot.models);
      setSelectedModel(snapshot.model);
      if (snapshot.persona) {
        setPersona(snapshot.persona);
      }
      setCrons(snapshot.crons ?? []);
      if (snapshot.memoryStats) {
        setMemoryStats(snapshot.memoryStats);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载个人助手失败");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadStream();
    const unsubscribe = subscribeBotEvents({
      onMessageAppended: (message) => {
        setMessages((prev) =>
          prev.some((item) => item.id === message.id) ? prev : [...prev, message],
        );
      },
      onCronsChanged: (nextCrons) => {
        setCrons(nextCrons);
      },
      onMemoryUpdated: () => {
        flashMemoryUpdated();
        void loadMemories({ silent: true });
      },
    });
    return () => {
      unsubscribe();
      abortRef.current?.abort();
    };
  }, [loadStream, loadMemories, flashMemoryUpdated]);

  useEffect(() => {
    if (detailsOpen && detailsView === "memory") {
      void loadMemories();
    }
  }, [detailsOpen, detailsView, loadMemories]);

  useEffect(() => {
    if (stickToBottomRef.current) {
      scrollToBottom("auto");
    }
  }, [messages, streamingContent, streamingReasoning, liveTools, liveTasks, scrollToBottom]);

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
    el.style.height = "0px";
    const measured = Math.max(el.scrollHeight, 32);
    const clamped = Math.min(measured, 168);
    el.style.height = `${clamped}px`;
    el.style.overflowY = measured > 168 ? "auto" : "hidden";
  }, []);

  useEffect(() => {
    adjustTextareaHeight();
  }, [input, adjustTextareaHeight]);

  const computeReadingPill = useCallback(() => {
    const container = scrollRef.current;
    if (!container || streaming) {
      setReadingPill(null);
      setReadingMenuOpen(false);
      return;
    }
    const cRect = container.getBoundingClientRect();
    const visibleTop = cRect.top + 68;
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
    const nextTop = container.scrollTop + (tRect.top - cRect.top) - 76;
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

  const handleSavePersona = async (next: BotPersonaConfig) => {
    if (personaSaving) return;
    setPersonaSaving(true);
    setPersonaError("");
    try {
      const res = await updateBotPersona(next);
      setPersona(res.persona);
    } catch (err) {
      setPersonaError(err instanceof Error ? err.message : "保存说话风格失败");
      throw err;
    } finally {
      setPersonaSaving(false);
    }
  };

  const handleStop = () => {
    abortRef.current?.abort();
  };

  const handleSend = async (rawText?: string, opts?: { steer?: boolean }) => {
    const text = (rawText ?? input).trim();
    if (!text) return;
    if (models.length === 0) {
      setError("尚未配置可用的模型，请先在「设置 → 模型」中添加模型");
      setDetailsOpen(true);
      setDetailsView("overview");
      return;
    }

    // 回复进行中允许像微信一样连发：默认自动排入队列，也可一键「插话」打断重答
    if (streaming && !opts?.steer) {
      setQueuedMessages((prev) => [
        ...prev,
        { id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, text },
      ]);
      if (rawText === undefined) setInput("");
      return;
    }

    if (streaming && opts?.steer) {
      steerTextRef.current = text;
      if (rawText === undefined) setInput("");
      abortRef.current?.abort();
      return;
    }

    setError("");
    setPlusMenuOpen(false);
    if (rawText === undefined) setInput("");
    setStreaming(true);
    setStreamingContent("");
    setStreamingReasoning("");
    setLiveTools([]);
    setLiveTasks([]);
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
        { content: text, model: selectedModel, steer: opts?.steer },
        {
          onInit: (init) => {
            userMsgPersisted = true;
            setSelectedModel(init.model);
            setSummary(init.summary);
            setCompactedCount(init.compactedCount);
            setLastCompactedAt(init.lastCompactedAt);
            if (init.compactedUntilAt !== undefined) {
              setCompactedUntilAt(init.compactedUntilAt ?? null);
            }
            if (init.memoryStats) setMemoryStats(init.memoryStats);
            if (init.compactedNow > 0) flashMemoryUpdated();
            setMessages((prev) =>
              prev.map((item) => (item.id === optimisticId ? init.userMessage : item)),
            );
          },
          onReasoning: (delta) => {
            setStreamingReasoning((prev) => prev + delta);
          },
          onDelta: (delta) => {
            setStreamingContent((prev) => prev + delta);
          },
          onMessageCommit: ({ message }) => {
            setMessages((prev) =>
              prev.some((item) => item.id === message.id)
                ? prev.map((item) => (item.id === message.id ? message : item))
                : [...prev, message],
            );
            setStreamingContent("");
          },
          onToolStart: (ev) => {
            setLiveTools((prev) => [
              ...prev,
              {
                callId: ev.callId,
                name: ev.name,
                label: ev.label,
                activity: ev.activity,
                status: "running",
              },
            ]);
          },
          onToolEnd: (ev) => {
            setLiveTools((prev) =>
              prev.map((item) =>
                item.callId === ev.callId
                  ? {
                      ...item,
                      status: ev.ok ? "done" : "error",
                      summary: ev.summary,
                    }
                  : item,
              ),
            );
            if (ev.dispatchedTask) {
              setLiveTasks((prev) => [...prev, ev.dispatchedTask!]);
            }
          },
          onDone: (done) => {
            receivedDone = true;
            const incoming =
              done.assistantMessages && done.assistantMessages.length > 0
                ? done.assistantMessages
                : [done.assistantMessage];
            setMessages((prev) => {
              const next = [...prev];
              for (const msg of incoming) {
                const idx = next.findIndex((item) => item.id === msg.id);
                if (idx >= 0) next[idx] = msg;
                else next.push(msg);
              }
              return next;
            });
            if (done.memoryStats) setMemoryStats(done.memoryStats);
            if (done.memoryUpdated) {
              flashMemoryUpdated();
              void loadMemories({ silent: true });
            }
            setStreamingContent("");
            setStreamingReasoning("");
            setLiveTools([]);
            setLiveTasks([]);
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
        setLiveTools([]);
        setLiveTasks([]);
      }
      textareaRef.current?.focus();
    }
  };

  // 流式结束后自动衔接「插话」或「待发送队列」里的消息
  useEffect(() => {
    if (streaming) return;
    const pendingSteer = steerTextRef.current;
    if (pendingSteer) {
      steerTextRef.current = null;
      void handleSend(pendingSteer, { steer: true });
      return;
    }
    if (queuedMessages.length > 0) {
      const combined = queuedMessages.map((q) => q.text).join("\n");
      setQueuedMessages([]);
      void handleSend(combined);
    }
  }, [streaming, queuedMessages]);

  const handleSteerQueued = (itemId?: string) => {
    if (itemId) {
      const target = queuedMessages.find((q) => q.id === itemId);
      if (!target) return;
      setQueuedMessages((prev) => prev.filter((q) => q.id !== itemId));
      void handleSend(target.text, { steer: true });
      return;
    }
    if (queuedMessages.length > 0) {
      const combined = queuedMessages.map((q) => q.text).join("\n");
      setQueuedMessages([]);
      void handleSend(combined, { steer: true });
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
        setCompactedUntilAt(res.compactedUntilAt ?? null);
        setMemoryItems([]);
        setArchivedMemories([]);
        setMemoryEpisodes([]);
        if (res.memoryStats) {
          setMemoryStats(res.memoryStats);
        } else {
          setMemoryStats((prev) => ({ ...prev, activeCount: 0, pinnedCount: 0, episodeCount: 0 }));
        }
        setDetailsView("overview");
      } else {
        const res = await clearBotMessages(false);
        setMessages([]);
        setReadingPill(null);
        setReadingMenuOpen(false);
        setQueuedMessages([]);
        setSummary(res.summary);
        setCompactedCount(res.compactedCount);
        setLastCompactedAt(res.lastCompactedAt);
        setCompactedUntilAt(res.compactedUntilAt ?? null);
      }
      setClearDialog(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "清理失败");
    } finally {
      setClearing(false);
    }
  };

  const handleCreateCron = async (event: React.FormEvent) => {
    event.preventDefault();
    if (cronBusy) return;
    setCronBusy(true);
    setCronError("");
    try {
      const { job } = await createBotCron({
        name: cronName,
        cronExpr,
        prompt: cronPrompt,
        enabled: true,
      });
      setCrons((prev) => [job, ...prev.filter((item) => item.id !== job.id)]);
      setCronName("");
      setCronPrompt("");
    } catch (err) {
      setCronError(err instanceof Error ? err.message : "创建定时任务失败");
    } finally {
      setCronBusy(false);
    }
  };

  const handleToggleCron = async (job: BotCronJob) => {
    setCronError("");
    try {
      const { job: updated } = await updateBotCron(job.id, { enabled: !job.enabled });
      setCrons((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    } catch (err) {
      setCronError(err instanceof Error ? err.message : "更新定时任务失败");
    }
  };

  const handleDeleteCron = async (jobId: string) => {
    setCronError("");
    try {
      await deleteBotCron(jobId);
      setCrons((prev) => prev.filter((item) => item.id !== jobId));
    } catch (err) {
      setCronError(err instanceof Error ? err.message : "删除定时任务失败");
    }
  };

  const handleRunCronNow = async (jobId: string) => {
    if (runningCronId) return;
    setRunningCronId(jobId);
    setCronError("");
    try {
      const { job: updated } = await runBotCronNow(jobId);
      setCrons((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    } catch (err) {
      setCronError(err instanceof Error ? err.message : "立即运行失败");
    } finally {
      setRunningCronId(null);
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

  const handleConsolidateMemories = async () => {
    if (consolidating) return;
    setConsolidating(true);
    setMemoryError("");
    setConsolidateNotice("");
    try {
      const res = await consolidateBotMemories();
      setMemoryStats(res.stats);
      if (typeof res.compactedCount === "number") setCompactedCount(res.compactedCount);
      if (res.lastCompactedAt !== undefined) setLastCompactedAt(res.lastCompactedAt ?? null);
      if (res.compactedUntilAt !== undefined) setCompactedUntilAt(res.compactedUntilAt ?? null);
      const { added, updated, invalidated, processedMessages, error: cErr } = res.consolidation;
      if (cErr) {
        setMemoryError(`整理失败：${cErr}`);
      } else {
        const parts: string[] = [];
        if (added > 0) parts.push(`新增 ${added} 条`);
        if (updated > 0) parts.push(`更新 ${updated} 条`);
        if (invalidated > 0) parts.push(`归档 ${invalidated} 条`);
        if (res.compaction.compactedCount > 0) {
          parts.push(`归档 ${res.compaction.compactedCount} 条 48h 历史消息`);
        }
        setConsolidateNotice(
          parts.length > 0
            ? `整理完成：${parts.join("，")}`
            : processedMessages > 0
              ? `已检查 ${processedMessages} 条近期消息，暂无需新增记忆`
              : "近期消息均已整理完毕",
        );
      }
      await loadMemories({ silent: true });
    } catch (err) {
      setMemoryError(err instanceof Error ? err.message : "整理记忆失败");
    } finally {
      setConsolidating(false);
    }
  };

  const handleToggleAutoExtract = async (next: boolean) => {
    setMemoryError("");
    setMemoryStats((prev) => ({ ...prev, autoExtract: next }));
    try {
      const res = await updateBotMemorySettings(next);
      setMemoryStats(res.stats);
    } catch (err) {
      setMemoryStats((prev) => ({ ...prev, autoExtract: !next }));
      setMemoryError(err instanceof Error ? err.message : "更新设置失败");
    }
  };

  const handleCreateMemoryItem = async (input: {
    content: string;
    category: BotMemoryCategory;
    scopeProjectId?: string | null;
    tags?: string[];
    pinned?: boolean;
    expiresDate?: string | null;
  }) => {
    setMemoryError("");
    try {
      const res = await createBotMemory(input);
      setMemoryItems((prev) => [res.memory, ...prev.filter((m) => m.id !== res.memory.id)]);
      setMemoryStats(res.stats);
    } catch (err) {
      setMemoryError(err instanceof Error ? err.message : "添加记忆失败");
      throw err;
    }
  };

  const handleUpdateMemoryItem = async (
    id: string,
    patch: {
      content?: string;
      category?: BotMemoryCategory;
      scopeProjectId?: string | null;
      clearScopeProject?: boolean;
      tags?: string[];
      pinned?: boolean;
      expiresDate?: string | null;
      clearExpiresAt?: boolean;
    },
  ) => {
    setMemoryError("");
    try {
      const res = await updateBotMemory(id, patch);
      setMemoryItems((prev) => prev.map((m) => (m.id === res.memory.id ? res.memory : m)));
      setMemoryStats(res.stats);
    } catch (err) {
      setMemoryError(err instanceof Error ? err.message : "更新记忆失败");
      throw err;
    }
  };

  const handleDeleteMemoryItem = async (id: string) => {
    setMemoryError("");
    try {
      await deleteBotMemory(id);
      setMemoryItems((prev) => prev.filter((m) => m.id !== id));
      await loadMemories({ silent: true });
    } catch (err) {
      setMemoryError(err instanceof Error ? err.message : "删除记忆失败");
    }
  };

  const handleRestoreMemoryItem = async (id: string) => {
    setMemoryError("");
    try {
      const res = await restoreBotMemory(id);
      setArchivedMemories((prev) => prev.filter((m) => m.id !== id));
      setMemoryItems((prev) => [res.memory, ...prev.filter((m) => m.id !== res.memory.id)]);
      setMemoryStats(res.stats);
      await loadMemories({ silent: true });
    } catch (err) {
      setMemoryError(err instanceof Error ? err.message : "恢复记忆失败");
    }
  };

  const handleDeleteMemoryEpisode = async (id: string) => {
    setMemoryError("");
    try {
      await deleteBotMemoryEpisode(id);
      setMemoryEpisodes((prev) => prev.filter((ep) => ep.id !== id));
      await loadMemories({ silent: true });
    } catch (err) {
      setMemoryError(err instanceof Error ? err.message : "删除归档失败");
    }
  };

  const openDrawerSection = (view: "overview" | "persona" | "memory" | "crons") => {
    setPlusMenuOpen(false);
    setDetailsOpen(true);
    setDetailsView(view);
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
  const hasMemory =
    memoryStats.activeCount > 0 || memoryStats.episodeCount > 0 || Boolean(summary.trim());
  const hasStructuredMemory = memoryStats.activeCount > 0 || memoryStats.episodeCount > 0;
  const activeCronCount = crons.filter((c) => c.enabled).length;

  const compactedBoundaryIndex = useMemo(() => {
    if (compactedUntilAt == null || messages.length === 0) return -1;
    let lastIdx = -1;
    for (let i = 0; i < messages.length; i += 1) {
      if (messages[i]!.createdAt <= compactedUntilAt) {
        lastIdx = i;
      } else {
        break;
      }
    }
    return lastIdx;
  }, [messages, compactedUntilAt]);

  const showTopCompactedDivider =
    compactedBoundaryIndex === -1 && compactedCount > 0 && messages.length > 0;

  const { dispatchedCardThreadIds, latestTaskStatusByThreadId } = useMemo(() => {
    const dispatchedIds = new Set<string>();
    const statusMap = new Map<string, BotDispatchedTaskRef["status"]>();
    for (const msg of messages) {
      const tasks = msg.meta?.tasks;
      if (!tasks || tasks.length === 0) continue;
      if (msg.meta?.kind === "task_dispatched") {
        for (const t of tasks) {
          dispatchedIds.add(t.threadId);
          if (!statusMap.has(t.threadId)) statusMap.set(t.threadId, t.status);
        }
      } else if (msg.meta?.kind === "task_result") {
        for (const t of tasks) {
          statusMap.set(t.threadId, t.status);
        }
      }
    }
    return {
      dispatchedCardThreadIds: dispatchedIds,
      latestTaskStatusByThreadId: statusMap,
    };
  }, [messages]);

  const pendingLiveTasks = useMemo(
    () => liveTasks.filter((task) => !dispatchedCardThreadIds.has(task.threadId)),
    [liveTasks, dispatchedCardThreadIds],
  );

  const lastMessageIsNormalAssistant = useMemo(() => {
    const last = messages.at(-1);
    if (!last || last.role !== "assistant") return false;
    const kind = last.meta?.kind;
    return kind !== "cron" && kind !== "task_dispatched" && kind !== "task_result";
  }, [messages]);

  const messageRows = useMemo(() => {
    const isSpecialKind = (m: BotMessage) =>
      m.meta?.kind === "cron" ||
      m.meta?.kind === "task_dispatched" ||
      m.meta?.kind === "task_result";
    const sameAssistantBurst = (a: BotMessage, b: BotMessage, bShowTime: boolean, aIdx: number) => {
      if (aIdx === compactedBoundaryIndex) return false;
      if (bShowTime || a.role !== "assistant" || b.role !== "assistant") return false;
      if (isSpecialKind(a) || isSpecialKind(b)) return false;
      if (a.meta?.turnId && b.meta?.turnId) {
        return a.meta.turnId === b.meta.turnId;
      }
      return b.createdAt - a.createdAt < BUBBLE_GROUP_GAP_MS;
    };

    const showTimes = messages.map((msg, idx) => {
      const prev = idx > 0 ? messages[idx - 1] : undefined;
      return (
        !prev ||
        !sameCalendarDay(prev.createdAt, msg.createdAt) ||
        msg.createdAt - prev.createdAt >= TIMESTAMP_GAP_MS
      );
    });

    return messages.map((msg, idx) => {
      const prev = idx > 0 ? messages[idx - 1] : undefined;
      const next = idx + 1 < messages.length ? messages[idx + 1] : undefined;
      const showTime = showTimes[idx]!;
      const groupedWithPrev = Boolean(prev && sameAssistantBurst(prev, msg, showTime, idx - 1));
      const groupedWithNext = Boolean(next && sameAssistantBurst(msg, next, showTimes[idx + 1]!, idx));
      const isLastMessage = idx === messages.length - 1;
      const showCompactedDividerAfter = idx === compactedBoundaryIndex;
      return {
        msg,
        showTime,
        groupedWithPrev,
        groupedWithNext,
        isLastMessage,
        showCompactedDividerAfter,
      };
    });
  }, [messages, compactedBoundaryIndex]);

  const renderCompactedDivider = () => (
    <div className="my-4 flex items-center gap-3 select-none">
      <div className="h-px flex-1 bg-[var(--bt-line)]" />
      <button
        type="button"
        onClick={() => openDrawerSection("memory")}
        className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11.5px] text-[var(--bt-ink-3)] transition-colors hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink-2)]"
      >
        <span>以上消息已压缩</span>
      </button>
      <div className="h-px flex-1 bg-[var(--bt-line)]" />
    </div>
  );

  return (
    <div className="dsb-root relative flex h-full min-h-0 w-full overflow-hidden">
      {/* 左侧主对话区 */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {/* 顶部居中悬浮玻璃胶囊 */}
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

        {/* 长回复阅读胶囊（仅滚到长回复中间时出现，平时完全隐身） */}
        {readingPill && (
          <div className="pointer-events-none absolute inset-x-0 top-[64px] z-20 px-4 sm:px-6">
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
                    <ArrowUp className="size-3.5 shrink-0" strokeWidth={1.8} />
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
                        <ChevronDown className="size-3 shrink-0" strokeWidth={1.8} />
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
                              "block w-full truncate rounded-[7px] py-1.5 pr-2.5 text-left text-[12px] transition-colors hover:bg-[var(--bt-hover)]",
                              active
                                ? "font-medium text-[var(--bt-accent)]"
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
          className="min-h-0 flex-1 overflow-y-auto px-4 pt-[72px] pb-32 sm:px-6"
        >
          <div className="mx-auto flex w-full max-w-[748px] flex-col">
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
                      onClick={() => openDrawerSection("memory")}
                      className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] text-[var(--bt-ink-3)] transition-colors hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink-2)]"
                    >
                      <BookOpen className="size-3.5 text-[var(--bt-accent)]" strokeWidth={1.8} />
                      <span>
                        {memoryStats.activeCount > 0
                          ? `已沉淀 ${memoryStats.activeCount} 条长期记忆${memoryStats.episodeCount > 0 ? ` · ${memoryStats.episodeCount} 段历史归档` : ""}`
                          : `已归档 ${memoryStats.episodeCount} 段历史对话`}
                      </span>
                      <ChevronRight className="size-3" />
                    </button>
                  </div>
                )}

                {showTopCompactedDivider && renderCompactedDivider()}

                {/* 空流时展示简洁的 IM 双气泡开场 */}
                {messages.length === 0 && !streaming && (
                  <div className="flex flex-col gap-3">
                    <div className="py-1 text-center text-[12px] text-[var(--bt-ink-3)]">
                      {formatTimestampLabel(Date.now())}
                    </div>

                    <div className="flex flex-col items-start gap-1">
                      <div className="dsb-bot-bubble dsb-bot-bubble-top max-w-[82%]">
                        嗨，有啥事直接说就行。
                      </div>
                      <div className="dsb-bot-bubble dsb-bot-bubble-bot max-w-[82%]">
                        搜资料、翻你之前的 Coding Agent 记录、定提醒，或者直接派后台改代码都找我。
                      </div>

                      {models.length === 0 ? (
                        <div className="mt-2 rounded-[12px] border border-[var(--bt-line-2)] bg-[var(--bt-card)] px-3.5 py-2.5 text-[13px] text-[var(--bt-ink-2)]">
                          尚未配置可用模型。
                          {user?.role === "admin" ? (
                            <>
                              请前往{" "}
                              <Link
                                to="/settings/providers"
                                className="font-medium text-[var(--bt-accent)] underline underline-offset-2"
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
                        <div className="mt-2 flex flex-wrap gap-1.5">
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
                          "flex flex-col gap-2",
                          idx === 0 ? "" : groupedWithPrev ? "mt-1" : "mt-3",
                        )}
                      >
                        {showTime && (
                          <div className="pt-2 pb-0.5 text-center text-[12px] text-[var(--bt-ink-3)] tabular-nums">
                            {formatTimestampLabel(msg.createdAt)}
                          </div>
                        )}

                        {msg.role === "user" ? (
                          <div className="flex justify-end">
                            <div
                              style={{ maxWidth: `${Math.min(92, uiPrefs.bubbleWidth)}%` }}
                              className="dsb-user-bubble whitespace-pre-wrap"
                            >
                              {msg.content}
                            </div>
                          </div>
                        ) : (
                          <div className="group flex flex-col items-start">
                            {/* 定时任务 / 任务派发 / 任务回调来源标签 */}
                            {msg.meta?.kind === "cron" && msg.meta.cron && (
                              <div className="mb-1 inline-flex items-center gap-1.5 text-[12px] text-[var(--bt-ink-3)]">
                                <Clock className="size-3.5 text-[var(--bt-accent)]" strokeWidth={1.8} />
                                <span>定时推送 · {msg.meta.cron.jobName}</span>
                              </div>
                            )}
                            {msg.meta?.kind === "task_dispatched" && (
                              <div className="mb-1 inline-flex items-center gap-1.5 text-[12px] text-[var(--bt-ink-3)]">
                                <Terminal className="size-3.5 text-[var(--bt-accent)]" strokeWidth={1.8} />
                                <span>已提交 Coding Agent 任务</span>
                              </div>
                            )}
                            {msg.meta?.kind === "task_result" && (
                              <div className="mb-1 inline-flex items-center gap-1.5 text-[12px] text-[var(--bt-ink-3)]">
                                <Terminal className="size-3.5 text-[var(--bt-accent)]" strokeWidth={1.8} />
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
                                    <span className="font-medium text-[var(--bt-ink)]">{BOT_NAME}</span>
                                    <span className="tabular-nums">{timeFormatter.format(new Date(msg.createdAt))}</span>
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
                                    style={{ maxWidth: `${uiPrefs.flatWidth}%` }}
                                    className="relative w-full text-[14.5px] leading-[1.68] text-[var(--bt-ink)]"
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
                                        <Check className="size-3.5 text-[var(--bt-accent)]" strokeWidth={2} />
                                      ) : (
                                        <Copy className="size-3.5" strokeWidth={1.8} />
                                      )}
                                    </button>
                                  </div>
                                ) : (
                                  <div
                                    data-bot-assistant-msg={msg.id}
                                    style={{ maxWidth: `${uiPrefs.bubbleWidth}%` }}
                                    className="flex items-end gap-1.5"
                                  >
                                    <div className={cn("dsb-bot-bubble min-w-0", bubbleRadiusClass)}>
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
                                  onSelect={(choice) => void handleSend(choice.value)}
                                />
                              )}
                          </div>
                        )}

                        {showCompactedDividerAfter && renderCompactedDivider()}
                      </div>
                    );
                  },
                )}

                {/* 正在流式生成的回复 */}
                {streaming && (
                  <div
                    className={cn(
                      "flex flex-col items-start",
                      lastMessageIsNormalAssistant ? "mt-1" : "mt-3",
                    )}
                  >
                    {liveTools.length > 0 &&
                      (!streamingContent || liveTools.some((t) => t.status === "running")) && (
                        <div className="mb-1.5 inline-flex items-center gap-1.5 text-[12.5px] leading-5 text-[var(--bt-ink-3)]">
                          <Loader2 className="size-3.5 animate-spin text-[var(--bt-accent)]" />
                          <span>{describeLiveActivity(liveTools)}</span>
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
                          <Loader2 className="size-3.5 animate-spin text-[var(--bt-accent)]" />
                          <span>正在思考…</span>
                        </div>
                      )}
                    {streamingContent ? (
                      uiPrefs.layout === "flat" ? (
                        <div
                          style={{ maxWidth: `${uiPrefs.flatWidth}%` }}
                          className="w-full text-[14.5px] leading-[1.68] text-[var(--bt-ink)]"
                        >
                          <Markdown>{streamingContent}</Markdown>
                        </div>
                      ) : (
                        <div
                          style={{ maxWidth: `${uiPrefs.bubbleWidth}%` }}
                          className={cn(
                            "dsb-bot-bubble",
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
            <ArrowDown className="size-4" strokeWidth={1.8} />
          </button>
        )}

        {/* 底部渐隐区 + DS-Bot 胶囊输入框 */}
        <div className="dsb-fade-bottom pointer-events-none absolute inset-x-0 bottom-0 z-20 px-3 pt-5 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:px-6 sm:pt-6 sm:pb-5">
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

            {/* 连发消息队列条（回复中发消息自动排队，可一键「插话」打断重答） */}
            {queuedMessages.length > 0 && (
              <div className="dsb-detail-card mb-2 space-y-1.5 px-3 py-2 shadow-sm">
                <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--bt-ink-3)]">
                  <span>待发送队列（{queuedMessages.length} 条 · 回复完自动发出）</span>
                  <button
                    type="button"
                    onClick={() => handleSteerQueued()}
                    className="font-medium text-[var(--bt-accent)] hover:underline"
                  >
                    立刻插话
                  </button>
                </div>
                <div className="space-y-1">
                  {queuedMessages.map((q) => (
                    <div
                      key={q.id}
                      className="flex items-center justify-between gap-2 rounded-[8px] bg-[var(--bt-hover)]/70 px-2.5 py-1 text-[12.5px] text-[var(--bt-ink)]"
                    >
                      <span className="min-w-0 flex-1 truncate">{q.text}</span>
                      <button
                        type="button"
                        title="移出队列"
                        aria-label="移出队列"
                        onClick={() =>
                          setQueuedMessages((prev) => prev.filter((item) => item.id !== q.id))
                        }
                        className="shrink-0 text-[var(--bt-ink-3)] hover:text-[var(--bt-ink)]"
                      >
                        <X className="size-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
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
                      onClick={() => openDrawerSection("persona")}
                      className="flex w-full items-center gap-2 rounded-[8px] px-2.5 py-2 text-left text-[13px] text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
                    >
                      <SlidersHorizontal className="size-3.5 text-[var(--bt-ink-2)]" strokeWidth={1.8} />
                      <span>调整说话风格</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => openDrawerSection("memory")}
                      className="flex w-full items-center gap-2 rounded-[8px] px-2.5 py-2 text-left text-[13px] text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
                    >
                      <BookOpen className="size-3.5 text-[var(--bt-ink-2)]" strokeWidth={1.8} />
                      <span>查看长期记忆</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => openDrawerSection("crons")}
                      className="flex w-full items-center gap-2 rounded-[8px] px-2.5 py-2 text-left text-[13px] text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
                    >
                      <Clock className="size-3.5 text-[var(--bt-ink-2)]" strokeWidth={1.8} />
                      <span>管理定时任务</span>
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
                    void handleSend(undefined, event.altKey ? { steer: true } : undefined);
                  }
                }}
                placeholder={
                  loading
                    ? "正在加载对话…"
                    : models.length === 0
                      ? "请先在「设置 → 模型」中配置模型"
                      : streaming
                        ? "继续发一句（回车排队，或点插话打断）"
                        : `给 ${BOT_NAME} 发消息`
                }
                className="m-0 block max-h-[168px] min-h-[32px] min-w-0 flex-1 resize-none self-center bg-transparent py-[5px] text-[14px] leading-[22px] text-[var(--bt-ink)] outline-none placeholder:leading-[22px] placeholder:text-[var(--bt-ink-3)]"
              />

              {streaming ? (
                <div className="flex shrink-0 items-center gap-1.5">
                  {input.trim() && models.length > 0 && (
                    <>
                      <button
                        type="button"
                        title="打断当前回复并立刻改口回答"
                        onClick={() => void handleSend(undefined, { steer: true })}
                        className="h-8 rounded-full border border-[var(--bt-accent)]/40 bg-[var(--bt-accent-soft)] px-2.5 text-[12px] font-medium text-[var(--bt-accent)] transition-colors hover:bg-[var(--bt-accent)] hover:text-white"
                      >
                        插话
                      </button>
                      <button
                        type="button"
                        aria-label="排入待发送队列"
                        title="排入队列（当前说完自动发送）"
                        onClick={() => void handleSend()}
                        className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--bt-accent)] text-white transition-colors hover:bg-[var(--bt-accent-hover)]"
                      >
                        <ArrowUp className="size-4" strokeWidth={2.2} />
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    aria-label="停止生成"
                    title="停止生成"
                    onClick={handleStop}
                    className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--bt-user)] text-[var(--bt-user-ink)] transition-opacity hover:opacity-85"
                  >
                    <Square className="size-3 fill-current" />
                  </button>
                </div>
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

      {/* 右侧 DS-Bot 风格详情抽屉（模型、记忆、状态、定时任务，不支持新建机器人） */}
      {detailsOpen && (
        <aside
          aria-label="个人助手详情"
          className="fixed inset-y-0 right-0 z-40 flex w-[min(90vw,336px)] shrink-0 flex-col border-l border-[var(--bt-line)] bg-[var(--bt-panel)] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] lg:static lg:z-auto lg:w-[328px] lg:pt-0 lg:pb-0"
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
                <section className="mb-5">
                  <div className="mb-2 text-[12px] font-medium text-[var(--bt-ink-2)]">模型</div>
                  {loading && models.length === 0 ? (
                    <div className="dsb-detail-card flex items-center gap-2 px-3.5 py-3 text-[12.5px] leading-5 text-[var(--bt-ink-3)]">
                      <Loader2 className="size-3.5 animate-spin" />
                      <span>正在加载模型…</span>
                    </div>
                  ) : models.length === 0 ? (
                    <div className="dsb-detail-card px-3.5 py-3 text-[12.5px] leading-5 text-[var(--bt-ink-2)]">
                      暂未配置模型。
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
                      <SelectTrigger
                        aria-label="选择个人助手模型"
                        className="dsb-detail-card w-full justify-between px-3.5 py-2.5 text-left shadow-none hover:bg-[var(--bt-hover)] data-[size=default]:h-auto"
                      >
                        <span className="sr-only">
                          <SelectValue placeholder="选择模型" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13.5px] leading-5 font-medium text-[var(--bt-ink)]">
                            {selectedModelOption?.modelId ?? "选择模型"}
                          </div>
                          <div className="truncate text-[12px] leading-4 text-[var(--bt-ink-3)]">
                            {selectedModelOption?.providerName ?? "模型服务"}
                          </div>
                        </div>
                      </SelectTrigger>
                      <SelectContent
                        position="popper"
                        sideOffset={6}
                        align="end"
                        className="z-[60] max-h-72 min-w-[var(--radix-select-trigger-width)]"
                      >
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

                {/* 说话风格区块 */}
                <section className="mb-5">
                  <div className="mb-2 text-[12px] font-medium text-[var(--bt-ink-2)]">说话风格</div>
                  <button
                    type="button"
                    onClick={() => {
                      setPersonaError("");
                      setDetailsView("persona");
                    }}
                    className="dsb-detail-card flex w-full items-center justify-between gap-2 px-3.5 py-3 text-left transition-colors hover:bg-[var(--bt-hover)]"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2 text-[13.5px] text-[var(--bt-ink)]">
                      <SlidersHorizontal
                        className="size-4 shrink-0 text-[var(--bt-ink-2)]"
                        strokeWidth={1.75}
                      />
                      <span className="truncate">
                        {getPersonaPresetName(persona.preset)}
                        {persona.multiBubble ? " · 多气泡" : " · 单气泡"}
                        {persona.customPrompt.trim() ? " · 已补充规则" : ""}
                      </span>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-0.5 text-[12.5px] text-[var(--bt-ink-3)]">
                      <span>调整</span>
                      <ChevronRight className="size-3.5" />
                    </span>
                  </button>
                </section>

                {/* 记忆区块 */}
                <section className="mb-5">
                  <div className="mb-2 text-[12px] font-medium text-[var(--bt-ink-2)]">记忆</div>
                  <button
                    type="button"
                    onClick={() => setDetailsView("memory")}
                    className="dsb-detail-card flex w-full items-center justify-between gap-2 px-3.5 py-3 text-left transition-colors hover:bg-[var(--bt-hover)]"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2 text-[13.5px] text-[var(--bt-ink)]">
                      <BookOpen className="size-4 shrink-0 text-[var(--bt-ink-2)]" strokeWidth={1.75} />
                      <span className="truncate">
                        {memoryStats.activeCount > 0 || memoryStats.episodeCount > 0
                          ? `${memoryStats.activeCount} 条记忆${memoryStats.pinnedCount > 0 ? ` · ${memoryStats.pinnedCount} 置顶` : ""}${memoryStats.episodeCount > 0 ? ` · ${memoryStats.episodeCount} 归档` : ""}`
                          : hasMemory
                            ? `已压缩 ${compactedCount} 条`
                            : "暂无长期记忆"}
                      </span>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-0.5 text-[12.5px] text-[var(--bt-ink-3)]">
                      <span>管理</span>
                      <ChevronRight className="size-3.5" />
                    </span>
                  </button>
                </section>

                {/* 定时任务区块（仿照 DS-Bot 详情抽屉） */}
                <section className="mb-5">
                  <div className="mb-2 text-[12px] font-medium text-[var(--bt-ink-2)]">定时任务</div>
                  <button
                    type="button"
                    onClick={() => setDetailsView("crons")}
                    className="dsb-detail-card flex w-full items-center justify-between gap-2 px-3.5 py-3 text-left transition-colors hover:bg-[var(--bt-hover)]"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2 text-[13.5px] text-[var(--bt-ink)]">
                      <Clock className="size-4 shrink-0 text-[var(--bt-ink-2)]" strokeWidth={1.75} />
                      <span className="truncate">
                        {crons.length > 0
                          ? `${activeCronCount} 个运行中 / 共 ${crons.length} 个`
                          : "还没有定时任务"}
                      </span>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-0.5 text-[12.5px] text-[var(--bt-ink-3)]">
                      <span>{crons.length > 0 ? "管理" : "去添加"}</span>
                      <ChevronRight className="size-3.5" />
                    </span>
                  </button>
                </section>

                {/* 对话状态区块 */}
                <section className="mb-5">
                  <div className="mb-2 text-[12px] font-medium text-[var(--bt-ink-2)]">状态</div>
                  <div className="space-y-2.5 text-[13px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[var(--bt-ink-2)]">对话消息</span>
                      <span className="tabular-nums text-[var(--bt-ink)]">{messages.length} 条</span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[var(--bt-ink-2)]">上下文窗口</span>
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
                    <span>清空对话消息</span>
                    <Trash2 className="size-3.5" strokeWidth={1.8} />
                  </button>
                </section>
              </div>
            </>
          ) : detailsView === "persona" ? (
            <BotPersonaPanel
              persona={persona}
              uiPrefs={uiPrefs}
              onChangeUiPrefs={handleChangeUiPrefs}
              saving={personaSaving}
              error={personaError}
              onBack={() => setDetailsView("overview")}
              onClose={() => setDetailsOpen(false)}
              onSave={handleSavePersona}
            />
          ) : detailsView === "memory" ? (
            <BotMemoryPanel
              memories={memoryItems}
              archivedMemories={archivedMemories}
              episodes={memoryEpisodes}
              stats={memoryStats}
              legacySummary={summary}
              compactedCount={compactedCount}
              retentionHours={retentionHours}
              loading={memoriesLoading}
              consolidating={consolidating}
              consolidateNotice={consolidateNotice}
              error={memoryError}
              streaming={streaming}
              projects={projects}
              onBack={() => setDetailsView("overview")}
              onClose={() => setDetailsOpen(false)}
              onConsolidate={handleConsolidateMemories}
              onToggleAutoExtract={handleToggleAutoExtract}
              onCreateMemory={handleCreateMemoryItem}
              onUpdateMemory={handleUpdateMemoryItem}
              onDeleteMemory={handleDeleteMemoryItem}
              onRestoreMemory={handleRestoreMemoryItem}
              onDeleteEpisode={handleDeleteMemoryEpisode}
              onClearAll={() => setClearDialog("memory")}
            />
          ) : (
            /* 定时任务子视图 */
            <>
              <div className="flex h-[56px] shrink-0 items-center justify-between gap-2 border-b border-[var(--bt-line)] px-3.5">
                <button
                  type="button"
                  onClick={() => setDetailsView("overview")}
                  className="inline-flex items-center gap-1 rounded-[8px] px-1.5 py-1 text-[13px] font-medium text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
                >
                  <ChevronLeft className="size-4" strokeWidth={1.8} />
                  <span>定时任务</span>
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
                  到期时自动在后台运行（支持联网搜索与历史会话检索）并主动推送进你的个人对话流。也可以直接在聊天里让助手帮你创建。
                </p>

                {cronError && (
                  <div className="mb-3 rounded-[10px] bg-red-50 px-3 py-2 text-[12px] text-red-700 dark:bg-red-950/50 dark:text-red-300">
                    {cronError}
                  </div>
                )}

                {/* 新建定时任务表单 */}
                <form onSubmit={(e) => void handleCreateCron(e)} className="dsb-detail-card mb-4 space-y-2.5 p-3">
                  <div className="text-[12px] font-medium text-[var(--bt-ink)]">新建定时推送</div>
                  <input
                    type="text"
                    value={cronName}
                    onChange={(e) => setCronName(e.target.value)}
                    placeholder="任务名称（如：每日 AI 早报）"
                    required
                    className="w-full rounded-[8px] border border-[var(--bt-line-2)] bg-transparent px-2.5 py-1.5 text-[12.5px] text-[var(--bt-ink)] outline-none focus:border-[var(--bt-accent)]"
                  />
                  <div>
                    <input
                      type="text"
                      value={cronExpr}
                      onChange={(e) => setCronExpr(e.target.value)}
                      placeholder="5 段 Cron：分 时 日 月 周"
                      required
                      className="w-full rounded-[8px] border border-[var(--bt-line-2)] bg-transparent px-2.5 py-1.5 font-mono text-[12px] text-[var(--bt-ink)] outline-none focus:border-[var(--bt-accent)]"
                    />
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {CRON_PRESETS.map((preset) => (
                        <button
                          key={preset.expr}
                          type="button"
                          onClick={() => setCronExpr(preset.expr)}
                          className={cn(
                            "rounded-full border px-2 py-0.5 text-[11px] transition-colors",
                            cronExpr === preset.expr
                              ? "border-[var(--bt-accent)] bg-[var(--bt-accent-soft)] text-[var(--bt-accent)]"
                              : "border-[var(--bt-line)] text-[var(--bt-ink-3)] hover:text-[var(--bt-ink)]",
                          )}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <textarea
                    rows={2}
                    value={cronPrompt}
                    onChange={(e) => setCronPrompt(e.target.value)}
                    placeholder="到期时要执行的内容（如：搜索今天最重要的 3 条 AI 新闻并用要点总结）"
                    required
                    className="w-full resize-none rounded-[8px] border border-[var(--bt-line-2)] bg-transparent px-2.5 py-1.5 text-[12.5px] leading-5 text-[var(--bt-ink)] outline-none focus:border-[var(--bt-accent)]"
                  />
                  <button
                    type="submit"
                    disabled={cronBusy || !cronName.trim() || !cronExpr.trim() || !cronPrompt.trim()}
                    className="flex h-8 w-full items-center justify-center rounded-[8px] bg-[var(--bt-accent)] text-[12.5px] font-medium text-white transition-colors hover:bg-[var(--bt-accent-hover)] disabled:opacity-45"
                  >
                    {cronBusy ? "创建中…" : "添加定时任务"}
                  </button>
                </form>

                {/* 已有定时任务列表 */}
                {crons.length === 0 ? (
                  <div className="dsb-detail-card px-4 py-6 text-center text-[12.5px] text-[var(--bt-ink-3)]">
                    暂无定时任务
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {crons.map((job) => (
                      <div key={job.id} className="dsb-detail-card space-y-1.5 p-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span
                                className={cn(
                                  "size-1.5 shrink-0 rounded-full",
                                  job.enabled ? "bg-emerald-500" : "bg-[var(--bt-ink-3)]",
                                )}
                              />
                              <span className="truncate text-[13px] font-medium text-[var(--bt-ink)]">
                                {job.name}
                              </span>
                            </div>
                            <div className="mt-0.5 font-mono text-[11.5px] text-[var(--bt-ink-3)]">
                              {job.cronExpr}
                              {job.enabled && job.nextRunAt
                                ? ` · 下次 ${dateTimeFormatter.format(new Date(job.nextRunAt))}`
                                : " · 已暂停"}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              title="立即运行一次"
                              aria-label="立即运行一次"
                              disabled={runningCronId !== null}
                              onClick={() => void handleRunCronNow(job.id)}
                              className="flex size-6 items-center justify-center rounded-md text-[var(--bt-ink-2)] hover:bg-[var(--bt-hover)] hover:text-[var(--bt-accent)] disabled:opacity-40"
                            >
                              {runningCronId === job.id ? (
                                <Loader2 className="size-3.5 animate-spin" />
                              ) : (
                                <Play className="size-3.5" strokeWidth={1.8} />
                              )}
                            </button>
                            <button
                              type="button"
                              title={job.enabled ? "暂停" : "启用"}
                              aria-label={job.enabled ? "暂停" : "启用"}
                              onClick={() => void handleToggleCron(job)}
                              className="flex size-6 items-center justify-center rounded-md text-[var(--bt-ink-2)] hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink)]"
                            >
                              {job.enabled ? (
                                <Pause className="size-3.5" strokeWidth={1.8} />
                              ) : (
                                <Check className="size-3.5" strokeWidth={1.8} />
                              )}
                            </button>
                            <button
                              type="button"
                              title="删除"
                              aria-label="删除"
                              onClick={() => void handleDeleteCron(job.id)}
                              className="flex size-6 items-center justify-center rounded-md text-[var(--bt-ink-3)] hover:bg-[var(--bt-hover)] hover:text-[var(--bt-danger)]"
                            >
                              <Trash2 className="size-3.5" strokeWidth={1.8} />
                            </button>
                          </div>
                        </div>

                        <p className="line-clamp-2 text-[12px] leading-5 text-[var(--bt-ink-2)]">
                          {job.prompt}
                        </p>

                        {job.lastRunAt && (
                          <div className="text-[11px] text-[var(--bt-ink-3)]">
                            上次执行：{dateTimeFormatter.format(new Date(job.lastRunAt))}
                            {job.lastStatus === "error" && job.lastError
                              ? ` · 失败：${job.lastError}`
                              : " · 成功"}
                          </div>
                        )}
                      </div>
                    ))}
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
            ? "将清空所有结构化长期记忆、历史情节归档及早期摘要，对话流中的历史消息会保留。"
            : hasMemory
              ? "将清空当前个人对话流中的所有消息，已沉淀的长期记忆与历史归档会保留。"
              : "将清空当前个人对话流中的所有消息，此操作不可恢复。"
        }
        confirmLabel={clearing ? "处理中…" : "确认清空"}
        destructive
        onConfirm={() => void handleConfirmClear()}
      />
    </div>
  );
}
