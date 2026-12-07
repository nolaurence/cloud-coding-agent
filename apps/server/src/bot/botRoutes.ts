import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { AuthUser } from "@cca/protocol";
import {
  compactExpiredBotMessages,
  type BotCompactionOptions,
} from "./botCompaction.js";
import {
  listBotModels,
  resolveBotTarget,
  streamBotCompletion,
  type BotLlmDependencies,
  type BotLlmMessage,
} from "./botLlm.js";
import { botStore, type BotStore } from "./botStore.js";
import {
  BOT_MESSAGE_RETENTION_HOURS,
  type BotMessage,
  type BotModelSelection,
  type BotStreamSnapshot,
} from "./botTypes.js";

type Authenticate = (header: string | undefined) => AuthUser | null;

export interface BotRouteDependencies {
  store?: BotStore;
  llmDeps?: BotLlmDependencies;
  compactionOptions?: BotCompactionOptions;
}

const MAX_USER_MESSAGE_CHARS = 32_000;
const MAX_CONTEXT_MESSAGES = 40;
const MAX_CONTEXT_CHARS = 36_000;

function buildBotSystemPrompt(summary: string, now = Date.now()): string {
  const nowText = new Intl.DateTimeFormat("zh-CN", {
    dateStyle: "full",
    timeStyle: "short",
    hour12: false,
  }).format(new Date(now));

  const sections = [
    "你是用户的专属个人助手（Personal Bot），风格直接、敏锐、精炼、实用。",
    `当前时间：${nowText}`,
    [
      "对话原则：",
      "1. 回答切中要点，避免空话和冗余寒暄；复杂问题先给结论再展开。",
      "2. 你和用户之间只有一条持续的个人对话流；超过 48 小时的旧消息会自动压缩进下方「长期记忆摘要」并清理原文。",
      "3. 自然记住并运用长期记忆中的偏好、背景和上下文，无需反复强调记忆机制本身。",
      "4. 默认使用中文回复；若用户使用其他语言提问，则顺应对方语言。",
    ].join("\n"),
  ];

  if (summary.trim()) {
    sections.push(`【长期记忆摘要（48 小时前历史对话自动压缩）】\n${summary.trim()}`);
  }

  return sections.join("\n\n");
}

function buildLlmMessages(summary: string, activeMessages: readonly BotMessage[], now = Date.now()): BotLlmMessage[] {
  const selected: BotLlmMessage[] = [];
  let charBudget = MAX_CONTEXT_CHARS;
  const recent = activeMessages.slice(-MAX_CONTEXT_MESSAGES);

  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const msg = recent[i]!;
    const length = msg.content.length;
    if (selected.length > 0 && length > charBudget) break;
    selected.push({ role: msg.role, content: msg.content });
    charBudget -= length;
  }
  selected.reverse();

  return [{ role: "system", content: buildBotSystemPrompt(summary, now) }, ...selected];
}

function writeSseEvent(reply: FastifyReply, event: string, data: unknown): void {
  if (reply.raw.writableEnded || reply.raw.destroyed) return;
  reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function normalizeModelSelection(raw: unknown): BotModelSelection | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.providerId !== "string" || typeof obj.modelId !== "string") return null;
  const providerId = obj.providerId.trim();
  const modelId = obj.modelId.trim();
  if (!providerId || !modelId) return null;
  return { providerId, modelId };
}

