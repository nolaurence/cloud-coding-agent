import type {
  BotDispatchedTaskRef,
  BotMessage,
  BotModelSelection,
  BotToolTrace,
} from "../../lib/botClient";

export const BOT_NAME = "个人助手";
export const TIMESTAMP_GAP_MS = 15 * 60 * 1000;
export const BUBBLE_GROUP_GAP_MS = 2 * 60 * 1000;

export const STARTER_PROMPTS = [
  "今天 AI 圈最火的开源项目有啥",
  "看看我最近在 Coding Agent 里改了啥",
  "每天早上 9 点给我推个 AI 简报",
  "派个 Coding Agent 帮我排查项目问题",
];

export const CRON_PRESETS = [
  { label: "每天 09:00", expr: "0 9 * * *" },
  { label: "工作日 09:30", expr: "30 9 * * 1-5" },
  { label: "每小时", expr: "0 * * * *" },
];

export type BotDetailsView = "overview" | "persona" | "memory" | "crons";

export interface LiveToolActivity {
  callId: string;
  name: string;
  label: string;
  activity?: string;
  status: "running" | "done" | "error";
  summary?: string;
}

export interface QueuedBotMessage {
  id: string;
  text: string;
}

export interface ReadingPillState {
  messageId: string;
  activeHeadingIndex: number;
  headings: Array<{ id: string; text: string; level: number }>;
}

export interface BotMessageRow {
  msg: BotMessage;
  showTime: boolean;
  groupedWithPrev: boolean;
  groupedWithNext: boolean;
  isLastMessage: boolean;
  showCompactedDividerAfter: boolean;
}

export const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "numeric",
  minute: "2-digit",
  hour12: false,
});

export const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export function formatTimestampLabel(ts: number): string {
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

export function sameCalendarDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

export function modelKey(model: BotModelSelection | null): string {
  return model ? `${model.providerId}::${model.modelId}` : "";
}

export function parseModelKey(key: string): BotModelSelection | null {
  const idx = key.indexOf("::");
  if (idx <= 0) return null;
  const providerId = key.slice(0, idx);
  const modelId = key.slice(idx + 2);
  return providerId && modelId ? { providerId, modelId } : null;
}

export function fallbackRunningActivity(name: string): string {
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

export function describeLiveActivity(tools: readonly LiveToolActivity[]): string {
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

export function describeCompletedActivities(tools: readonly BotToolTrace[]): {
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

export function resolveTaskStatusVisual(status: BotDispatchedTaskRef["status"]) {
  if (status === "completed") {
    return { dotClass: "bg-emerald-500", statusText: "已完成" };
  }
  if (status === "failed") {
    return { dotClass: "bg-red-500", statusText: "失败" };
  }
  return { dotClass: "bg-[var(--bt-accent)] animate-pulse", statusText: "后台运行中" };
}

export function buildMessageRows(
  messages: readonly BotMessage[],
  compactedBoundaryIndex: number,
): BotMessageRow[] {
  const isSpecialKind = (m: BotMessage) =>
    m.meta?.kind === "cron" ||
    m.meta?.kind === "task_dispatched" ||
    m.meta?.kind === "task_result";
  const sameAssistantBurst = (
    a: BotMessage,
    b: BotMessage,
    bShowTime: boolean,
    aIdx: number,
  ) => {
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
    const groupedWithNext = Boolean(
      next && sameAssistantBurst(msg, next, showTimes[idx + 1]!, idx),
    );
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
}
