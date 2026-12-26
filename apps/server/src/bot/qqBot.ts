import crypto from "node:crypto";
import type { AuthUser, ConnectorConfig } from "@cca/protocol";
import type { FastifyInstance, FastifyReply } from "fastify";
import { databaseDialect, query, usingDatabase, type DbQuery } from "../db.js";
import { store } from "../store.js";
import { removeUploadedImages } from "../uploads.js";
import type { ConnectorClient, InboundConnectorMessage } from "../connectors/types.js";
import type { BotCodingBridge, BotCodingTaskEvent } from "./botCodingBridge.js";
import { compactExpiredBotMessages } from "./botCompaction.js";
import { buildLlmMessages, runBotToolLoop } from "./botEngine.js";
import { resolveBotTarget, type BotLlmDependencies } from "./botLlm.js";
import { addMem0Messages, resolveMem0Config, searchMem0Memories } from "./botMem0.js";
import { botStore, type BotStore } from "./botStore.js";
import type { BotDispatchedTaskRef, BotMessage, BotMessageMeta } from "./botTypes.js";

export type QqChatKind = "private" | "group" | "channel";

export interface QqBotThread {
  id: string;
  connectorId: string;
  connectorName: string;
  chatKind: QqChatKind;
  peerId: string;
  title: string;
  ownerId: string;
  lastSenderId: string | null;
  lastMessagePreview: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
  running: boolean;
}

export interface QqLiveEvent {
  type: string;
  threadId?: string;
  thread?: QqBotThread;
  message?: BotMessage;
  callId?: string;
  name?: string;
  label?: string;
  activity?: string;
  ok?: boolean;
  summary?: string;
  dispatchedTask?: BotDispatchedTaskRef;
}

interface QqThreadRow {
  id: string;
  connector_id: string;
  connector_name: string;
  chat_kind: string;
  peer_id: string;
  title: string;
  owner_id: string;
  last_sender_id: string | null;
  last_message_preview: string | null;
  message_count: number | string;
  created_at: number | string;
  updated_at: number | string;
}

const MAX_PREVIEW_CHARS = 140;
const MAX_TITLE_CHARS = 80;
const SSE_HEARTBEAT_MS = 25_000;

export function computeQqThreadId(connectorId: string, chatKind: QqChatKind, peerId: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(`${connectorId}\u0000${chatKind}\u0000${peerId}`)
    .digest("hex")
    .slice(0, 24);
  return `qq_t_${hash}`;
}

function shortId(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length <= 10) return trimmed;
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

function normalizeChatKind(raw: string | undefined): QqChatKind {
  if (raw === "group") return "group";
  if (raw === "channel") return "channel";
  return "private";
}

function defaultThreadTitle(chatKind: QqChatKind, peerId: string): string {
  const shortPeer = shortId(peerId);
  if (chatKind === "group") return `QQ 群聊 · ${shortPeer}`;
  if (chatKind === "channel") return `QQ 频道 · ${shortPeer}`;
  return `QQ 私聊 · ${shortPeer}`;
}

function isDefaultThreadTitle(title: string | undefined | null, chatKind: QqChatKind, peerId: string): boolean {
  const trimmed = title?.trim() ?? "";
  if (!trimmed) return true;
  if (trimmed === defaultThreadTitle(chatKind, peerId)) return true;
  const cleanPeer = peerId.trim();
  return (
    trimmed === `QQ群 ${cleanPeer}` ||
    trimmed === `QQ 群聊 ${cleanPeer}` ||
    trimmed === `QQ 私聊 ${cleanPeer}` ||
    trimmed === `QQ 频道 ${cleanPeer}` ||
    trimmed === `QQ频道 ${cleanPeer}`
  );
}

function extractResolvedTitle(
  chatKind: QqChatKind,
  peerId: string,
  rawLabel: string | undefined | null,
): string | null {
  const clean = rawLabel?.trim() ?? "";
  if (!clean || isDefaultThreadTitle(clean, chatKind, peerId)) return null;
  return clean.slice(0, MAX_TITLE_CHARS);
}

function clipPreview(text: string): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > MAX_PREVIEW_CHARS ? `${single.slice(0, MAX_PREVIEW_CHARS)}…` : single;
}

