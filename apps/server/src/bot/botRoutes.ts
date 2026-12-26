import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { AuthUser, Mem0Config } from "@cca/protocol";
import type { ThreadSearchDependencies } from "../threadSearch.js";
import type { BotCodingBridge } from "./botCodingBridge.js";
import { compactExpiredBotMessages, type BotCompactionOptions } from "./botCompaction.js";
import {
  botCronStore,
  type BotCronScheduler,
  type BotCronStore,
} from "./botCron.js";
import {
  buildLlmMessages,
  executeBotCronJob,
  runBotToolLoop,
} from "./botEngine.js";
import {
  listBotModels,
  resolveBotTarget,
  type BotLlmDependencies,
} from "./botLlm.js";
import {
  addMem0Messages,
  deleteAllMem0UserMemories,
  deleteMem0Memory,
  getMem0Status,
  listMem0Memories,
  resolveMem0Config,
  searchMem0Memories,
  testMem0Connection,
  toMem0PrefixedId,
  updateMem0Memory,
  type BotMem0Dependencies,
  type Mem0Record,
} from "./botMem0.js";
import { stripBubbleDelimiters } from "./botBubbles.js";
import {
  isBotPersonaPreset,
  MAX_BOT_PERSONA_CUSTOM_PROMPT_CHARS,
  normalizeBotPersona,
} from "./botPersona.js";
import { botStore, type BotStore } from "./botStore.js";
import {
  BOT_MESSAGE_RETENTION_HOURS,
  type BotDispatchedTaskRef,
  type BotMessage,
  type BotMessageMeta,
  type BotModelSelection,
  type BotStreamSnapshot,
  type BotToolTrace,
} from "./botTypes.js";

type Authenticate = (header: string | undefined) => AuthUser | null;

export interface BotRouteDependencies {
  store?: BotStore;
  cronStore?: BotCronStore;
  cronScheduler?: BotCronScheduler;
  codingBridge?: BotCodingBridge;
  llmDeps?: BotLlmDependencies;
  compactionOptions?: BotCompactionOptions;
  threadSearchDeps?: ThreadSearchDependencies;
  webFetchImpl?: typeof fetch;
  webEnv?: NodeJS.ProcessEnv;
  mem0Deps?: BotMem0Dependencies;
}

const MAX_USER_MESSAGE_CHARS = 32_000;
const SSE_HEARTBEAT_MS = 25_000;

