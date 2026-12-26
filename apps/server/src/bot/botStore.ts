import fs from "node:fs";
import path from "node:path";
import { BOT_STORE_FILE } from "../env.js";
import { databaseDialect, query, transaction, upsert, usingDatabase } from "../db.js";
import type {
  BotConversation,
  BotLivePushEvent,
  BotMessage,
  BotMessageMeta,
  BotMessageRole,
  BotModelSelection,
  BotPersonaConfig,
} from "./botTypes.js";
import { DEFAULT_BOT_PERSONA, normalizeBotPersona } from "./botPersona.js";

interface PersistedBotData {
  conversations: Record<string, BotConversation>;
  messages: Record<string, BotMessage[]>;
}

interface ConversationRow {
  user_id: string;
  summary: string;
  compacted_count: number | string;
  last_compacted_at: number | string | null;
  compacted_until_at: number | string | null;
  model_provider_id: string | null;
  model_id: string | null;
  persona: string | null;
  updated_at: number | string;
}

interface MessageRow {
  id: string;
  user_id: string;
  role: string;
  content: string;
  reasoning: string | null;
  model_label: string | null;
  meta: string | null;
  created_at: number | string;
}

function parseMeta(raw: unknown): BotMessageMeta | undefined {
  if (!raw) return undefined;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as BotMessageMeta)
        : undefined;
    } catch {
      return undefined;
    }
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as BotMessageMeta;
  }
  return undefined;
}

function parsePersona(raw: unknown): BotPersonaConfig {
  if (!raw) return { ...DEFAULT_BOT_PERSONA };
  if (typeof raw === "string") {
    try {
      return normalizeBotPersona(JSON.parse(raw));
    } catch {
      return { ...DEFAULT_BOT_PERSONA };
    }
  }
  return normalizeBotPersona(raw);
}

function toNumber(value: number | string | null | undefined, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function toNullableNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = toNumber(value, Number.NaN);
  return Number.isFinite(parsed) ? parsed : null;
}

function rowToConversation(row: ConversationRow): BotConversation {
  const model =
    row.model_provider_id && row.model_id
      ? { providerId: row.model_provider_id, modelId: row.model_id }
      : null;
  return {
    userId: row.user_id,
    summary: typeof row.summary === "string" ? row.summary : "",
    compactedCount: toNumber(row.compacted_count, 0),
    lastCompactedAt: toNullableNumber(row.last_compacted_at),
    compactedUntilAt: toNullableNumber(row.compacted_until_at),
    model,
    persona: parsePersona(row.persona),
    updatedAt: toNumber(row.updated_at, Date.now()),
  };
}

function rowToMessage(row: MessageRow): BotMessage {
  const role: BotMessageRole = row.role === "assistant" ? "assistant" : "user";
  const meta = parseMeta(row.meta);
  return {
    id: row.id,
    userId: row.user_id,
    role,
    content: typeof row.content === "string" ? row.content : "",
    ...(typeof row.reasoning === "string" && row.reasoning ? { reasoning: row.reasoning } : {}),
    ...(typeof row.model_label === "string" && row.model_label ? { modelLabel: row.model_label } : {}),
    ...(meta ? { meta } : {}),
    createdAt: toNumber(row.created_at, 0),
  };
}

function defaultConversation(userId: string, now = Date.now()): BotConversation {
  return {
    userId,
    summary: "",
    compactedCount: 0,
    lastCompactedAt: null,
    compactedUntilAt: null,
    model: null,
    persona: { ...DEFAULT_BOT_PERSONA },
    updatedAt: now,
  };
}

function normalizeMessage(raw: unknown): BotMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.id !== "string" ||
    !obj.id ||
    typeof obj.userId !== "string" ||
    !obj.userId ||
    (obj.role !== "user" && obj.role !== "assistant") ||
    typeof obj.content !== "string" ||
    typeof obj.createdAt !== "number" ||
    !Number.isFinite(obj.createdAt)
  ) {
    return null;
  }
  const meta = parseMeta(obj.meta);
  return {
    id: obj.id,
    userId: obj.userId,
    role: obj.role,
    content: obj.content,
    ...(typeof obj.reasoning === "string" && obj.reasoning ? { reasoning: obj.reasoning } : {}),
    ...(typeof obj.modelLabel === "string" && obj.modelLabel ? { modelLabel: obj.modelLabel } : {}),
    ...(meta ? { meta } : {}),
    createdAt: obj.createdAt,
  };
}

