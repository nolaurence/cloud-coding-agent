import { botStore, type BotStore } from "./botStore.js";
import { resolveBotTimeZone } from "./botEngine.js";
import {
  completeBotText,
  resolveBotTarget,
  type BotLlmDependencies,
  type BotLlmMessage,
} from "./botLlm.js";
import {
  BOT_MESSAGE_RETENTION_MS,
  type BotCompactionResult,
  type BotMessage,
} from "./botTypes.js";

const MAX_SUMMARY_CHARS = 4000;
const MAX_TRANSCRIPT_CHARS = 24_000;
const COMPACTION_TIMEOUT_MS = 30_000;
const DEFAULT_SWEEP_INTERVAL_MS = 30 * 60 * 1000;

export type BotSummarizer = (input: {
  userId: string;
  previousSummary: string;
  expiredMessages: readonly BotMessage[];
}) => Promise<string>;

export interface BotCompactionOptions {
  store?: BotStore;
  now?: number;
  retentionMs?: number;
  summarizer?: BotSummarizer;
  llmDeps?: BotLlmDependencies;
}

const activeCompactions = new Map<string, Promise<BotCompactionResult>>();
let sweepTimer: ReturnType<typeof setInterval> | null = null;

function formatTimestamp(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: resolveBotTimeZone(),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")} ${hour}:${get("minute")}`;
}

function formatTranscript(messages: readonly BotMessage[]): string {
  const lines = messages.map((msg) => {
    const speaker = msg.role === "user" ? "用户" : "助手";
    const body = msg.content.replace(/\s+/g, " ").trim().slice(0, 800);
    return `[${formatTimestamp(msg.createdAt)}] ${speaker}: ${body}`;
  });
  let result = lines.join("\n");
  if (result.length > MAX_TRANSCRIPT_CHARS) {
    result = result.slice(result.length - MAX_TRANSCRIPT_CHARS);
  }
  return result;
}

/** Deterministic fallback when no LLM provider is configured or the summary call fails. */
export function buildFallbackSummary(
  previousSummary: string,
  expiredMessages: readonly BotMessage[],
): string {
  const sections: string[] = [];
  const trimmedPrev = previousSummary.trim();
  if (trimmedPrev) sections.push(trimmedPrev);

  const firstTs = expiredMessages[0]?.createdAt ?? Date.now();
  const lastTs = expiredMessages.at(-1)?.createdAt ?? firstTs;
  const header = `### 历史归档（${formatTimestamp(firstTs)} ~ ${formatTimestamp(lastTs)}，共 ${expiredMessages.length} 条）`;
  const bullets: string[] = [];
  for (const msg of expiredMessages) {
    const clean = msg.content.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    const prefix = msg.role === "user" ? "用户" : "助手";
    const snippet = clean.length > 140 ? `${clean.slice(0, 140)}…` : clean;
    bullets.push(`- ${prefix}: ${snippet}`);
  }
  if (bullets.length > 0) {
    sections.push(`${header}\n${bullets.join("\n")}`);
  }

  let merged = sections.join("\n\n").trim();
  if (merged.length > MAX_SUMMARY_CHARS) {
    merged = `…（更早记录已裁剪）\n${merged.slice(merged.length - (MAX_SUMMARY_CHARS - 20))}`;
  }
  return merged;
}

async function defaultLlmSummarize(
  input: {
    userId: string;
    previousSummary: string;
    expiredMessages: readonly BotMessage[];
  },
  storeInstance: BotStore,
  llmDeps?: BotLlmDependencies,
): Promise<string> {
  const conversation = await storeInstance.getConversation(input.userId);
  const target = resolveBotTarget(null, conversation.model, llmDeps);
  if (!target) {
    throw new Error("未配置可用模型");
  }

  const transcript = formatTranscript(input.expiredMessages);
  const promptMessages: BotLlmMessage[] = [
    {
      role: "system",
      content: [
        "你是个人助手的长期记忆整理器。请把已有的长期记忆摘要和刚刚超过 48 小时、即将被清理的旧对话，合并压缩为一份精炼、结构化的中文长期记忆摘要。",
        "要求：",
        "1. 保留用户的个人偏好、身份背景、常用约定、进行中的事项、关键结论与重要事实。",
        "2. 去除寒暄、重复表达、一次性琐碎细节和已经失效的临时内容。",
        "3. 使用清晰的要点列表输出，总长度控制在 1200 字以内，不要编造未出现的信息。",
      ].join("\n"),
    },
    {
      role: "user",
      content: [
        input.previousSummary.trim()
          ? `【已有长期记忆】\n${input.previousSummary.trim()}`
          : "【已有长期记忆】\n（无）",
        `【待压缩清理的 48 小时前对话（共 ${input.expiredMessages.length} 条）】\n${transcript}`,
        "请输出更新后的完整长期记忆摘要：",
      ].join("\n\n"),
    },
  ];

  const text = await completeBotText(target, promptMessages, {
    signal: AbortSignal.timeout(COMPACTION_TIMEOUT_MS),
    maxTokens: 1500,
    temperature: 0.2,
    fetchImpl: llmDeps?.fetchImpl,
  });
  if (!text) throw new Error("摘要生成结果为空");
  return text.length > MAX_SUMMARY_CHARS ? text.slice(0, MAX_SUMMARY_CHARS) : text;
}