function writeSseEvent(reply: FastifyReply, event: string, data: unknown): void {
  if (reply.raw.writableEnded || reply.raw.destroyed) return;
  reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function startSseResponse(reply: FastifyReply): void {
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
  const cronStoreInstance = deps.cronStore ?? botCronStore;
  const inFlightUsers = new Map<string, AbortController>();

  const acquireInFlightSlot = async (
    username: string,
    nextController: AbortController,
    steer: boolean,
  ): Promise<boolean> => {
    const deadline = Date.now() + (steer ? 1600 : 0);
    while (true) {
      const existing = inFlightUsers.get(username);
      if (!existing) {
        inFlightUsers.set(username, nextController);
        return true;
      }
      if (!steer) return false;
      existing.abort();
      if (Date.now() >= deadline) {
        if (inFlightUsers.get(username) === existing) {
          inFlightUsers.set(username, nextController);
          return true;
        }
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  };

  const releaseInFlightSlot = (username: string, controller: AbortController) => {
    if (inFlightUsers.get(username) === controller) {
      inFlightUsers.delete(username);
    }
  };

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
    const [conversation, messages, crons] = await Promise.all([
      storeInstance.getConversation(user.username),
      storeInstance.listMessages(user.username),
      cronStoreInstance.listJobs(user.username),
    ]);
    const models = listBotModels(deps.llmDeps);
    const resolved = resolveBotTarget(null, conversation.model, deps.llmDeps);

    const snapshot: BotStreamSnapshot = {
      summary: conversation.summary,
      compactedCount: conversation.compactedCount,
      lastCompactedAt: conversation.lastCompactedAt,
      compactedUntilAt: conversation.compactedUntilAt,
      retentionHours: BOT_MESSAGE_RETENTION_HOURS,
      model: resolved
        ? { providerId: resolved.provider.id, modelId: resolved.modelId }
        : conversation.model,
      persona: conversation.persona,
      models,
      messages,
      crons,
      memoryStats: {
        activeCount: 0,
        pinnedCount: 0,
        episodeCount: 0,
        autoExtract: true,
        mem0: getMem0Status(deps.mem0Deps),
      },
    };
    return snapshot;
  });

  // Live SSE channel for proactive Cron pushes & background Coding Agent completion callbacks
  app.get("/api/bot/events", async (req, reply) => {
    const queryToken = (req.query as { token?: string } | undefined)?.token;
    const header =
      req.headers.authorization ?? (queryToken ? `Bearer ${queryToken}` : undefined);
    const user = authenticate(header);
    if (!user) return reply.code(401).send({ error: "未授权" });

    startSseResponse(reply);
    writeSseEvent(reply, "connected", { ok: true });

    const unsubscribe = storeInstance.subscribeLive(user.username, (event) => {
      writeSseEvent(reply, event.type, event);
    });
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

  app.put("/api/bot/persona", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });

    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply.code(400).send({ error: "对话风格参数无效" });
    }
    if (body.preset !== undefined && !isBotPersonaPreset(body.preset)) {
      return reply.code(400).send({ error: "不支持的对话风格预设" });
    }
    if (
      typeof body.customPrompt === "string" &&
      body.customPrompt.trim().length > MAX_BOT_PERSONA_CUSTOM_PROMPT_CHARS
    ) {
      return reply.code(400).send({
        error: `自定义人设不能超过 ${MAX_BOT_PERSONA_CUSTOM_PROMPT_CHARS} 个字符`,
      });
    }

    const current = await storeInstance.getConversation(user.username);
    const nextPersona = normalizeBotPersona({
      preset: body.preset ?? current.persona.preset,
      customPrompt: body.customPrompt ?? current.persona.customPrompt,
      multiBubble: body.multiBubble ?? current.persona.multiBubble,
    });
    const updated = await storeInstance.setConversationPersona(user.username, nextPersona);
    return { persona: updated.persona };
  });

  app.post("/api/bot/memory/mem0/test", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });
    const body = req.body as Mem0Config | undefined;
    if (body && typeof body === "object" && Object.keys(body).length > 0 && user.role !== "admin") {
      return reply.code(403).send({ error: "仅管理员可测试自定义 Mem0 配置" });
    }
    const override = body && typeof body === "object" && Object.keys(body).length > 0 ? body : null;
    return testMem0Connection(user.username, override, deps.mem0Deps);
  });

  app.get("/api/bot/memories", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });
    const conversation = await storeInstance.getConversation(user.username);
    const query = ((req.query ?? {}) as { q?: string }).q?.trim();
    const mem0Cfg = resolveMem0Config(deps.mem0Deps);
    let records: Mem0Record[] = [];
    let mem0Error: string | undefined;
    if (mem0Cfg.active) {
      try {
        records = query
          ? await searchMem0Memories(user.username, query, { limit: 20, deps: deps.mem0Deps })
          : await listMem0Memories(user.username, deps.mem0Deps);
      } catch (error) {
        mem0Error = error instanceof Error ? error.message : "无法连接 Mem0 服务";
      }
    }
    const memories = records.map((rec) => ({
      id: toMem0PrefixedId(rec.id),
      userId: user.username,
      category: rec.category,
      content: rec.memory,
      tags: rec.tags,
      source: "mem0" as const,
      importance: 3,
      pinned: false,
      status: "active" as const,
      accessCount: 0,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    }));
    return {
      memories,
      episodes: [],
      stats: {
        activeCount: memories.length,
        pinnedCount: 0,
        episodeCount: 0,
        autoExtract: true,
        mem0: getMem0Status(deps.mem0Deps, {
          ...(mem0Cfg.active && !mem0Error ? { memoryCount: memories.length } : {}),
          ...(mem0Error ? { error: mem0Error } : {}),
        }),
      },
      legacySummary: conversation.summary,
    };
  });

  app.post("/api/bot/memories", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });
    const body = (req.body ?? {}) as { content?: string; category?: string; tags?: string[] };
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!content) return reply.code(400).send({ error: "记忆内容不能为空" });
    if (!resolveMem0Config(deps.mem0Deps).active) {
      return reply.code(400).send({ error: "请先在「设置 → 通用」中启用并配置 Mem0 记忆服务" });
    }
    const category = body.category ?? "fact";
    const tags = Array.isArray(body.tags) ? body.tags : [];
    const res = await addMem0Messages(user.username, [{ role: "user", content }], {
      infer: false,
      metadata: { category, tags, source: "manual" },
      deps: deps.mem0Deps,
    });
    if (!res.ok) return reply.code(502).send({ error: res.error ?? "写入 Mem0 失败" });
    const now = Date.now();
    return {
      memory: {
        id: toMem0PrefixedId(res.ids[0] ?? crypto.randomUUID()),
        userId: user.username,
        category,
        content,
        tags,
        source: "mem0",
        importance: 3,
        pinned: false,
        status: "active",
        accessCount: 0,
        createdAt: now,
        updatedAt: now,
      },
      stats: { activeCount: 0, pinnedCount: 0, episodeCount: 0, autoExtract: true, mem0: getMem0Status(deps.mem0Deps) },
    };
  });

  app.patch("/api/bot/memories/:id", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { content?: string; category?: string; tags?: string[] };
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!content) return reply.code(400).send({ error: "记忆内容不能为空" });
    const ok = await updateMem0Memory(id, content, {
      metadata: { ...(body.category ? { category: body.category } : {}), ...(body.tags ? { tags: body.tags } : {}) },
      deps: deps.mem0Deps,
    });
    if (!ok) return reply.code(404).send({ error: "更新 Mem0 记忆失败或条目不存在" });
    const now = Date.now();
    return {
      memory: {
        id,
        userId: user.username,
        category: body.category ?? "fact",
        content,
        tags: body.tags ?? [],
        source: "mem0",
        importance: 3,
        pinned: false,
        status: "active",
        accessCount: 0,
        createdAt: now,
        updatedAt: now,
      },
      stats: { activeCount: 0, pinnedCount: 0, episodeCount: 0, autoExtract: true, mem0: getMem0Status(deps.mem0Deps) },
    };
  });

  app.delete("/api/bot/memories/:id", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });
    const { id } = req.params as { id: string };
    const ok = await deleteMem0Memory(id, deps.mem0Deps);
    if (!ok) return reply.code(404).send({ error: "记忆条目不存在" });
    return reply.code(204).send();
  });

  app.delete("/api/bot/memory", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });

    const updated = await storeInstance.clearMemory(user.username);
    if (resolveMem0Config(deps.mem0Deps).active) {
      await deleteAllMem0UserMemories(user.username, deps.mem0Deps);
    }
    return {
      summary: updated.summary,
      compactedCount: updated.compactedCount,
      lastCompactedAt: updated.lastCompactedAt,
      compactedUntilAt: updated.compactedUntilAt,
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
    if (includeMemory && resolveMem0Config(deps.mem0Deps).active) {
      await deleteAllMem0UserMemories(user.username, deps.mem0Deps);
    }
    return {
      summary: updated.summary,
      compactedCount: updated.compactedCount,
      lastCompactedAt: updated.lastCompactedAt,
      compactedUntilAt: updated.compactedUntilAt,
    };
  });

  // --- Scheduled tasks (Cron) CRUD ---

  app.get("/api/bot/crons", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });
    const crons = await cronStoreInstance.listJobs(user.username);
    return { crons };
  });

  app.post("/api/bot/crons", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });
    const body = (req.body ?? {}) as {
      name?: unknown;
      cronExpr?: unknown;
      prompt?: unknown;
      enabled?: unknown;
    };
    try {
      const job = await cronStoreInstance.createJob(user.username, {
        name: typeof body.name === "string" ? body.name : "",
        cronExpr: typeof body.cronExpr === "string" ? body.cronExpr : "",
        prompt: typeof body.prompt === "string" ? body.prompt : "",
        enabled: body.enabled !== false,
      });
      return { job };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "创建定时任务失败" });
    }
  });

  app.patch("/api/bot/crons/:id", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as {
      name?: unknown;
      cronExpr?: unknown;
      prompt?: unknown;
      enabled?: unknown;
    };
    try {
      const job = await cronStoreInstance.updateJob(user.username, id, {
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.cronExpr === "string" ? { cronExpr: body.cronExpr } : {}),
        ...(typeof body.prompt === "string" ? { prompt: body.prompt } : {}),
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      });
      return { job };
    } catch (error) {
      const msg = error instanceof Error ? error.message : "更新定时任务失败";
      return reply.code(msg.includes("不存在") ? 404 : 400).send({ error: msg });
    }
  });

  app.delete("/api/bot/crons/:id", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });
    const { id } = req.params as { id: string };
    const deleted = await cronStoreInstance.deleteJob(user.username, id);
    if (!deleted) return reply.code(404).send({ error: "定时任务不存在" });
    return reply.code(204).send();
  });

  app.post("/api/bot/crons/:id/run", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });
    const { id } = req.params as { id: string };
    const job = await cronStoreInstance.getJob(user.username, id);
    if (!job) return reply.code(404).send({ error: "定时任务不存在" });

    try {
      const updated = deps.cronScheduler
        ? await deps.cronScheduler.runJob(job)
        : await (async () => {
            await executeBotCronJob(job, {
              store: storeInstance,
              cronStore: cronStoreInstance,
              llmDeps: deps.llmDeps,
              compactionOptions: deps.compactionOptions,
              codingBridge: deps.codingBridge,
              threadSearchDeps: deps.threadSearchDeps,
              webFetchImpl: deps.webFetchImpl,
              webEnv: deps.webEnv,
            });
            const done = {
              ...job,
              lastRunAt: Date.now(),
              lastStatus: "ok" as const,
              lastError: null,
              updatedAt: Date.now(),
            };
            await cronStoreInstance.saveJobState(done);
            await cronStoreInstance.notifyCronsChanged(user.username);
            return done;
          })();
      return { job: updated };
    } catch (error) {
      return reply.code(500).send({
        error: error instanceof Error ? error.message : "执行定时任务失败",
      });
    }
  });

  app.post("/api/bot/messages", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });

    const body = (req.body ?? {}) as { content?: unknown; model?: unknown; steer?: unknown };
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!content) {
      return reply.code(400).send({ error: "消息内容不能为空" });
    }
    if (content.length > MAX_USER_MESSAGE_CHARS) {
      return reply.code(400).send({ error: `单条消息不能超过 ${MAX_USER_MESSAGE_CHARS} 个字符` });
    }

    const steer = body.steer === true;
    const abortController = new AbortController();
    if (!(await acquireInFlightSlot(user.username, abortController, steer))) {
      return reply.code(409).send({ error: "上一条回复仍在生成中，请先停止或等待完成" });
    }

    const requestedModel = normalizeModelSelection(body.model);

    try {
      const compaction = await runCompaction(user.username);
      let conversation = await storeInstance.getConversation(user.username);
      const target = resolveBotTarget(requestedModel, conversation.model, deps.llmDeps);
      if (!target) {
        releaseInFlightSlot(user.username, abortController);
        return reply.code(400).send({
          error:
            "尚未配置可用的模型服务，请先在「设置 → 模型」中添加模型，或配置 BOT_API_BASE_URL 与 BOT_MODEL",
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

      startSseResponse(reply);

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
        compactedUntilAt: conversation.compactedUntilAt,
        compactedNow: compaction.compactedCount,
      });

      const turnId = `bot_turn_${crypto.randomUUID()}`;
      let activeBubbleContent = "";
      let assistantReasoning = "";
      const observedTools: BotToolTrace[] = [];
      const observedTasks: BotDispatchedTaskRef[] = [];
      const committedMessages: BotMessage[] = [];
      let lastBubbleTimestamp = now;
      let persistQueue: Promise<void> = Promise.resolve();

      const nextBubbleTimestamp = () => {
        const current = Date.now();
        lastBubbleTimestamp = Math.max(current, lastBubbleTimestamp + 1);
        return lastBubbleTimestamp;
      };

      try {
        const mem0Cfg = resolveMem0Config(deps.mem0Deps);
        const mem0Memories = mem0Cfg.active
          ? await searchMem0Memories(user.username, content, { deps: deps.mem0Deps })
          : [];
        const llmMessages = buildLlmMessages(conversation.summary, activeMessages, {
          now,
          hasCodingBridge: Boolean(deps.codingBridge),
          mem0Active: mem0Cfg.active,
          mem0Memories,
          persona: conversation.persona,
          compactedUntilAt: conversation.compactedUntilAt,
        });
        const turn = await runBotToolLoop(
          target,
          llmMessages,
          {
            userId: user.username,
            botStore: storeInstance,
            codingBridge: deps.codingBridge,
            cronStore: cronStoreInstance,
            threadSearchDeps: deps.threadSearchDeps,
            webFetchImpl: deps.webFetchImpl,
            webEnv: deps.webEnv,
            mem0Deps: deps.mem0Deps,
            mem0Active: mem0Cfg.active,
          },
          {
            onDelta: (delta) => {
              activeBubbleContent += delta;
              writeSseEvent(reply, "delta", { delta });
            },
            onReasoning: (delta) => {
              assistantReasoning += delta;
              writeSseEvent(reply, "reasoning", { delta });
            },
            onBubbleComplete: (bubbleText, bubbleIndex) => {
              activeBubbleContent = "";
              const bubbleMessage: BotMessage = {
                id: `bot_msg_${crypto.randomUUID()}`,
                userId: user.username,
                role: "assistant",
                content: bubbleText,
                modelLabel: target.label,
                meta: {
                  kind: "chat",
                  turnId,
                  bubbleIndex,
                },
                createdAt: nextBubbleTimestamp(),
              };
              committedMessages.push(bubbleMessage);
              writeSseEvent(reply, "message_commit", { message: bubbleMessage });
              persistQueue = persistQueue.then(async () => {
                await storeInstance.appendMessage(bubbleMessage);
              });
            },
            onToolStart: (event) => {
              writeSseEvent(reply, "tool_start", event);
            },
            onToolEnd: (event) => {
              observedTools.push({
                name: event.name,
                label: event.label,
                summary: event.summary,
                ok: event.ok,
              });
              if (event.dispatchedTask) observedTasks.push(event.dispatchedTask);
              writeSseEvent(reply, "tool_end", event);
            },
          },
          {
            signal: abortController.signal,
            fetchImpl: deps.llmDeps?.fetchImpl,
            multiBubble: conversation.persona.multiBubble,
          },
        );

        await persistQueue;

        const remainingBubbles = turn.bubbles.slice(committedMessages.length);
        const hasExtraMeta =
          turn.tools.length > 0 || turn.tasks.length > 0 || turn.choices.length > 0;
        const buildFinalMeta = (bubbleIndex: number, includeTurnGroup: boolean): BotMessageMeta | undefined => {
          if (!hasExtraMeta && !includeTurnGroup) return undefined;
          return {
            kind: "chat",
            ...(includeTurnGroup ? { turnId, bubbleIndex } : {}),
            ...(turn.tools.length > 0 ? { tools: turn.tools } : {}),
            ...(turn.tasks.length > 0 ? { tasks: turn.tasks } : {}),
            ...(turn.choices.length > 0 ? { choices: turn.choices } : {}),
          };
        };

        let assistantMessage: BotMessage;
        if (remainingBubbles.length > 0) {
          const finalText = remainingBubbles.join("\n\n").trim();
          const bubbleIndex = committedMessages.length;
          const includeTurnGroup = committedMessages.length > 0;
          const meta = buildFinalMeta(bubbleIndex, includeTurnGroup);
          assistantMessage = {
            id: `bot_msg_${crypto.randomUUID()}`,
            userId: user.username,
            role: "assistant",
            content: finalText,
            ...(turn.reasoning ? { reasoning: turn.reasoning } : {}),
            modelLabel: target.label,
            ...(meta ? { meta } : {}),
            createdAt: nextBubbleTimestamp(),
          };
          await storeInstance.appendMessage(assistantMessage);
          committedMessages.push(assistantMessage);
        } else if (committedMessages.length > 0) {
          const last = committedMessages[committedMessages.length - 1]!;
          const mergedMeta = buildFinalMeta(
            last.meta?.bubbleIndex ?? committedMessages.length - 1,
            true,
          );
          const updatedLast: BotMessage = {
            ...last,
            ...(turn.reasoning ? { reasoning: turn.reasoning } : {}),
            ...(mergedMeta ? { meta: mergedMeta } : {}),
          };
          if (turn.reasoning || hasExtraMeta) {
            await storeInstance.appendMessage(updatedLast);
            committedMessages[committedMessages.length - 1] = updatedLast;
          }
          assistantMessage = updatedLast;
        } else {
          const meta = buildFinalMeta(0, false);
          assistantMessage = {
            id: `bot_msg_${crypto.randomUUID()}`,
            userId: user.username,
            role: "assistant",
            content: "（无回复内容）",
            ...(turn.reasoning ? { reasoning: turn.reasoning } : {}),
            modelLabel: target.label,
            ...(meta ? { meta } : {}),
            createdAt: nextBubbleTimestamp(),
          };
          await storeInstance.appendMessage(assistantMessage);
          committedMessages.push(assistantMessage);
        }

        writeSseEvent(reply, "done", {
          assistantMessage,
          assistantMessages: committedMessages,
        });

        const combinedAssistantText = committedMessages
          .map((item) => item.content.trim())
          .filter(Boolean)
          .join("\n\n");
        if (mem0Cfg.active && combinedAssistantText) {
          void addMem0Messages(
            user.username,
            [
              { role: "user", content },
              { role: "assistant", content: combinedAssistantText },
            ],
            { infer: true, metadata: { source: "extracted" }, deps: deps.mem0Deps },
          ).catch(() => {});
        }
      } catch (error) {
        await persistQueue.catch(() => {});
        const isAbort =
          clientDisconnected ||
          abortController.signal.aborted ||
          (error instanceof Error && error.name === "AbortError");
        if (isAbort) {
          const partialText = stripBubbleDelimiters(activeBubbleContent);
          if (partialText || observedTasks.length > 0) {
            const bubbleIndex = committedMessages.length;
            const includeTurnGroup = committedMessages.length > 0;
            const meta: BotMessageMeta | undefined =
              observedTools.length > 0 || observedTasks.length > 0 || includeTurnGroup
                ? {
                    kind: "chat",
                    ...(includeTurnGroup ? { turnId, bubbleIndex } : {}),
                    ...(observedTools.length > 0 ? { tools: observedTools } : {}),
                    ...(observedTasks.length > 0 ? { tasks: observedTasks } : {}),
                  }
                : undefined;
            const partialMessage: BotMessage = {
              id: `bot_msg_${crypto.randomUUID()}`,
              userId: user.username,
              role: "assistant",
              content: partialText || "（已中断生成）",
              ...(assistantReasoning.trim() ? { reasoning: assistantReasoning.trim() } : {}),
              modelLabel: target.label,
              ...(meta ? { meta } : {}),
              createdAt: nextBubbleTimestamp(),
            };
            await storeInstance.appendMessage(partialMessage);
            committedMessages.push(partialMessage);
            writeSseEvent(reply, "done", {
              assistantMessage: partialMessage,
              assistantMessages: committedMessages,
              aborted: true,
            });
          } else if (committedMessages.length > 0) {
            writeSseEvent(reply, "done", {
              assistantMessage: committedMessages[committedMessages.length - 1]!,
              assistantMessages: committedMessages,
              aborted: true,
            });
          }
        } else {
          const message = error instanceof Error ? error.message : "生成回复失败";
          writeSseEvent(reply, "error", { error: message });
        }
      } finally {
        req.raw.off("close", onClose);
        reply.raw.off("close", onClose);
        releaseInFlightSlot(user.username, abortController);
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      }
      return;
    } catch (error) {
      releaseInFlightSlot(user.username, abortController);
      if (!reply.sent) {
        const message = error instanceof Error ? error.message : "发送消息失败";
        return reply.code(500).send({ error: message });
      }
    }
  });
}