function normalizeConversation(userId: string, raw: unknown): BotConversation {
  if (!raw || typeof raw !== "object") return defaultConversation(userId);
  const obj = raw as Record<string, unknown>;
  const rawModel = obj.model && typeof obj.model === "object" ? (obj.model as Record<string, unknown>) : null;
  const model =
    rawModel &&
    typeof rawModel.providerId === "string" &&
    rawModel.providerId &&
    typeof rawModel.modelId === "string" &&
    rawModel.modelId
      ? { providerId: rawModel.providerId, modelId: rawModel.modelId }
      : null;
  return {
    userId,
    summary: typeof obj.summary === "string" ? obj.summary : "",
    compactedCount:
      typeof obj.compactedCount === "number" && Number.isFinite(obj.compactedCount)
        ? Math.max(0, Math.floor(obj.compactedCount))
        : 0,
    lastCompactedAt:
      typeof obj.lastCompactedAt === "number" && Number.isFinite(obj.lastCompactedAt)
        ? obj.lastCompactedAt
        : null,
    compactedUntilAt:
      typeof obj.compactedUntilAt === "number" && Number.isFinite(obj.compactedUntilAt)
        ? obj.compactedUntilAt
        : null,
    model,
    persona: parsePersona(obj.persona),
    updatedAt:
      typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt)
        ? obj.updatedAt
        : Date.now(),
  };
}