export function registerBotRoutes(
  app: FastifyInstance,
  authenticate: Authenticate,
  deps: BotRouteDependencies = {},
): void {
  const storeInstance = deps.store ?? botStore;
  const inFlightUsers = new Set<string>();

  const runCompaction = (userId: string) =>
    compactExpiredBotMessages(userId, {
      ...deps.compactionOptions,
      store: storeInstance,
      llmDeps: deps.llmDeps,
    });

  app.get("/api/bot/stream", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });

    await runCompaction(user.username);
    const [conversation, messages] = await Promise.all([
      storeInstance.getConversation(user.username),
      storeInstance.listMessages(user.username),
    ]);
    const models = listBotModels(deps.llmDeps);
    const resolved = resolveBotTarget(null, conversation.model, deps.llmDeps);

    const snapshot: BotStreamSnapshot = {
      summary: conversation.summary,
      compactedCount: conversation.compactedCount,
      lastCompactedAt: conversation.lastCompactedAt,
      retentionHours: BOT_MESSAGE_RETENTION_HOURS,
      model: resolved
        ? { providerId: resolved.provider.id, modelId: resolved.modelId }
        : conversation.model,
      models,
      messages,
    };
    return snapshot;
  });

  app.put("/api/bot/model", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });

    const selection = normalizeModelSelection(req.body);
    if (!selection) {
      return reply.code(400).send({ error: "模型参数无效" });
    }
    const available = listBotModels(deps.llmDeps);
    const matched = available.find(
      (item) => item.providerId === selection.providerId && item.modelId === selection.modelId,
    );
    if (!matched) {
      return reply.code(400).send({ error: "所选模型不可用，请刷新页面后重试" });
    }
    const updated = await storeInstance.setConversationModel(user.username, selection);
    return { model: updated.model };
  });

  app.delete("/api/bot/memory", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });

    const updated = await storeInstance.clearMemory(user.username);
    return {
      summary: updated.summary,
      compactedCount: updated.compactedCount,
      lastCompactedAt: updated.lastCompactedAt,
    };
  });

  app.delete("/api/bot/messages", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });

    if (inFlightUsers.has(user.username)) {
      return reply.code(409).send({ error: "当前正在生成回复，请先停止后再清空" });
    }
    const queryParams = (req.query ?? {}) as { includeMemory?: string };
    const includeMemory = queryParams.includeMemory === "1" || queryParams.includeMemory === "true";
    const updated = await storeInstance.clearMessages(user.username, includeMemory);
    return {
      summary: updated.summary,
      compactedCount: updated.compactedCount,
      lastCompactedAt: updated.lastCompactedAt,
    };
  });

  app.post("/api/bot/messages", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });

    if (inFlightUsers.has(user.username)) {
      return reply.code(409).send({ error: "上一条回复仍在生成中，请先停止或等待完成" });
    }

    const body = (req.body ?? {}) as { content?: unknown; model?: unknown };
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!content) {
      return reply.code(400).send({ error: "消息内容不能为空" });
    }
    if (content.length > MAX_USER_MESSAGE_CHARS) {
      return reply.code(400).send({ error: `单条消息不能超过 ${MAX_USER_MESSAGE_CHARS} 个字符` });
    }

    const requestedModel = normalizeModelSelection(body.model);
    inFlightUsers.add(user.username);

    try {
      const compaction = await runCompaction(user.username);
      let conversation = await storeInstance.getConversation(user.username);
      const target = resolveBotTarget(requestedModel, conversation.model, deps.llmDeps);
      if (!target) {
        inFlightUsers.delete(user.username);
        return reply.code(400).send({
          error: "尚未配置可用的模型服务，请先在「设置 → 模型服务」中添加模型，或配置 BOT_API_BASE_URL 与 BOT_MODEL",
        });
      }

      if (
        requestedModel &&
        (conversation.model?.providerId !== target.provider.id ||
          conversation.model?.modelId !== target.modelId)
      ) {
        conversation = await storeInstance.setConversationModel(user.username, {
          providerId: target.provider.id,
          modelId: target.modelId,
        });
      }

      const now = Date.now();
      const userMessage: BotMessage = {
        id: `bot_msg_${crypto.randomUUID()}`,
        userId: user.username,
        role: "user",
        content,
        createdAt: now,
      };
      await storeInstance.appendMessage(userMessage);
      const activeMessages = await storeInstance.listMessages(user.username);

      // Hijack reply for raw SSE streaming while preserving CORS headers set by @fastify/cors
      const existingHeaders = reply.getHeaders();
      const rawHeaders: Record<string, string | string[] | number> = {};
      for (const [key, value] of Object.entries(existingHeaders)) {
        if (value !== undefined) rawHeaders[key] = value;
      }
      reply.hijack();
      reply.raw.writeHead(200, {
        ...rawHeaders,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      reply.raw.flushHeaders?.();

      const abortController = new AbortController();
      let clientDisconnected = false;
      const onClose = () => {
        if (!reply.raw.writableEnded) {
          clientDisconnected = true;
          abortController.abort();
        }
      };
      req.raw.once("close", onClose);
      reply.raw.once("close", onClose);

      writeSseEvent(reply, "init", {
        userMessage,
        model: { providerId: target.provider.id, modelId: target.modelId },
        modelLabel: target.label,
        summary: conversation.summary,
        compactedCount: conversation.compactedCount,
        lastCompactedAt: conversation.lastCompactedAt,
        compactedNow: compaction.compactedCount,
      });

      let assistantContent = "";
      let assistantReasoning = "";

      try {
        const llmMessages = buildLlmMessages(conversation.summary, activeMessages, now);
        await streamBotCompletion(
          target,
          llmMessages,
          {
            onDelta: (delta) => {
              assistantContent += delta;
              writeSseEvent(reply, "delta", { delta });
            },
            onReasoning: (delta) => {
              assistantReasoning += delta;
              writeSseEvent(reply, "reasoning", { delta });
            },
          },
          {
            signal: abortController.signal,
            fetchImpl: deps.llmDeps?.fetchImpl,
          },
        );

        const assistantMessage: BotMessage = {
          id: `bot_msg_${crypto.randomUUID()}`,
          userId: user.username,
          role: "assistant",
          content: assistantContent.trim() || "（无回复内容）",
          ...(assistantReasoning.trim() ? { reasoning: assistantReasoning.trim() } : {}),
          modelLabel: target.label,
          createdAt: Date.now(),
        };
        await storeInstance.appendMessage(assistantMessage);
        writeSseEvent(reply, "done", { assistantMessage });
      } catch (error) {
        const isAbort =
          clientDisconnected ||
          abortController.signal.aborted ||
          (error instanceof Error && error.name === "AbortError");
        if (isAbort) {
          if (assistantContent.trim()) {
            const partialMessage: BotMessage = {
              id: `bot_msg_${crypto.randomUUID()}`,
              userId: user.username,
              role: "assistant",
              content: assistantContent.trim(),
              ...(assistantReasoning.trim() ? { reasoning: assistantReasoning.trim() } : {}),
              modelLabel: target.label,
              createdAt: Date.now(),
            };
            await storeInstance.appendMessage(partialMessage);
            writeSseEvent(reply, "done", { assistantMessage: partialMessage, aborted: true });
          }
        } else {
          const message = error instanceof Error ? error.message : "生成回复失败";
          writeSseEvent(reply, "error", { error: message });
        }
      } finally {
        req.raw.off("close", onClose);
        reply.raw.off("close", onClose);
        inFlightUsers.delete(user.username);
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      }
      return;
    } catch (error) {
      inFlightUsers.delete(user.username);
      if (!reply.sent) {
        const message = error instanceof Error ? error.message : "发送消息失败";
        return reply.code(500).send({ error: message });
      }
    }
  });
}