export class QqBotService {
  private readonly memThreads = new Map<string, Omit<QqBotThread, "running">>();
  private readonly runningThreadIds = new Set<string>();
  private readonly listeners = new Set<(event: QqLiveEvent) => void>();
  private codingBridge?: BotCodingBridge;

  constructor(
    private readonly botStoreInstance: BotStore = botStore,
    private readonly dbQuery: DbQuery = query,
    codingBridge?: BotCodingBridge,
    private readonly llmDeps?: BotLlmDependencies,
  ) {
    this.codingBridge = codingBridge;
  }

  setCodingBridge(bridge: BotCodingBridge | undefined): void {
    this.codingBridge = bridge;
  }

  private useDb(): boolean {
    return this.dbQuery !== query || usingDatabase();
  }

  private toDto(raw: Omit<QqBotThread, "running">): QqBotThread {
    return { ...raw, running: this.runningThreadIds.has(raw.id) };
  }

  private rowToThread(row: QqThreadRow): Omit<QqBotThread, "running"> {
    return {
      id: row.id,
      connectorId: row.connector_id,
      connectorName: row.connector_name,
      chatKind: normalizeChatKind(row.chat_kind),
      peerId: row.peer_id,
      title: row.title,
      ownerId: row.owner_id,
      lastSenderId: row.last_sender_id ?? null,
      lastMessagePreview: row.last_message_preview ?? "",
      messageCount: Number(row.message_count ?? 0),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private async upsertThread(thread: Omit<QqBotThread, "running">): Promise<void> {
    if (!this.useDb()) {
      this.memThreads.set(thread.id, { ...thread });
      return;
    }
    const sql =
      databaseDialect() === "sqlite"
        ? `INSERT INTO qq_bot_threads (
             id, connector_id, connector_name, chat_kind, peer_id, title, owner_id,
             last_sender_id, last_message_preview, message_count, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             connector_name = excluded.connector_name,
             title = excluded.title,
             last_sender_id = excluded.last_sender_id,
             last_message_preview = excluded.last_message_preview,
             message_count = excluded.message_count,
             updated_at = excluded.updated_at`
        : `INSERT INTO qq_bot_threads (
             id, connector_id, connector_name, chat_kind, peer_id, title, owner_id,
             last_sender_id, last_message_preview, message_count, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             connector_name = VALUES(connector_name),
             title = VALUES(title),
             last_sender_id = VALUES(last_sender_id),
             last_message_preview = VALUES(last_message_preview),
             message_count = VALUES(message_count),
             updated_at = VALUES(updated_at)`;
    await this.dbQuery(sql, [
      thread.id,
      thread.connectorId,
      thread.connectorName,
      thread.chatKind,
      thread.peerId,
      thread.title,
      thread.ownerId,
      thread.lastSenderId,
      thread.lastMessagePreview,
      thread.messageCount,
      thread.createdAt,
      thread.updatedAt,
    ]);
  }

  async listThreads(options: { kind?: string; q?: string } = {}): Promise<QqBotThread[]> {
    let rows: Array<Omit<QqBotThread, "running">>;
    if (!this.useDb()) {
      rows = [...this.memThreads.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    } else {
      const result = await this.dbQuery<QqThreadRow>(
        "SELECT * FROM qq_bot_threads ORDER BY updated_at DESC, id DESC",
      );
      rows = result.rows.map((r) => this.rowToThread(r));
    }
    const normKind =
      options.kind && options.kind !== "all" ? normalizeChatKind(options.kind) : null;
    const normQ = options.q?.trim().toLowerCase() || null;
    return rows
      .filter((t) => {
        if (normKind && t.chatKind !== normKind) return false;
        if (normQ) {
          const hay = `${t.title} ${t.peerId} ${t.connectorName} ${t.lastMessagePreview}`.toLowerCase();
          if (!hay.includes(normQ)) return false;
        }
        return true;
      })
      .map((t) => this.toDto(t));
  }

  async getThread(threadId: string): Promise<QqBotThread | null> {
    if (!this.useDb()) {
      const found = this.memThreads.get(threadId);
      return found ? this.toDto(found) : null;
    }
    const result = await this.dbQuery<QqThreadRow>(
      "SELECT * FROM qq_bot_threads WHERE id = ? LIMIT 1",
      [threadId],
    );
    const row = result.rows[0];
    return row ? this.toDto(this.rowToThread(row)) : null;
  }

  async renameThread(threadId: string, title: string): Promise<QqBotThread | null> {
    const existing = await this.getThread(threadId);
    if (!existing) return null;
    const clean = title.trim().slice(0, MAX_TITLE_CHARS);
    if (!clean) throw new Error("会话名称不能为空");
    const next: Omit<QqBotThread, "running"> = { ...existing, title: clean };
    await this.upsertThread(next);
    const dto = this.toDto(next);
    this.publishLive({ type: "thread_updated", thread: dto });
    return dto;
  }

  async deleteThread(threadId: string): Promise<boolean> {
    const existing = await this.getThread(threadId);
    if (!existing) return false;
    if (!this.useDb()) {
      this.memThreads.delete(threadId);
    } else {
      await this.dbQuery("DELETE FROM qq_bot_threads WHERE id = ?", [threadId]);
    }
    await this.botStoreInstance.clearMessages(threadId, true);
    this.publishLive({ type: "thread_deleted", threadId });
    return true;
  }

  getRunningThreadIds(): string[] {
    return [...this.runningThreadIds];
  }

  subscribeLive(listener: (event: QqLiveEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publishLive(event: QqLiveEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // ignore disconnected SSE clients
      }
    }
  }

  async syncDefaultThreadTitles(
    connectorId: string,
    resolver: (kind: "group" | "channel", peerId: string) => Promise<string | null>,
  ): Promise<number> {
    if (!connectorId.trim()) return 0;
    const threads = await this.listThreads();
    let updatedCount = 0;
    for (const thread of threads) {
      if (thread.connectorId !== connectorId) continue;
      if (thread.chatKind !== "group" && thread.chatKind !== "channel") continue;
      if (!isDefaultThreadTitle(thread.title, thread.chatKind, thread.peerId)) continue;
      try {
        const raw = await resolver(thread.chatKind, thread.peerId);
        const resolved = extractResolvedTitle(thread.chatKind, thread.peerId, raw);
        if (resolved && resolved !== thread.title) {
          const next: Omit<QqBotThread, "running"> = { ...thread, title: resolved };
          await this.upsertThread(next);
          this.publishLive({ type: "thread_updated", thread: this.toDto(next) });
          updatedCount += 1;
        }
      } catch {
        // ignore name lookup failure
      }
    }
    return updatedCount;
  }

  private async findOrCreateThread(
    config: ConnectorConfig,
    chatKind: QqChatKind,
    peerId: string,
    senderId: string,
    incomingLabel?: string,
  ): Promise<Omit<QqBotThread, "running">> {
    const resolvedTitle = extractResolvedTitle(chatKind, peerId, incomingLabel);
    const id = computeQqThreadId(config.id, chatKind, peerId);
    const existing = await this.getThread(id);
    if (existing) {
      const nextName = config.name.trim() || config.id;
      const shouldUpgradeTitle =
        Boolean(resolvedTitle) &&
        isDefaultThreadTitle(existing.title, chatKind, peerId) &&
        resolvedTitle !== existing.title;
      if (existing.connectorName !== nextName || shouldUpgradeTitle) {
        const updated: Omit<QqBotThread, "running"> = {
          ...existing,
          connectorName: nextName,
          title: shouldUpgradeTitle ? resolvedTitle! : existing.title,
        };
        await this.upsertThread(updated);
        this.publishLive({ type: "thread_updated", thread: this.toDto(updated) });
        return updated;
      }
      return existing;
    }
    const now = Date.now();
    const created: Omit<QqBotThread, "running"> = {
      id,
      connectorId: config.id,
      connectorName: config.name.trim() || config.id,
      chatKind,
      peerId,
      title: resolvedTitle ?? defaultThreadTitle(chatKind, peerId),
      ownerId: config.ownerId?.trim() || "admin",
      lastSenderId: senderId,
      lastMessagePreview: "",
      messageCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    await this.upsertThread(created);
    await this.botStoreInstance.getConversation(id);
    this.publishLive({ type: "thread_updated", thread: this.toDto(created) });
    return created;
  }

  async handleInboundMessage(
    config: ConnectorConfig,
    message: InboundConnectorMessage,
    replyClient: ConnectorClient | undefined,
  ): Promise<void> {
    const chatKind = normalizeChatKind(message.target.kind);
    const peerId = message.target.id.trim() || message.senderId.trim() || "unknown";
    const senderId = message.senderId.trim() || peerId;
    const ownerId = config.ownerId?.trim() || "admin";

    const thread = await this.findOrCreateThread(
      config,
      chatKind,
      peerId,
      senderId,
      message.conversationLabel,
    );
    const threadId = thread.id;

    let incomingText = message.text.trim();
    if (message.attachments?.length) {
      const names = message.attachments.map((a) => a.displayName || "图片").join("、");
      const note = `[收到图片附件：${names}]`;
      incomingText = incomingText ? `${incomingText}\n${note}` : note;
      removeUploadedImages(ownerId, message.attachments);
    }
    if (!incomingText) return;

    const now = Date.now();
    const qqMeta = {
      chatKind,
      peerId,
      senderId,
      messageId: message.messageId,
      connectorId: config.id,
      connectorName: config.name.trim() || config.id,
    };
    const userMsg: BotMessage = {
      id: `bot_msg_${crypto.randomUUID()}`,
      userId: threadId,
      role: "user",
      content: incomingText,
      meta: { kind: "chat", qq: qqMeta } as BotMessageMeta,
      createdAt: now,
    };
    await this.botStoreInstance.appendMessage(userMsg);
    thread.lastSenderId = senderId;
    thread.lastMessagePreview = clipPreview(incomingText);
    thread.messageCount += 1;
    thread.updatedAt = now;
    await this.upsertThread(thread);

    this.runningThreadIds.add(threadId);
    this.publishLive({
      type: "message_appended",
      threadId,
      message: userMsg,
      thread: this.toDto(thread),
    });
    this.publishLive({ type: "turn_start", threadId });

    try {
      await compactExpiredBotMessages(threadId, {
        store: this.botStoreInstance,
        llmDeps: this.llmDeps,
      });
      const conv = await this.botStoreInstance.getConversation(threadId);
      const requested =
        config.model?.providerId && config.model?.modelId
          ? { providerId: config.model.providerId, modelId: config.model.modelId }
          : null;
      const target = resolveBotTarget(requested, conv.model, this.llmDeps);
      if (!target) {
        throw new Error("尚未配置可用的个人助手模型，请先在「设置 → 模型」中配置");
      }

      const ownerConv = await this.botStoreInstance.getConversation(ownerId);
      const qqPersona = { ...ownerConv.persona, multiBubble: false };

      const history = await this.botStoreInstance.listMessages(threadId);
      const mem0Cfg = resolveMem0Config();
      const mem0Memories = mem0Cfg.active ? await searchMem0Memories(threadId, incomingText) : [];
      const qqSceneContext =
        chatKind === "group"
          ? `【当前场景：QQ 群聊】\n你正在 QQ 群「${thread.title}」里和群友聊天（群友 @你 时触发回复）。像群里熟悉的活人朋友一样接话：短句、松弛、口语化，日常 1～2 句说完，别写分段小作文或自我检讨。`
          : chatKind === "channel"
            ? `【当前场景：QQ 频道】\n你正在 QQ 频道「${thread.title}」里聊天，保持活人朋友的松弛口语，简短直接。`
            : `【当前场景：QQ 私聊】\n你正在 QQ 私聊里和好友（${shortId(senderId)}）一对一聊天，像微信/QQ 熟人一样短句自然聊，别写长篇报告或 AI 官话。`;
      const hasCodingBridge = Boolean(this.codingBridge);
      const llmMessages = buildLlmMessages(conv.summary, history, {
        now,
        hasCodingBridge,
        mem0Active: mem0Cfg.active,
        mem0Memories,
        persona: qqPersona,
        compactedUntilAt: conv.compactedUntilAt,
        qqMode: true,
        qqSceneContext,
      });

      const turn = await runBotToolLoop(
        target,
        llmMessages,
        {
          userId: threadId,
          workspaceUserId: ownerId,
          botStore: this.botStoreInstance,
          codingBridge: this.codingBridge,
          onCodingTaskEvent: (event) =>
            this.handleCodingTaskEvent(threadId, event, message.target, message.messageId, replyClient),
          mem0Active: mem0Cfg.active,
          allowCronMutation: false,
          allowCodingDispatch: hasCodingBridge,
        },
        {
          onToolStart: (ev) => {
            this.publishLive({ type: "tool_start", threadId, ...ev });
          },
          onToolEnd: (ev) => {
            this.publishLive({
              type: "tool_end",
              threadId,
              callId: ev.callId,
              name: ev.name,
              label: ev.label,
              ok: ev.ok,
              summary: ev.summary,
              ...(ev.dispatchedTask ? { dispatchedTask: ev.dispatchedTask } : {}),
            });
          },
        },
        {
          fetchImpl: this.llmDeps?.fetchImpl,
        },
      );

      const replyText = turn.content.trim() || "（无回复内容）";
      const replyTs = Math.max(Date.now(), userMsg.createdAt + 1);
      const assistantMsg: BotMessage = {
        id: `bot_msg_${crypto.randomUUID()}`,
        userId: threadId,
        role: "assistant",
        content: replyText,
        ...(turn.reasoning ? { reasoning: turn.reasoning } : {}),
        modelLabel: target.label,
        meta: {
          kind: "chat",
          ...(turn.tools.length > 0 ? { tools: turn.tools } : {}),
          ...(turn.tasks.length > 0 ? { tasks: turn.tasks } : {}),
          qq: qqMeta,
        } as BotMessageMeta,
        createdAt: replyTs,
      };
      await this.botStoreInstance.appendMessage(assistantMsg);
      const latestAfterTurn = (await this.getThread(threadId)) ?? thread;
      thread.title = latestAfterTurn.title;
      thread.lastMessagePreview = clipPreview(replyText);
      thread.messageCount = latestAfterTurn.messageCount + 1;
      thread.updatedAt = Math.max(latestAfterTurn.updatedAt, replyTs);
      await this.upsertThread(thread);

      this.publishLive({
        type: "message_appended",
        threadId,
        message: assistantMsg,
        thread: this.toDto(thread),
      });

      if (mem0Cfg.active) {
        void addMem0Messages(
          threadId,
          [
            { role: "user", content: incomingText },
            { role: "assistant", content: replyText },
          ],
          { infer: true, metadata: { source: "extracted", chatKind } },
        ).catch(() => {});
      }

      if (replyClient) {
        await replyClient.send(message.target, replyText, message.messageId);
      }
    } catch (error) {
      const errText = `处理消息失败：${error instanceof Error ? error.message : String(error)}`;
      const errTs = Math.max(Date.now(), userMsg.createdAt + 1);
      const errMsg: BotMessage = {
        id: `bot_msg_${crypto.randomUUID()}`,
        userId: threadId,
        role: "assistant",
        content: errText,
        meta: { kind: "chat", qq: qqMeta, error: true } as BotMessageMeta,
        createdAt: errTs,
      };
      await this.botStoreInstance.appendMessage(errMsg);
      const latestOnError = (await this.getThread(threadId)) ?? thread;
      thread.title = latestOnError.title;
      thread.lastMessagePreview = clipPreview(errText);
      thread.messageCount = latestOnError.messageCount + 1;
      thread.updatedAt = Math.max(latestOnError.updatedAt, errTs);
      await this.upsertThread(thread);
      this.publishLive({
        type: "message_appended",
        threadId,
        message: errMsg,
        thread: this.toDto(thread),
      });
      if (replyClient) {
        await replyClient.send(message.target, errText, message.messageId).catch(() => {});
      }
    } finally {
      this.runningThreadIds.delete(threadId);
      const latestOnEnd = (await this.getThread(threadId)) ?? thread;
      this.publishLive({ type: "turn_end", threadId, thread: this.toDto(latestOnEnd) });
    }
  }

  private async handleCodingTaskEvent(
    threadId: string,
    event: BotCodingTaskEvent,
    replyTarget: InboundConnectorMessage["target"],
    replyMessageId: string | undefined,
    replyClient: ConnectorClient | undefined,
  ): Promise<void> {
    const latest = await this.getThread(threadId);
    if (latest) {
      const next: Omit<QqBotThread, "running"> = {
        id: latest.id,
        connectorId: latest.connectorId,
        connectorName: latest.connectorName,
        chatKind: latest.chatKind,
        peerId: latest.peerId,
        title: latest.title,
        ownerId: latest.ownerId,
        lastSenderId: latest.lastSenderId,
        lastMessagePreview: clipPreview(event.message.content),
        messageCount: latest.messageCount + 1,
        createdAt: latest.createdAt,
        updatedAt: Math.max(latest.updatedAt, event.message.createdAt),
      };
      await this.upsertThread(next);
      this.publishLive({
        type: "message_appended",
        threadId,
        message: event.message,
        thread: this.toDto(next),
      });
    } else {
      this.publishLive({
        type: "message_appended",
        threadId,
        message: event.message,
      });
    }

    if (event.kind === "task_result" && replyClient && event.message.content.trim()) {
      try {
        await replyClient.send(replyTarget, event.message.content, replyMessageId);
      } catch (error) {
        if (replyMessageId) {
          try {
            await replyClient.send(replyTarget, event.message.content);
            return;
          } catch (fallbackError) {
            console.error(
              `[qq-bot:${threadId}] 回推 Coding Agent 任务结果到 QQ 失败`,
              fallbackError,
            );
            return;
          }
        }
        console.error(`[qq-bot:${threadId}] 回推 Coding Agent 任务结果到 QQ 失败`, error);
      }
    }
  }
}

export const qqBotService = new QqBotService();

type Authenticate = (header: string | undefined) => AuthUser | null;

function writeSse(reply: FastifyReply, event: string, data: unknown): void {
  if (reply.raw.writableEnded || reply.raw.destroyed) return;
  reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function registerQqBotRoutes(
  app: FastifyInstance,
  authenticate: Authenticate,
  service: QqBotService = qqBotService,
  botStoreInstance: BotStore = botStore,
): void {
  app.get("/api/qq/threads", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });
    const q = (req.query ?? {}) as { kind?: string; q?: string };
    const threads = await service.listThreads({ kind: q.kind, q: q.q });
    const connectors = store.settings.connectors
      .filter((c) => c.platform === "qq")
      .map((c) => ({ id: c.id, name: c.name, enabled: c.enabled, preRelease: c.preRelease === true }));
    return { threads, runningThreadIds: service.getRunningThreadIds(), connectors };
  });

  app.get("/api/qq/threads/:id", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });
    const { id } = req.params as { id: string };
    const thread = await service.getThread(id);
    if (!thread) return reply.code(404).send({ error: "QQ 会话不存在" });
    const messages = await botStoreInstance.listMessages(thread.id);
    return { thread, messages };
  });

  app.patch("/api/qq/threads/:id", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { title?: unknown };
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title) return reply.code(400).send({ error: "会话名称不能为空" });
    const updated = await service.renameThread(id, title);
    if (!updated) return reply.code(404).send({ error: "QQ 会话不存在" });
    return { thread: updated };
  });

  app.delete("/api/qq/threads/:id", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });
    if (user.role !== "admin") return reply.code(403).send({ error: "仅管理员可删除 QQ 会话" });
    const { id } = req.params as { id: string };
    const ok = await service.deleteThread(id);
    if (!ok) return reply.code(404).send({ error: "QQ 会话不存在" });
    return reply.code(204).send();
  });

  app.get("/api/qq/events", async (req, reply) => {
    const queryToken = (req.query as { token?: string } | undefined)?.token;
    const header =
      req.headers.authorization ?? (queryToken ? `Bearer ${queryToken}` : undefined);
    const user = authenticate(header);
    if (!user) return reply.code(401).send({ error: "未授权" });

    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.flushHeaders?.();
    writeSse(reply, "connected", { ok: true });

    const unsubscribe = service.subscribeLive((ev) => writeSse(reply, ev.type, ev));
    const heartbeat = setInterval(() => {
      if (!reply.raw.writableEnded && !reply.raw.destroyed) {
        reply.raw.write(": ping\n\n");
      }
    }, SSE_HEARTBEAT_MS);
    heartbeat.unref?.();

    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
      req.raw.off("close", cleanup);
      reply.raw.off("close", cleanup);
    };
    req.raw.once("close", cleanup);
    reply.raw.once("close", cleanup);
  });
}