async function runUserCompaction(
  userId: string,
  options: BotCompactionOptions,
): Promise<BotCompactionResult> {
  const storeInstance = options.store ?? botStore;
  const now = options.now ?? Date.now();
  const retentionMs = options.retentionMs ?? BOT_MESSAGE_RETENTION_MS;
  const cutoffMs = now - retentionMs;

  const expired = await storeInstance.listExpiredMessages(userId, cutoffMs);
  const current = await storeInstance.getConversation(userId);
  if (expired.length === 0) {
    return {
      compactedCount: 0,
      summary: current.summary,
      lastCompactedAt: current.lastCompactedAt,
      compactedUntilAt: current.compactedUntilAt,
      totalCompactedCount: current.compactedCount,
      usedFallback: false,
    };
  }

  // 过滤错误占位消息，避免失败报错文本污染长期记忆摘要，同时推进 compactedUntilAt 水位线
  const summarizable = expired.filter((msg) => msg.meta?.error !== true);
  let nextSummary = current.summary;
  let usedFallback = false;
  if (summarizable.length > 0) {
    try {
      nextSummary = options.summarizer
        ? (await options.summarizer({
            userId,
            previousSummary: current.summary,
            expiredMessages: summarizable,
          })).trim()
        : await defaultLlmSummarize(
            {
              userId,
              previousSummary: current.summary,
              expiredMessages: summarizable,
            },
            storeInstance,
            options.llmDeps,
          );
      if (!nextSummary) throw new Error("empty summary");
    } catch (error) {
      usedFallback = true;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[cca-bot] LLM 自动压缩失败，已降级为本地摘要 (${userId}): ${message}`);
      nextSummary = buildFallbackSummary(current.summary, summarizable);
    }
  }

  const lastExpiredTs = expired[expired.length - 1]!.createdAt;
  const updated = await storeInstance.commitCompaction(userId, {
    summary: nextSummary,
    compactedCount: expired.length,
    compactedUntilAt: lastExpiredTs,
    compactedAt: now,
  });

  return {
    compactedCount: expired.length,
    summary: updated.summary,
    lastCompactedAt: updated.lastCompactedAt,
    compactedUntilAt: updated.compactedUntilAt,
    totalCompactedCount: updated.compactedCount,
    usedFallback,
  };
}

/**
 * Compacts and cleans up messages older than 48h for a single user.
 * Concurrent calls for the same user share one in-flight run to avoid duplicate compaction.
 */
export function compactExpiredBotMessages(
  userId: string,
  options: BotCompactionOptions = {},
): Promise<BotCompactionResult> {
  const existing = activeCompactions.get(userId);
  if (existing && !options.store && options.now === undefined) {
    return existing;
  }

  const task = runUserCompaction(userId, options).finally(() => {
    if (activeCompactions.get(userId) === task) {
      activeCompactions.delete(userId);
    }
  });
  if (!options.store && options.now === undefined) {
    activeCompactions.set(userId, task);
  }
  return task;
}

export async function sweepExpiredBotConversations(
  options: BotCompactionOptions = {},
): Promise<{ usersCompacted: number; messagesCompacted: number }> {
  const storeInstance = options.store ?? botStore;
  const now = options.now ?? Date.now();
  const retentionMs = options.retentionMs ?? BOT_MESSAGE_RETENTION_MS;
  const userIds = await storeInstance.listUsersWithExpiredMessages(now - retentionMs);
  let usersCompacted = 0;
  let messagesCompacted = 0;
  for (const userId of userIds) {
    try {
      const result = await compactExpiredBotMessages(userId, { ...options, now, retentionMs });
      if (result.compactedCount > 0) {
        usersCompacted += 1;
        messagesCompacted += result.compactedCount;
      }
    } catch (error) {
      console.error(`[cca-bot] 定时压缩用户 ${userId} 对话失败`, error);
    }
  }
  return { usersCompacted, messagesCompacted };
}

export function startBotCompactionScheduler(intervalMs = DEFAULT_SWEEP_INTERVAL_MS): void {
  stopBotCompactionScheduler();
  void sweepExpiredBotConversations().catch((error) => {
    console.error("[cca-bot] 启动时清理 48h 历史失败", error);
  });
  sweepTimer = setInterval(() => {
    void sweepExpiredBotConversations().catch((error) => {
      console.error("[cca-bot] 定时清理 48h 历史失败", error);
    });
  }, intervalMs);
  sweepTimer.unref?.();
}

export function stopBotCompactionScheduler(): void {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}