function sortMessages(messages: BotMessage[]): BotMessage[] {
  return [...messages].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

export class BotStore {
  private readonly filePath: string;
  private fileState: PersistedBotData = { conversations: {}, messages: {} };
  private fileQueue: Promise<void> = Promise.resolve();
  private initialized = false;
  private readonly liveListeners = new Map<string, Set<(event: BotLivePushEvent) => void>>();

  constructor(filePath = BOT_STORE_FILE) {
    this.filePath = filePath;
  }

  subscribeLive(userId: string, listener: (event: BotLivePushEvent) => void): () => void {
    const set = this.liveListeners.get(userId) ?? new Set();
    set.add(listener);
    this.liveListeners.set(userId, set);
    return () => {
      const current = this.liveListeners.get(userId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.liveListeners.delete(userId);
    };
  }

  emitLive(userId: string, event: BotLivePushEvent): void {
    const listeners = this.liveListeners.get(userId);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // ignore listener failure
      }
    }
  }

  private readJsonFile(): PersistedBotData {
    try {
      if (!fs.existsSync(this.filePath)) return { conversations: {}, messages: {} };
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object") return { conversations: {}, messages: {} };
      const record = parsed as Record<string, unknown>;
      const conversations: Record<string, BotConversation> = {};
      if (record.conversations && typeof record.conversations === "object") {
        for (const [userId, value] of Object.entries(record.conversations as Record<string, unknown>)) {
          if (userId) conversations[userId] = normalizeConversation(userId, value);
        }
      }
      const messages: Record<string, BotMessage[]> = {};
      if (record.messages && typeof record.messages === "object") {
        for (const [userId, list] of Object.entries(record.messages as Record<string, unknown>)) {
          if (!userId || !Array.isArray(list)) continue;
          messages[userId] = sortMessages(
            list.map(normalizeMessage).filter((item): item is BotMessage => item !== null),
          );
        }
      }
      return { conversations, messages };
    } catch {
      return { conversations: {}, messages: {} };
    }
  }

  private writeJsonFile(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.fileState, null, 2), "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  private enqueueFileTask<T>(task: () => T): Promise<T> {
    const result = this.fileQueue.then(task, task);
    this.fileQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async init(): Promise<void> {
    if (usingDatabase()) {
      const [convCount, msgCount] = await Promise.all([
        query<{ count: number | string }>("SELECT COUNT(*) AS count FROM bot_conversations"),
        query<{ count: number | string }>("SELECT COUNT(*) AS count FROM bot_messages"),
      ]);
      const dbEmpty =
        toNumber(convCount.rows[0]?.count, 0) === 0 && toNumber(msgCount.rows[0]?.count, 0) === 0;
      if (dbEmpty && fs.existsSync(this.filePath)) {
        const legacy = this.readJsonFile();
        const convList = Object.values(legacy.conversations);
        const msgList = Object.values(legacy.messages).flat();
        if (convList.length > 0 || msgList.length > 0) {
          console.log(`[cca] migrating bot store -> ${databaseDialect()}`);
          await transaction(async (txQuery) => {
            for (const conv of convList) {
              await upsert(
                {
                  table: "bot_conversations",
                  values: {
                    user_id: conv.userId,
                    summary: conv.summary,
                    compacted_count: conv.compactedCount,
                    last_compacted_at: conv.lastCompactedAt,
                    compacted_until_at: conv.compactedUntilAt,
                    model_provider_id: conv.model?.providerId ?? null,
                    model_id: conv.model?.modelId ?? null,
                    persona: JSON.stringify(conv.persona),
                    updated_at: conv.updatedAt,
                  },
                  conflictColumns: ["user_id"],
                  updateColumns: [
                    "summary",
                    "compacted_count",
                    "last_compacted_at",
                    "compacted_until_at",
                    "model_provider_id",
                    "model_id",
                    "persona",
                    "updated_at",
                  ],
                },
                txQuery,
              );
            }
            for (const msg of msgList) {
              await upsert(
                {
                  table: "bot_messages",
                  values: {
                    id: msg.id,
                    user_id: msg.userId,
                    role: msg.role,
                    content: msg.content,
                    reasoning: msg.reasoning ?? null,
                    model_label: msg.modelLabel ?? null,
                    meta: msg.meta ? JSON.stringify(msg.meta) : null,
                    created_at: msg.createdAt,
                  },
                  conflictColumns: ["id"],
                },
                txQuery,
              );
            }
          });
        }
      }
      this.initialized = true;
      return;
    }

    this.fileState = this.readJsonFile();
    this.initialized = true;
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) await this.init();
  }

  async getConversation(userId: string): Promise<BotConversation> {
    await this.ensureInitialized();
    if (usingDatabase()) {
      const { rows } = await query<ConversationRow>(
        "SELECT user_id, summary, compacted_count, last_compacted_at, compacted_until_at, model_provider_id, model_id, persona, updated_at FROM bot_conversations WHERE user_id = ?",
        [userId],
      );
      if (rows[0]) return rowToConversation(rows[0]);
      const created = defaultConversation(userId);
      await upsert({
        table: "bot_conversations",
        values: {
          user_id: created.userId,
          summary: created.summary,
          compacted_count: created.compactedCount,
          last_compacted_at: created.lastCompactedAt,
          compacted_until_at: created.compactedUntilAt,
          model_provider_id: null,
          model_id: null,
          persona: JSON.stringify(created.persona),
          updated_at: created.updatedAt,
        },
        conflictColumns: ["user_id"],
      });
      return created;
    }

    return this.enqueueFileTask(() => {
      const existing = this.fileState.conversations[userId];
      if (existing) {
        return {
          ...existing,
          model: existing.model ? { ...existing.model } : null,
          persona: { ...existing.persona },
        };
      }
      const created = defaultConversation(userId);
      this.fileState.conversations[userId] = created;
      this.writeJsonFile();
      return { ...created, persona: { ...created.persona } };
    });
  }

  async listMessages(userId: string): Promise<BotMessage[]> {
    await this.ensureInitialized();
    if (usingDatabase()) {
      const { rows } = await query<MessageRow>(
        "SELECT id, user_id, role, content, reasoning, model_label, meta, created_at FROM bot_messages WHERE user_id = ? ORDER BY created_at ASC, id ASC",
        [userId],
      );
      return rows.map(rowToMessage);
    }

    return this.enqueueFileTask(() =>
      sortMessages(this.fileState.messages[userId] ?? []).map((msg) => ({ ...msg })),
    );
  }

  async listExpiredMessages(userId: string, cutoffMs: number): Promise<BotMessage[]> {
    await this.ensureInitialized();
    if (usingDatabase()) {
      const { rows: convRows } = await query<{ compacted_until_at: number | string | null }>(
        "SELECT compacted_until_at FROM bot_conversations WHERE user_id = ?",
        [userId],
      );
      const watermark = convRows[0] ? toNullableNumber(convRows[0].compacted_until_at) : null;
      if (watermark !== null) {
        if (watermark >= cutoffMs) return [];
        const { rows } = await query<MessageRow>(
          "SELECT id, user_id, role, content, reasoning, model_label, meta, created_at FROM bot_messages WHERE user_id = ? AND created_at > ? AND created_at <= ? ORDER BY created_at ASC, id ASC",
          [userId, watermark, cutoffMs],
        );
        return rows.map(rowToMessage);
      }
      const { rows } = await query<MessageRow>(
        "SELECT id, user_id, role, content, reasoning, model_label, meta, created_at FROM bot_messages WHERE user_id = ? AND created_at <= ? ORDER BY created_at ASC, id ASC",
        [userId, cutoffMs],
      );
      return rows.map(rowToMessage);
    }

    return this.enqueueFileTask(() => {
      const watermark = this.fileState.conversations[userId]?.compactedUntilAt ?? null;
      if (watermark !== null && watermark >= cutoffMs) return [];
      return sortMessages(this.fileState.messages[userId] ?? [])
        .filter((msg) => msg.createdAt <= cutoffMs && (watermark === null || msg.createdAt > watermark))
        .map((msg) => ({ ...msg }));
    });
  }

  async listUsersWithExpiredMessages(cutoffMs: number): Promise<string[]> {
    await this.ensureInitialized();
    if (usingDatabase()) {
      const { rows } = await query<{ user_id: string }>(
        "SELECT DISTINCT m.user_id FROM bot_messages m LEFT JOIN bot_conversations c ON c.user_id = m.user_id WHERE m.created_at <= ? AND (c.compacted_until_at IS NULL OR m.created_at > c.compacted_until_at)",
        [cutoffMs],
      );
      return rows.map((row) => row.user_id);
    }

    return this.enqueueFileTask(() => {
      const userIds: string[] = [];
      for (const [userId, list] of Object.entries(this.fileState.messages)) {
        const watermark = this.fileState.conversations[userId]?.compactedUntilAt ?? null;
        if (
          list.some(
            (msg) => msg.createdAt <= cutoffMs && (watermark === null || msg.createdAt > watermark),
          )
        ) {
          userIds.push(userId);
        }
      }
      return userIds;
    });
  }

  async appendMessage(
    message: BotMessage,
    options: { notifyLive?: boolean } = {},
  ): Promise<BotMessage> {
    await this.ensureInitialized();
    const saved = await (usingDatabase()
      ? (async () => {
          await transaction(async (txQuery) => {
            await upsert(
              {
                table: "bot_conversations",
                values: {
                  user_id: message.userId,
                  summary: "",
                  compacted_count: 0,
                  last_compacted_at: null,
                  compacted_until_at: null,
                  model_provider_id: null,
                  model_id: null,
                  persona: null,
                  updated_at: message.createdAt,
                },
                conflictColumns: ["user_id"],
                updateColumns: ["updated_at"],
              },
              txQuery,
            );
            await upsert(
              {
                table: "bot_messages",
                values: {
                  id: message.id,
                  user_id: message.userId,
                  role: message.role,
                  content: message.content,
                  reasoning: message.reasoning ?? null,
                  model_label: message.modelLabel ?? null,
                  meta: message.meta ? JSON.stringify(message.meta) : null,
                  created_at: message.createdAt,
                },
                conflictColumns: ["id"],
                updateColumns: ["content", "reasoning", "model_label", "meta"],
              },
              txQuery,
            );
          });
          return { ...message };
        })()
      : this.enqueueFileTask(() => {
          const conv =
            this.fileState.conversations[message.userId] ??
            defaultConversation(message.userId, message.createdAt);
          conv.updatedAt = Math.max(conv.updatedAt, message.createdAt);
          this.fileState.conversations[message.userId] = conv;
          const list = this.fileState.messages[message.userId] ?? [];
          const existingIdx = list.findIndex((item) => item.id === message.id);
          if (existingIdx >= 0) {
            list[existingIdx] = { ...message };
          } else {
            list.push({ ...message });
          }
          this.fileState.messages[message.userId] = sortMessages(list);
          this.writeJsonFile();
          return { ...message };
        }));

    if (options.notifyLive) {
      this.emitLive(saved.userId, { type: "message_appended", message: saved });
    }
    return saved;
  }

  async commitCompaction(
    userId: string,
    input: {
      summary: string;
      compactedCount: number;
      compactedUntilAt: number;
      compactedAt: number;
    },
  ): Promise<BotConversation> {
    await this.ensureInitialized();
    const delta = Math.max(0, Math.floor(input.compactedCount));
    if (delta === 0) return this.getConversation(userId);

    if (usingDatabase()) {
      return transaction(async (txQuery) => {
        const { rows } = await txQuery<ConversationRow>(
          "SELECT user_id, summary, compacted_count, last_compacted_at, compacted_until_at, model_provider_id, model_id, persona, updated_at FROM bot_conversations WHERE user_id = ?",
          [userId],
        );
        const current = rows[0] ? rowToConversation(rows[0]) : defaultConversation(userId, input.compactedAt);

        const nextWatermark =
          current.compactedUntilAt === null
            ? input.compactedUntilAt
            : Math.max(current.compactedUntilAt, input.compactedUntilAt);

        const next: BotConversation = {
          ...current,
          summary: input.summary,
          compactedCount: current.compactedCount + delta,
          lastCompactedAt: input.compactedAt,
          compactedUntilAt: nextWatermark,
          updatedAt: Math.max(current.updatedAt, input.compactedAt),
        };

        await upsert(
          {
            table: "bot_conversations",
            values: {
              user_id: next.userId,
              summary: next.summary,
              compacted_count: next.compactedCount,
              last_compacted_at: next.lastCompactedAt,
              compacted_until_at: next.compactedUntilAt,
              model_provider_id: next.model?.providerId ?? null,
              model_id: next.model?.modelId ?? null,
              persona: JSON.stringify(next.persona),
              updated_at: next.updatedAt,
            },
            conflictColumns: ["user_id"],
            updateColumns: [
              "summary",
              "compacted_count",
              "last_compacted_at",
              "compacted_until_at",
              "updated_at",
            ],
          },
          txQuery,
        );
        return next;
      });
    }

    return this.enqueueFileTask(() => {
      const current = this.fileState.conversations[userId] ?? defaultConversation(userId, input.compactedAt);
      const nextWatermark =
        current.compactedUntilAt === null
          ? input.compactedUntilAt
          : Math.max(current.compactedUntilAt, input.compactedUntilAt);
      const next: BotConversation = {
        ...current,
        summary: input.summary,
        compactedCount: current.compactedCount + delta,
        lastCompactedAt: input.compactedAt,
        compactedUntilAt: nextWatermark,
        updatedAt: Math.max(current.updatedAt, input.compactedAt),
      };
      this.fileState.conversations[userId] = next;
      this.writeJsonFile();
      return {
        ...next,
        model: next.model ? { ...next.model } : null,
        persona: { ...next.persona },
      };
    });
  }

  async setConversationModel(userId: string, model: BotModelSelection | null): Promise<BotConversation> {
    await this.ensureInitialized();
    const now = Date.now();
    if (usingDatabase()) {
      const current = await this.getConversation(userId);
      const next: BotConversation = {
        ...current,
        model,
        updatedAt: now,
      };
      await upsert({
        table: "bot_conversations",
        values: {
          user_id: next.userId,
          summary: next.summary,
          compacted_count: next.compactedCount,
          last_compacted_at: next.lastCompactedAt,
          compacted_until_at: next.compactedUntilAt,
          model_provider_id: next.model?.providerId ?? null,
          model_id: next.model?.modelId ?? null,
          persona: JSON.stringify(next.persona),
          updated_at: next.updatedAt,
        },
        conflictColumns: ["user_id"],
        updateColumns: ["model_provider_id", "model_id", "updated_at"],
      });
      return next;
    }

    return this.enqueueFileTask(() => {
      const current = this.fileState.conversations[userId] ?? defaultConversation(userId, now);
      const next: BotConversation = {
        ...current,
        model: model ? { ...model } : null,
        updatedAt: now,
      };
      this.fileState.conversations[userId] = next;
      this.writeJsonFile();
      return {
        ...next,
        model: next.model ? { ...next.model } : null,
        persona: { ...next.persona },
      };
    });
  }

  async setConversationPersona(userId: string, persona: BotPersonaConfig): Promise<BotConversation> {
    await this.ensureInitialized();
    const normalized = normalizeBotPersona(persona);
    const now = Date.now();
    if (usingDatabase()) {
      const current = await this.getConversation(userId);
      const next: BotConversation = {
        ...current,
        persona: normalized,
        updatedAt: now,
      };
      await upsert({
        table: "bot_conversations",
        values: {
          user_id: next.userId,
          summary: next.summary,
          compacted_count: next.compactedCount,
          last_compacted_at: next.lastCompactedAt,
          compacted_until_at: next.compactedUntilAt,
          model_provider_id: next.model?.providerId ?? null,
          model_id: next.model?.modelId ?? null,
          persona: JSON.stringify(next.persona),
          updated_at: next.updatedAt,
        },
        conflictColumns: ["user_id"],
        updateColumns: ["persona", "updated_at"],
      });
      return next;
    }

    return this.enqueueFileTask(() => {
      const current = this.fileState.conversations[userId] ?? defaultConversation(userId, now);
      const next: BotConversation = {
        ...current,
        persona: { ...normalized },
        updatedAt: now,
      };
      this.fileState.conversations[userId] = next;
      this.writeJsonFile();
      return {
        ...next,
        model: next.model ? { ...next.model } : null,
        persona: { ...next.persona },
      };
    });
  }

  async clearMemory(userId: string): Promise<BotConversation> {
    await this.ensureInitialized();
    const now = Date.now();
    if (usingDatabase()) {
      const current = await this.getConversation(userId);
      const next: BotConversation = {
        ...current,
        summary: "",
        compactedCount: 0,
        lastCompactedAt: null,
        compactedUntilAt: null,
        updatedAt: now,
      };
      await upsert({
        table: "bot_conversations",
        values: {
          user_id: next.userId,
          summary: "",
          compacted_count: 0,
          last_compacted_at: null,
          compacted_until_at: null,
          model_provider_id: next.model?.providerId ?? null,
          model_id: next.model?.modelId ?? null,
          persona: JSON.stringify(next.persona),
          updated_at: next.updatedAt,
        },
        conflictColumns: ["user_id"],
        updateColumns: [
          "summary",
          "compacted_count",
          "last_compacted_at",
          "compacted_until_at",
          "updated_at",
        ],
      });
      return next;
    }

    return this.enqueueFileTask(() => {
      const current = this.fileState.conversations[userId] ?? defaultConversation(userId, now);
      const next: BotConversation = {
        ...current,
        summary: "",
        compactedCount: 0,
        lastCompactedAt: null,
        compactedUntilAt: null,
        updatedAt: now,
      };
      this.fileState.conversations[userId] = next;
      this.writeJsonFile();
      return {
        ...next,
        model: next.model ? { ...next.model } : null,
        persona: { ...next.persona },
      };
    });
  }

  async clearMessages(userId: string, includeMemory = false): Promise<BotConversation> {
    await this.ensureInitialized();
    const now = Date.now();
    if (usingDatabase()) {
      return transaction(async (txQuery) => {
        await txQuery("DELETE FROM bot_messages WHERE user_id = ?", [userId]);
        const { rows } = await txQuery<ConversationRow>(
          "SELECT user_id, summary, compacted_count, last_compacted_at, compacted_until_at, model_provider_id, model_id, persona, updated_at FROM bot_conversations WHERE user_id = ?",
          [userId],
        );
        const current = rows[0] ? rowToConversation(rows[0]) : defaultConversation(userId, now);
        const next: BotConversation = {
          ...current,
          compactedUntilAt: null,
          ...(includeMemory ? { summary: "", compactedCount: 0, lastCompactedAt: null } : {}),
          updatedAt: now,
        };
        await upsert(
          {
            table: "bot_conversations",
            values: {
              user_id: next.userId,
              summary: next.summary,
              compacted_count: next.compactedCount,
              last_compacted_at: next.lastCompactedAt,
              compacted_until_at: null,
              model_provider_id: next.model?.providerId ?? null,
              model_id: next.model?.modelId ?? null,
              persona: JSON.stringify(next.persona),
              updated_at: next.updatedAt,
            },
            conflictColumns: ["user_id"],
            updateColumns: includeMemory
              ? ["summary", "compacted_count", "last_compacted_at", "compacted_until_at", "updated_at"]
              : ["compacted_until_at", "updated_at"],
          },
          txQuery,
        );
        return next;
      });
    }

    return this.enqueueFileTask(() => {
      const current = this.fileState.conversations[userId] ?? defaultConversation(userId, now);
      const next: BotConversation = {
        ...current,
        compactedUntilAt: null,
        ...(includeMemory ? { summary: "", compactedCount: 0, lastCompactedAt: null } : {}),
        updatedAt: now,
      };
      this.fileState.conversations[userId] = next;
      this.fileState.messages[userId] = [];
      this.writeJsonFile();
      return {
        ...next,
        model: next.model ? { ...next.model } : null,
        persona: { ...next.persona },
      };
    });
  }
}

export const botStore = new BotStore();
