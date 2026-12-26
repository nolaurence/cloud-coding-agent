import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import type { ModelProviderConfig } from "@cca/protocol";
import { closeDb, initDb, query, usingDatabase } from "../db.js";
import { store } from "../store.js";
import { createBotCodingBridge } from "./botCodingBridge.js";
import { computeQqThreadId, QqBotService } from "./qqBot.js";
import { BotStore } from "./botStore.js";
import {
  buildFallbackSummary,
  compactExpiredBotMessages,
  sweepExpiredBotConversations,
} from "./botCompaction.js";
import {
  buildProviderEndpoint,
  listBotModels,
  streamBotCompletion,
  type ResolvedBotTarget,
} from "./botLlm.js";
import { registerBotRoutes } from "./botRoutes.js";
import { BOT_MESSAGE_RETENTION_MS } from "./botTypes.js";
import {
  BotCronScheduler,
  BotCronStore,
  computeNextCronRun,
  parseCronExpression,
} from "./botCron.js";
import { BOT_BUBBLE_DELIMITER, BubbleStreamSplitter } from "./botBubbles.js";
import { buildBotSystemPrompt, buildLlmMessages, executeBotCronJob, runBotToolLoop } from "./botEngine.js";
import {
  parseBingRssXml,
  parseDuckDuckGoHtml,
  runBotWebFetch,
  runBotWebSearch,
} from "./botWebTools.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

test("BotStore isolates one single stream per user and persists in SQLite tables", async (t) => {
  const dir = makeTempDir("cca-bot-db-");
  const dbPath = path.join(dir, "bot.db").replaceAll(path.sep, "/");
  t.after(async () => {
    if (usingDatabase()) await closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await initDb(`sqlite:${dbPath}`);
  const store = new BotStore(path.join(dir, "bot-conversations.json"));
  await store.init();

  const now = Date.now();
  await store.appendMessage({
    id: "m1",
    userId: "alice",
    role: "user",
    content: "你好，我是 Alice",
    createdAt: now - 1000,
  });
  await store.appendMessage({
    id: "m2",
    userId: "alice",
    role: "assistant",
    content: "你好 Alice！",
    modelLabel: "DeepSeek / deepseek-chat",
    createdAt: now,
  });
  await store.appendMessage({
    id: "m3",
    userId: "bob",
    role: "user",
    content: "我是 Bob",
    createdAt: now,
  });

  const aliceMessages = await store.listMessages("alice");
  const bobMessages = await store.listMessages("bob");
  assert.equal(aliceMessages.length, 2);
  assert.equal(bobMessages.length, 1);
  assert.equal(bobMessages[0]?.content, "我是 Bob");

  // Verify dedicated tables exist and hold the rows (completely separate from threads)
  const convRows = await query<{ user_id: string }>("SELECT user_id FROM bot_conversations ORDER BY user_id ASC");
  assert.deepEqual(convRows.rows.map((r) => r.user_id), ["alice", "bob"]);
  const msgRows = await query<{ id: string }>("SELECT id FROM bot_messages ORDER BY id ASC");
  assert.deepEqual(msgRows.rows.map((r) => r.id), ["m1", "m2", "m3"]);
});

test("compactExpiredBotMessages compacts messages older than 48h into summary while preserving chat stream", async (t) => {
  const dir = makeTempDir("cca-bot-compact-");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const store = new BotStore(path.join(dir, "bot-conversations.json"));
  await store.init();

  const now = 1_800_000_000_000;
  const oldTs1 = now - BOT_MESSAGE_RETENTION_MS - 3_600_000; // 49h ago
  const oldTs2 = now - BOT_MESSAGE_RETENTION_MS - 1_000;     // 48h + 1s ago
  const freshTs = now - 60_000;                            // 1m ago

  await store.appendMessage({ id: "old-1", userId: "alice", role: "user", content: "我喜欢喝美式咖啡", createdAt: oldTs1 });
  await store.appendMessage({ id: "old-2", userId: "alice", role: "assistant", content: "记住了，你喜欢美式咖啡。", createdAt: oldTs2 });
  await store.appendMessage({ id: "fresh-1", userId: "alice", role: "user", content: "今天天气怎么样？", createdAt: freshTs });

  let capturedExpiredIds: string[] = [];
  const first = await compactExpiredBotMessages("alice", {
    store,
    now,
    summarizer: async ({ previousSummary, expiredMessages }) => {
      assert.equal(previousSummary, "");
      capturedExpiredIds = expiredMessages.map((m) => m.id);
      return "- 用户偏好：喜欢喝美式咖啡";
    },
  });

  assert.equal(first.compactedCount, 2);
  assert.equal(first.totalCompactedCount, 2);
  assert.equal(first.compactedUntilAt, oldTs2);
  assert.equal(first.usedFallback, false);
  assert.equal(first.summary, "- 用户偏好：喜欢喝美式咖啡");
  assert.deepEqual(capturedExpiredIds, ["old-1", "old-2"]);

  // Messages stay intact in the visible chat stream
  const allAfterFirst = await store.listMessages("alice");
  assert.deepEqual(allAfterFirst.map((m) => m.id), ["old-1", "old-2", "fresh-1"]);

  // LLM working context excludes compacted messages at or before compactedUntilAt
  const llmMsgs = buildLlmMessages(first.summary, allAfterFirst, {
    compactedUntilAt: first.compactedUntilAt,
  });
  assert.equal(llmMsgs.length, 2); // system + fresh-1
  assert.ok(llmMsgs[1]?.content.startsWith("今天天气怎么样？"));
  assert.ok(llmMsgs[1]?.content.includes("[当前时间："));
  assert.ok(!llmMsgs[0]?.content.includes("当前时间："));

  // Second run at same timestamp should be a no-op
  const noop = await compactExpiredBotMessages("alice", {
    store,
    now,
    summarizer: async () => {
      throw new Error("should not be called when nothing expired");
    },
  });
  assert.equal(noop.compactedCount, 0);
  assert.equal(noop.totalCompactedCount, 2);

  // Advance clock > 48h later; fresh-1 expires and merges with existing summary via fallback when summarizer fails
  const later = now + BOT_MESSAGE_RETENTION_MS + 10_000;
  const sweep = await sweepExpiredBotConversations({
    store,
    now: later,
    summarizer: async () => {
      throw new Error("upstream unavailable");
    },
  });
  assert.equal(sweep.usersCompacted, 1);
  assert.equal(sweep.messagesCompacted, 1);

  const afterSweepMessages = await store.listMessages("alice");
  assert.equal(afterSweepMessages.length, 3);

  const conv = await store.getConversation("alice");
  assert.equal(conv.compactedCount, 3);
  assert.equal(conv.compactedUntilAt, freshTs);
  assert.ok(conv.summary.includes("喜欢喝美式咖啡"));
  assert.ok(conv.summary.includes("今天天气怎么样"));
});

test("buildProviderEndpoint and streamBotCompletion support OpenAI, Responses, Azure, and Anthropic", async () => {
  const openaiProvider: ModelProviderConfig = {
    id: "p-openai",
    name: "OpenAI",
    type: "openai",
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-test",
    wireApi: "completions",
    models: [{ id: "gpt-4o" }],
  };
  assert.equal(
    buildProviderEndpoint(openaiProvider, "gpt-4o"),
    "https://api.example.com/v1/chat/completions",
  );
  assert.equal(
    buildProviderEndpoint({ ...openaiProvider, wireApi: "responses" }, "gpt-5"),
    "https://api.example.com/v1/responses",
  );
  assert.equal(
    buildProviderEndpoint(
      { ...openaiProvider, type: "azure", baseUrl: "https://my-azure.openai.azure.com", azureApiVersion: "2024-10-21" },
      "dep-1",
    ),
    "https://my-azure.openai.azure.com/openai/deployments/dep-1/chat/completions?api-version=2024-10-21",
  );
  assert.equal(
    buildProviderEndpoint({ ...openaiProvider, type: "anthropic", baseUrl: "https://api.anthropic.com" }, "claude"),
    "https://api.anthropic.com/v1/messages",
  );
  assert.equal(
    buildProviderEndpoint({ ...openaiProvider, type: "anthropic", baseUrl: "https://api.deepseek.com/anthropic/v1" }, "ds"),
    "https://api.deepseek.com/anthropic/v1/messages",
  );

  // Stream OpenAI Chat Completions with reasoning + text
  const deltas: string[] = [];
  const reasons: string[] = [];
  const target: ResolvedBotTarget = {
    provider: openaiProvider,
    modelId: "gpt-4o",
    label: "OpenAI / gpt-4o",
  };
  const result = await streamBotCompletion(
    target,
    [{ role: "user", content: "hi" }],
    {
      onDelta: (d) => deltas.push(d),
      onReasoning: (r) => reasons.push(r),
    },
    {
      fetchImpl: async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"reasoning_content":"先想想"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"世界"}}]}\n\n',
          "data: [DONE]\n\n",
        ]),
    },
  );
  assert.equal(result.reasoning, "先想想");
  assert.equal(result.content, "你好世界");
  assert.deepEqual(deltas, ["你好", "世界"]);
  assert.deepEqual(reasons, ["先想想"]);

  // Env bot provider discovery
  const models = listBotModels({
    getProviders: () => [openaiProvider],
    env: { BOT_API_BASE_URL: "https://bot.example.com/v1", BOT_MODEL: "fast-bot" },
  });
  assert.equal(models.length, 2);
  assert.equal(models[0]?.modelId, "fast-bot");
});

test("registerBotRoutes serves decoupled HTTP + SSE single-stream bot API", async (t) => {
  const dir = makeTempDir("cca-bot-routes-");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const store = new BotStore(path.join(dir, "bot-conversations.json"));
  await store.init();

  const provider: ModelProviderConfig = {
    id: "deepseek",
    name: "DeepSeek",
    type: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-secret",
    models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }],
  };

  const app = Fastify({ logger: false });
  registerBotRoutes(
    app,
    (header) => (header === "Bearer tok-alice" ? { username: "alice", role: "user" } : null),
    {
      store,
      llmDeps: {
        getProviders: () => [provider],
        getDefaultModel: () => undefined,
        fetchImpl: async () =>
          sseResponse([
            'data: {"choices":[{"delta":{"content":"快速"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"回复"}}]}\n\n',
            "data: [DONE]\n\n",
          ]),
      },
    },
  );
  t.after(() => app.close());

  // Unauthenticated rejected
  const unauth = await app.inject({ method: "GET", url: "/api/bot/stream" });
  assert.equal(unauth.statusCode, 401);

  // Initial GET stream
  const initial = await app.inject({
    method: "GET",
    url: "/api/bot/stream",
    headers: { authorization: "Bearer tok-alice" },
  });
  assert.equal(initial.statusCode, 200);
  const snapshot = initial.json() as {
    retentionHours: number;
    messages: unknown[];
    models: Array<{ modelId: string }>;
  };
  assert.equal(snapshot.retentionHours, 48);
  assert.equal(snapshot.messages.length, 0);
  assert.equal(snapshot.models[0]?.modelId, "deepseek-chat");

  // POST message via SSE
  const postRes = await app.inject({
    method: "POST",
    url: "/api/bot/messages",
    headers: { authorization: "Bearer tok-alice" },
    payload: { content: "给我一句问候" },
  });
  assert.equal(postRes.statusCode, 200);
  assert.ok(postRes.headers["content-type"]?.includes("text/event-stream"));
  assert.ok(postRes.body.includes("event: init"));
  assert.ok(postRes.body.includes("event: delta"));
  assert.ok(postRes.body.includes("event: done"));

  // Reloading stream returns both persisted messages in the user's single stream
  const after = await app.inject({
    method: "GET",
    url: "/api/bot/stream",
    headers: { authorization: "Bearer tok-alice" },
  });
  const afterSnapshot = after.json() as {
    messages: Array<{ role: string; content: string }>;
  };
  assert.equal(afterSnapshot.messages.length, 2);
  assert.equal(afterSnapshot.messages[0]?.role, "user");
  assert.equal(afterSnapshot.messages[0]?.content, "给我一句问候");
  assert.equal(afterSnapshot.messages[1]?.role, "assistant");
  assert.equal(afterSnapshot.messages[1]?.content, "快速回复");

  // Fallback summary helper sanity check
  const fallback = buildFallbackSummary("已有记忆", [
    { id: "x", userId: "alice", role: "user", content: "测试内容", createdAt: Date.now() },
  ]);
  assert.ok(fallback.includes("已有记忆"));
  assert.ok(fallback.includes("测试内容"));
});

test("botWebTools parses Bing RSS and DuckDuckGo HTML and blocks private IPs", async () => {
  const bing = parseBingRssXml(
    `<rss><channel><item><title>DeepSeek Harness</title><link>https://example.com/dsh</link><description>Plugin &amp; agent harness</description></item></channel></rss>`,
    5,
  );
  assert.equal(bing.length, 1);
  assert.equal(bing[0]?.title, "DeepSeek Harness");
  assert.equal(bing[0]?.snippet, "Plugin & agent harness");

  const ddg = parseDuckDuckGoHtml(
    `<a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fdoc">Docs</a><a class="result__snippet">Fast guide</a>`,
    5,
  );
  assert.equal(ddg[0]?.url, "https://example.org/doc");
  assert.equal(ddg[0]?.snippet, "Fast guide");

  const searchRes = await runBotWebSearch("test", {
    env: {},
    fetchImpl: async () =>
      new Response(
        `<rss><channel><item><title>Hit 1</title><link>https://example.com/1</link><description>Snippet 1</description></item></channel></rss>`,
        { status: 200 },
      ),
  });
  assert.equal(searchRes.provider, "bing");
  assert.equal(searchRes.results.length, 1);

  await assert.rejects(() => runBotWebFetch("http://127.0.0.1:8787/secret"), /非公网|本地/);

  const fetched = await runBotWebFetch("https://example.com/page", {
    skipDnsCheck: true,
    fetchImpl: async () =>
      new Response("<html><head><title>Hello</title><style>body{}</style></head><body><p>Body text</p></body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
  });
  assert.equal(fetched.title, "Hello");
  assert.equal(fetched.content, "Body text");
});

test("BotCronStore & BotCronScheduler parse cron, persist jobs, and push messages into bot stream", async (t) => {
  const dir = makeTempDir("cca-bot-cron-");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const parsed = parseCronExpression("*/15 9-18 * * 1-5");
  assert.ok(parsed.minutes.has(0) && parsed.minutes.has(45));
  assert.ok(parsed.daysOfWeek.has(1) && !parsed.daysOfWeek.has(0));
  assert.throws(() => parseCronExpression("0 9 * *"), /5 段/);

  const base = new Date(2026, 11, 7, 8, 50, 0, 0).getTime();
  const next = computeNextCronRun("0 9 * * *", base);
  assert.equal(new Date(next).getHours(), 9);
  assert.equal(new Date(next).getMinutes(), 0);

  const bStore = new BotStore(path.join(dir, "bot.json"));
  const cStore = new BotCronStore(path.join(dir, "crons.json"), bStore);
  await bStore.init();
  await cStore.init();

  const liveReceived: string[] = [];
  const unsub = bStore.subscribeLive("alice", (ev) => {
    if (ev.type === "message_appended") liveReceived.push(ev.message.content);
  });
  t.after(unsub);

  const job = await cStore.createJob(
    "alice",
    { name: "每日早报", cronExpr: "0 9 * * *", prompt: "总结今日重点" },
    base,
  );
  assert.equal(job.enabled, true);
  assert.equal(job.nextRunAt, next);

  const provider: ModelProviderConfig = {
    id: "deepseek",
    name: "DeepSeek",
    type: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-secret",
    models: [{ id: "deepseek-chat" }],
  };

  const scheduler = new BotCronScheduler(cStore, async (dueJob) => {
    await executeBotCronJob(dueJob, {
      store: bStore,
      cronStore: cStore,
      llmDeps: {
        getProviders: () => [provider],
        getDefaultModel: () => undefined,
        fetchImpl: async () =>
          sseResponse([
            'data: {"choices":[{"delta":{"content":"今日重点：一切顺利"}}]}\n\n',
            "data: [DONE]\n\n",
          ]),
      },
    });
  });

  const finished = await scheduler.runJob(job, next);
  assert.equal(finished.lastStatus, "ok");

  const msgs = await bStore.listMessages("alice");
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]?.meta?.kind, "cron");
  assert.equal(msgs[0]?.meta?.cron?.jobName, "每日早报");
  assert.equal(msgs[0]?.content, "今日重点：一切顺利");
  assert.deepEqual(liveReceived, ["今日重点：一切顺利"]);
});

test("registerBotRoutes executes multi-round tool calls (list_workspaces / dispatch_coding_task) and cron endpoints", async (t) => {
  const dir = makeTempDir("cca-bot-tools-");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const bStore = new BotStore(path.join(dir, "bot.json"));
  const cStore = new BotCronStore(path.join(dir, "crons.json"), bStore);
  await bStore.init();
  await cStore.init();

  const provider: ModelProviderConfig = {
    id: "deepseek",
    name: "DeepSeek",
    type: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-secret",
    models: [{ id: "deepseek-chat" }],
  };

  let llmCallCount = 0;
  let dispatchedProjectId = "";

  const app = Fastify({ logger: false });
  registerBotRoutes(
    app,
    (header) => (header === "Bearer tok-alice" ? { username: "alice", role: "user" } : null),
    {
      store: bStore,
      cronStore: cStore,
      codingBridge: {
        listWorkspaces: () => [
          { id: "ws-1", name: "cloud-coding-agent", path: "/ws/cca" },
          { id: "ws-2", name: "billing-service", path: "/ws/billing" },
        ],
        dispatchTask: async (input) => {
          dispatchedProjectId = input.projectId;
          return {
            threadId: "thread-999",
            projectId: input.projectId,
            projectName: "cloud-coding-agent",
            title: "修复测试",
            link: "/thread/thread-999",
            runtime: "codex",
            status: "running",
          };
        },
        shutdown: () => {},
      },
      llmDeps: {
        getProviders: () => [provider],
        getDefaultModel: () => undefined,
        fetchImpl: async () => {
          llmCallCount += 1;
          if (llmCallCount === 1) {
            return sseResponse([
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"dispatch_coding_task","arguments":"{\\"projectId\\":\\"ws-1\\",\\"prompt\\":\\"修复测试\\"}"}}]}}]}\n\n',
              "data: [DONE]\n\n",
            ]);
          }
          return sseResponse([
            'data: {"choices":[{"delta":{"content":"已指派给 Coding Agent，完成后会通知你。"}}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        },
      },
    },
  );
  t.after(() => app.close());

  const res = await app.inject({
    method: "POST",
    url: "/api/bot/messages",
    headers: { authorization: "Bearer tok-alice" },
    payload: { content: "帮我在 cloud-coding-agent 工作区修复测试" },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(dispatchedProjectId, "ws-1");
  assert.ok(res.body.includes("event: tool_start"));
  assert.ok(res.body.includes("event: tool_end"));
  assert.ok(res.body.includes("thread-999"));

  const msgs = await bStore.listMessages("alice");
  const assistant = msgs.find((m) => m.role === "assistant");
  assert.equal(assistant?.meta?.tasks?.[0]?.threadId, "thread-999");

  // Cron REST API check
  const createCronRes = await app.inject({
    method: "POST",
    url: "/api/bot/crons",
    headers: { authorization: "Bearer tok-alice" },
    payload: { name: "晨间简报", cronExpr: "0 9 * * *", prompt: "查新闻" },
  });
  assert.equal(createCronRes.statusCode, 200);
  const createdCron = (createCronRes.json() as { job: { id: string } }).job;

  const listCronRes = await app.inject({
    method: "GET",
    url: "/api/bot/crons",
    headers: { authorization: "Bearer tok-alice" },
  });
  assert.equal((listCronRes.json() as { crons: unknown[] }).crons.length, 1);

  const delRes = await app.inject({
    method: "DELETE",
    url: `/api/bot/crons/${createdCron.id}`,
    headers: { authorization: "Bearer tok-alice" },
  });
  assert.equal(delRes.statusCode, 204);
});

test("BubbleStreamSplitter splits chunked delimiters, respects code fences, and enforces max bubbles", () => {
  const deltas: string[] = [];
  const committed: Array<{ text: string; index: number }> = [];
  const splitter = new BubbleStreamSplitter(
    { multiBubble: true, maxBubbles: 3 },
    {
      onDelta: (d) => deltas.push(d),
      onBubbleComplete: (text, index) => committed.push({ text, index }),
    },
  );

  // Split delimiter across chunks
  splitter.push("先说结论。<");
  splitter.push("<<");
  splitter.push("MSG>>>\n第二条气泡");
  splitter.push(`<<<MSG>>>第三条气泡${BOT_BUBBLE_DELIMITER}第四条合并进第三条`);
  const bubbles = splitter.finish({ emitCallback: false });

  assert.equal(committed.length, 2);
  assert.equal(committed[0]?.text, "先说结论。");
  assert.equal(committed[1]?.text, "第二条气泡");
  assert.equal(bubbles.length, 3);
  assert.equal(bubbles[2], "第三条气泡\n\n第四条合并进第三条");
  assert.ok(!deltas.join("").includes(BOT_BUBBLE_DELIMITER));

  // Ignore delimiter inside fenced code blocks
  const codeSplitter = new BubbleStreamSplitter({ multiBubble: true, maxBubbles: 3 });
  codeSplitter.push("```txt\nfoo\n<<<MSG>>>\nbar\n```\n<<<MSG>>>后面这句才拆");
  const codeBubbles = codeSplitter.finish({ emitCallback: false });
  assert.equal(codeBubbles.length, 2);
  assert.ok(codeBubbles[0]?.includes(BOT_BUBBLE_DELIMITER));
  assert.equal(codeBubbles[1], "后面这句才拆");

  // Single-bubble mode strips delimiter without splitting
  const singleSplitter = new BubbleStreamSplitter({ multiBubble: false });
  singleSplitter.push(`第一段${BOT_BUBBLE_DELIMITER}第二段`);
  const singleBubbles = singleSplitter.finish({ emitCallback: false });
  assert.deepEqual(singleBubbles, ["第一段\n\n第二段"]);
});

test("buildBotSystemPrompt applies Grok persona presets, custom rules, and anti-drift anchor", () => {
  const sharpPrompt = buildBotSystemPrompt("", {
    persona: {
      preset: "sharp",
      customPrompt: "别说废话，错了直接指出。",
      multiBubble: true,
    },
    activeMessageCount: 6,
  });
  assert.ok(sharpPrompt.includes("极客搭档"));
  assert.ok(sharpPrompt.includes("别说废话，错了直接指出。"));
  assert.ok(sharpPrompt.includes(BOT_BUBBLE_DELIMITER));
  assert.ok(sharpPrompt.includes("【风格提醒】"));

  const cronPrompt = buildBotSystemPrompt("", {
    isCronRun: true,
    cronName: "早报",
    persona: { preset: "grok", customPrompt: "", multiBubble: true },
    activeMessageCount: 10,
  });
  assert.ok(!cronPrompt.includes(BOT_BUBBLE_DELIMITER));
  assert.ok(!cronPrompt.includes("【风格提醒】"));
});

test("persona API, multi-bubble SSE commits, and list_workspaces quick choices work end-to-end", async (t) => {
  const dir = makeTempDir("cca-bot-persona-");
  const dbPath = path.join(dir, "bot.db").replaceAll(path.sep, "/");
  t.after(async () => {
    if (usingDatabase()) await closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await initDb(`sqlite:${dbPath}`);
  const bStore = new BotStore(path.join(dir, "bot.json"));
  await bStore.init();

  const provider: ModelProviderConfig = {
    id: "deepseek",
    name: "DeepSeek",
    type: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-secret",
    models: [{ id: "deepseek-chat" }],
  };

  let callNo = 0;
  const app = Fastify({ logger: false });
  registerBotRoutes(
    app,
    (header) => (header === "Bearer tok-alice" ? { username: "alice", role: "user" } : null),
    {
      store: bStore,
      codingBridge: {
        listWorkspaces: () => [
          { id: "ws-1", name: "cloud-coding-agent", path: "/ws/cca" },
          { id: "ws-2", name: "billing-service", path: "/ws/billing" },
        ],
        dispatchTask: async () => {
          throw new Error("should not dispatch before user picks workspace");
        },
        shutdown: () => {},
      },
      llmDeps: {
        getProviders: () => [provider],
        getDefaultModel: () => undefined,
        fetchImpl: async () => {
          callNo += 1;
          if (callNo === 1) {
            return sseResponse([
              'data: {"choices":[{"delta":{"content":"我先看下你的工作区。"},"finish_reason":null}]}\n\n',
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_ws","type":"function","function":{"name":"list_workspaces","arguments":"{}"}}]}}]}\n\n',
              "data: [DONE]\n\n",
            ]);
          }
          return sseResponse([
            'data: {"choices":[{"delta":{"content":"你要在哪个工作区改？<<<"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"MSG>>>下面直接点一个就行。"}}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        },
      },
    },
  );
  t.after(() => app.close());

  // Update persona and verify SQLite persistence via GET /api/bot/stream
  const putPersona = await app.inject({
    method: "PUT",
    url: "/api/bot/persona",
    headers: { authorization: "Bearer tok-alice" },
    payload: {
      preset: "sharp",
      customPrompt: "先给结论，少客套。",
      multiBubble: true,
    },
  });
  assert.equal(putPersona.statusCode, 200);
  const putBody = putPersona.json() as {
    persona: { preset: string; customPrompt: string; multiBubble: boolean };
  };
  assert.equal(putBody.persona.preset, "sharp");
  assert.equal(putBody.persona.customPrompt, "先给结论，少客套。");
  assert.equal(putBody.persona.multiBubble, true);

  const streamSnap = await app.inject({
    method: "GET",
    url: "/api/bot/stream",
    headers: { authorization: "Bearer tok-alice" },
  });
  const snapJson = streamSnap.json() as {
    persona: { preset: string; customPrompt: string; multiBubble: boolean };
  };
  assert.equal(snapJson.persona.preset, "sharp");

  // Multi-bubble + pre-tool ack + list_workspaces quick choices
  const msgRes = await app.inject({
    method: "POST",
    url: "/api/bot/messages",
    headers: { authorization: "Bearer tok-alice" },
    payload: { content: "帮我修个 bug" },
  });
  assert.equal(msgRes.statusCode, 200);
  assert.ok(msgRes.body.includes("event: message_commit"));
  assert.ok(msgRes.body.includes("event: done"));

  const msgs = await bStore.listMessages("alice");
  const assistantMsgs = msgs.filter((m) => m.role === "assistant");
  assert.equal(assistantMsgs.length, 3);
  assert.equal(assistantMsgs[0]?.content, "我先看下你的工作区。");
  assert.equal(assistantMsgs[1]?.content, "你要在哪个工作区改？");
  assert.equal(assistantMsgs[2]?.content, "下面直接点一个就行。");
  assert.equal(assistantMsgs[0]?.meta?.turnId, assistantMsgs[2]?.meta?.turnId);
  assert.deepEqual(
    assistantMsgs[2]?.meta?.choices?.map((c) => c.label),
    ["cloud-coding-agent", "billing-service"],
  );
});

test("buildLlmMessages isolates task_dispatched and task_result Markdown tables from assistant turns", () => {
  const now = Date.now();
  const llmMsgs = buildLlmMessages("", [
    {
      id: "m1",
      userId: "alice",
      role: "user",
      content: "帮我查一下仓库状态",
      createdAt: now - 4000,
    },
    {
      id: "m2",
      userId: "alice",
      role: "assistant",
      content: "已向工作区「demo」提交新任务：**查状态**",
      createdAt: now - 3000,
      meta: { kind: "task_dispatched" },
    },
    {
      id: "m3",
      userId: "alice",
      role: "assistant",
      content: "### 状态报告\n| 分支 | 状态 |\n| --- | --- |\n| main | **已同步** |",
      createdAt: now - 2000,
      meta: { kind: "task_result" },
    },
    {
      id: "m4",
      userId: "alice",
      role: "user",
      content: "杭州未来七天天气怎么样",
      createdAt: now - 1000,
    },
  ]);

  assert.equal(llmMsgs.length, 3); // system + m1 + m4
  assert.equal(llmMsgs[1]?.content, "帮我查一下仓库状态");
  assert.ok(llmMsgs[2]?.content.startsWith("杭州未来七天天气怎么样"));
  assert.ok(llmMsgs[2]?.content.includes("[当前时间："));
  assert.ok(!llmMsgs[0]?.content.includes("当前时间："));
  assert.ok(llmMsgs[0]?.content.includes("【后台 Coding Agent 近期动态"));
  assert.ok(llmMsgs[0]?.content.includes("已同步"));
  assert.ok(!llmMsgs[0]?.content.includes("| 分支 |"));
  assert.ok(llmMsgs[0]?.content.includes("严禁画 Markdown 表格"));
  assert.ok(llmMsgs[0]?.content.includes("【风格提醒】"));
});

test("search_chat_history and ask_user tools work with compacted chat history and quick choices", async (t) => {
  const { executeBotTool } = await import("./botTools.js");
  const dir = makeTempDir("cca-bot-tools-extra-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bStore = new BotStore(path.join(dir, "bot.json"));
  await bStore.init();

  const oldTs = Date.now() - 72 * 3600 * 1000;
  await bStore.appendMessage({
    id: "old-u1",
    userId: "alice",
    role: "user",
    content: "上次说的网关端口是 9443",
    createdAt: oldTs,
  });
  await bStore.appendMessage({
    id: "old-a1",
    userId: "alice",
    role: "assistant",
    content: "好的，9443 记下了。",
    createdAt: oldTs + 1000,
  });

  const searchRes = await executeBotTool("search_chat_history", JSON.stringify({ query: "9443" }), {
    userId: "alice",
    botStore: bStore,
  });
  assert.equal(searchRes.trace.ok, true);
  assert.ok(searchRes.output.includes("old-u1"));

  const aroundRes = await executeBotTool(
    "search_chat_history",
    JSON.stringify({ aroundMessageId: "old-u1" }),
    { userId: "alice", botStore: bStore },
  );
  assert.equal(aroundRes.trace.ok, true);
  assert.ok(aroundRes.output.includes("9443 记下了"));

  const askRes = await executeBotTool(
    "ask_user",
    JSON.stringify({
      question: "想几点推送？",
      options: [{ label: "早上 9 点" }, { label: "晚上 8 点", value: "晚上 8 点推" }],
    }),
    { userId: "alice", botStore: bStore },
  );
  assert.equal(askRes.trace.ok, true);
  assert.deepEqual(
    askRes.quickReplies?.map((q) => q.label),
    ["早上 9 点", "晚上 8 点"],
  );
});

test("QqBotService can list owner workspaces, dispatch Coding Agent tasks, and push task results back to QQ", async (t) => {
  const { createBotCodingBridge } = await import("./botCodingBridge.js");
  const { QqBotService } = await import("./qqBot.js");
  const { store } = await import("../store.js");

  const dir = makeTempDir("cca-qq-dispatch-");
  const previousProjects = store.projects;
  const previousThreads = store.threads;
  const previousUpsertThread = store.upsertThread;
  const previousDeleteThread = store.deleteThread;

  store.projects = [
    { id: "ws-qq-1", name: "CloudAgent", path: dir, ownerId: "admin" },
    { id: "ws-other", name: "OtherRepo", path: dir, ownerId: "someone-else" },
  ];
  store.threads = [];
  store.upsertThread = (thread) => {
    const idx = store.threads.findIndex((item) => item.id === thread.id);
    if (idx >= 0) store.threads[idx] = thread;
    else store.threads.push(thread);
  };
  store.deleteThread = (threadId) => {
    store.threads = store.threads.filter((item) => item.id !== threadId);
  };

  let threadEventSink: ((threadId: string, event: any) => void) | undefined;
  let dispatchedThreadId = "";
  let dispatchedActor = "";
  let dispatchedPrompt = "";
  const fakeCopilotManager = {
    onThreadEvent(sink: typeof threadEventSink) {
      threadEventSink = sink;
      return () => {
        threadEventSink = undefined;
      };
    },
    async subscribe() {
      return { kind: "snapshot", messages: [], activities: [], running: false };
    },
    unsubscribe() {},
    async sendMessage(threadId: string, prompt: string, _attachments: unknown, actor: string) {
      dispatchedThreadId = threadId;
      dispatchedPrompt = prompt;
      dispatchedActor = actor;
    },
  };

  const bStore = new BotStore(path.join(dir, "bot.json"));
  await bStore.init();
  const codingBridge = createBotCodingBridge({
    manager: fakeCopilotManager as any,
    onThreadsChanged: () => {},
    botStoreInstance: bStore,
  });

  t.after(() => {
    codingBridge.shutdown();
    store.projects = previousProjects;
    store.threads = previousThreads;
    store.upsertThread = previousUpsertThread;
    store.deleteThread = previousDeleteThread;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const provider: ModelProviderConfig = {
    id: "mock-qq-provider",
    name: "Mock QQ Provider",
    type: "openai",
    baseUrl: "https://mock.local/v1",
    apiKey: "sk-test",
    wireApi: "completions",
    models: [{ id: "mock-chat" }],
  };

  const llmRequests: Array<{ tools?: Array<{ function?: { name?: string } }>; messages?: Array<{ role?: string; content?: string }> }> = [];
  let llmRound = 0;
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      tools?: Array<{ function?: { name?: string } }>;
      messages?: Array<{ role?: string; content?: string }>;
    };
    llmRequests.push(body);
    llmRound += 1;
    if (llmRound === 1) {
      return sseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_ws","type":"function","function":{"name":"list_workspaces","arguments":"{}"}}]}}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    }
    if (llmRound === 2) {
      return sseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_dispatch","type":"function","function":{"name":"dispatch_coding_task","arguments":"{\\"projectId\\":\\"CloudAgent\\",\\"prompt\\":\\"修一下 QQ 派发任务的 bug\\",\\"title\\":\\"修复 QQ 派发\\"}"}}]}}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    }
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"好嘞，已经在 CloudAgent 派给后台去修了，搞定我把结果发回来。"}}]}\n\n',
      "data: [DONE]\n\n",
    ]);
  };

  const qqService = new QqBotService(
    bStore,
    undefined,
    codingBridge,
    {
      getProviders: () => [provider],
      getDefaultModel: () => ({ providerId: provider.id, modelId: "mock-chat" }),
      fetchImpl,
    },
  );

  const liveEvents: Array<{ type: string; threadId?: string; message?: any }> = [];
  const unsubscribe = qqService.subscribeLive((ev) => {
    liveEvents.push({ type: ev.type, threadId: ev.threadId, message: ev.message });
  });
  t.after(() => unsubscribe());

  const sentToQq: Array<{ text: string; replyTo?: string }> = [];
  let failNextPassiveReply = false;
  const fakeReplyClient = {
    async start() {},
    async stop() {},
    async send(_target: any, text: string, replyToMessageId?: string) {
      if (failNextPassiveReply && replyToMessageId) {
        failNextPassiveReply = false;
        throw new Error("QQ API 请求失败 (HTTP 400): msg_id expired");
      }
      sentToQq.push({ text, replyTo: replyToMessageId });
    },
  };

  await qqService.handleInboundMessage(
    {
      id: "qq-main",
      name: "QQ 助手",
      platform: "qq",
      enabled: true,
      appId: "app-1",
      appSecret: "sec-1",
      model: { providerId: provider.id, modelId: "mock-chat" },
      ownerId: "admin",
    },
    {
      eventId: "ev-qq-dispatch-1",
      messageId: "msg-qq-1",
      conversationId: "group:grp-1",
      conversationLabel: "研发测试群",
      senderId: "member-1",
      text: "帮我在 CloudAgent 工作区修一下 QQ 派发任务的 bug",
      target: { platform: "qq", kind: "group", id: "grp-1" },
    },
    fakeReplyClient,
  );

  // 1. Tool list exposed to LLM includes list_workspaces & dispatch_coding_task, and prompt allows dispatch
  const offeredTools = (llmRequests[0]?.tools ?? []).map((item) => item.function?.name);
  assert.ok(offeredTools.includes("list_workspaces"));
  assert.ok(offeredTools.includes("dispatch_coding_task"));
  assert.ok(llmRequests[0]?.messages?.[0]?.content?.includes("dispatch_coding_task"));

  // 2. list_workspaces resolved admin's workspace (NOT empty from qq_t_... userId)
  const listWsToolResult = llmRequests[1]?.messages?.find((m) => m.role === "tool")?.content ?? "";
  assert.ok(listWsToolResult.includes("ws-qq-1"));
  assert.ok(listWsToolResult.includes("CloudAgent"));
  assert.ok(!listWsToolResult.includes("ws-other"));

  // 3. Coding Agent thread was created & started under connector ownerId ("admin")
  assert.ok(dispatchedThreadId);
  assert.equal(dispatchedActor, "admin");
  assert.equal(dispatchedPrompt, "修一下 QQ 派发任务的 bug");
  assert.equal(store.threads.length, 1);
  assert.equal(store.threads[0]?.userId, "admin");
  assert.equal(store.threads[0]?.projectId, "ws-qq-1");

  // 4. First QQ reply was sent with passive replyToMessageId
  assert.equal(sentToQq.length, 1);
  assert.ok(sentToQq[0]?.text.includes("CloudAgent"));
  assert.equal(sentToQq[0]?.replyTo, "msg-qq-1");

  // 5. Simulate Coding Agent finishing later after msg_id expired -> falls back to proactive send
  failNextPassiveReply = true;
  threadEventSink?.(dispatchedThreadId, {
    kind: "assistant.message",
    message: {
      id: "agent-m1",
      role: "assistant",
      text: "已修复 QQ 通道的 Coding Agent 任务派发问题并通过全部测试。",
      turnId: "turn-1",
      createdAt: Date.now(),
    },
  });
  threadEventSink?.(dispatchedThreadId, { kind: "turn.end", turnId: "turn-1" });

  // Wait briefly for async finishWatch promise chain
  for (let i = 0; i < 30 && sentToQq.length < 2; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.equal(sentToQq.length, 2);
  assert.ok(sentToQq[1]?.text.includes("CloudAgent"));
  assert.ok(sentToQq[1]?.text.includes("已修复 QQ 通道的 Coding Agent 任务派发问题"));
  assert.equal(sentToQq[1]?.replyTo, undefined);

  // 6. Both task_dispatched and task_result were stored in the QQ thread (NOT admin's personal stream)
  const qqThreads = await qqService.listThreads();
  assert.equal(qqThreads.length, 1);
  const qqThreadId = qqThreads[0]!.id;
  const qqMessages = await bStore.listMessages(qqThreadId);
  assert.equal(qqMessages.some((m) => m.meta?.kind === "task_dispatched"), true);
  assert.equal(qqMessages.some((m) => m.meta?.kind === "task_result"), true);
  assert.equal((await bStore.listMessages("admin")).length, 0);
  assert.equal(
    liveEvents.some((ev) => ev.type === "message_appended" && ev.message?.meta?.kind === "task_result"),
    true,
  );
});

test("Responses API thinking mode passes reasoning_text item back across tool rounds", async () => {
  const provider: ModelProviderConfig = {
    id: "mock-ds-responses",
    name: "deepseek",
    type: "openai",
    baseUrl: "https://mock.local/v1",
    apiKey: "sk-test",
    wireApi: "responses",
    models: [{ id: "DeepSeek-V4.1-Flash" }],
  };
  let round = 0;
  const capturedInputs: unknown[][] = [];

  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { input?: unknown[] };
    capturedInputs.push(body.input ?? []);
    round += 1;
    if (round === 1) {
      return sseResponse([
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"rs_1","type":"reasoning","summary":[],"content":[]}}\n\n',
        'event: response.reasoning_text.delta\ndata: {"type":"response.reasoning_text.delta","item_id":"rs_1","delta":"先查下资料"}\n\n',
        'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"rs_1","type":"reasoning","summary":[],"content":[{"type":"reasoning_text","text":"先查下资料"}]}}\n\n',
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_1","name":"web_search","arguments":""}}\n\n',
        'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"query\\":\\"腾讯龙虾\\"}"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed"}\n\n',
      ]);
    }
    const inputItems = (body.input ?? []) as Array<Record<string, unknown>>;
    const reasoningIdx = inputItems.findIndex(
      (item) =>
        item.type === "reasoning" &&
        Array.isArray(item.content) &&
        (item.content as Array<Record<string, unknown>>).some(
          (part) => part.type === "reasoning_text" && part.text === "先查下资料",
        ),
    );
    const fnIdx = inputItems.findIndex((item) => item.type === "function_call");
    if (reasoningIdx < 0 || reasoningIdx >= fnIdx) {
      return new Response(
        JSON.stringify({
          error: { message: "The `reasoning_text` in the thinking mode must be passed back to the API." },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    return sseResponse([
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"查到了，已经停服了。"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed"}\n\n',
    ]);
  };

  const result = await runBotToolLoop(
    { provider, modelId: "DeepSeek-V4.1-Flash", label: "deepseek / DeepSeek-V4.1-Flash" },
    [
      { role: "system", content: "你是个人助手" },
      { role: "user", content: "腾讯龙虾只活了9个月" },
    ],
    {
      userId: "alice",
      botStore: new BotStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cca-bot-resp-")), "bot.json")),
      webFetchImpl: async () => new Response("<html><title>ok</title><body>腾讯龙虾停服</body></html>"),
    },
    {},
    { fetchImpl },
  );

  assert.equal(round, 2);
  assert.equal(capturedInputs.length, 2);
  assert.equal(result.content, "查到了，已经停服了。");
  assert.equal(result.reasoning, "先查下资料");
});

test("Anthropic tool loop preserves thinking + signature blocks across rounds", async () => {
  const capturedBodies: Array<Record<string, unknown>> = [];
  let round = 0;
  const provider: ModelProviderConfig = {
    id: "claude-provider",
    name: "Anthropic",
    type: "anthropic",
    baseUrl: "https://api.anthropic.test",
    apiKey: "ant-test",
    models: [{ id: "claude-sonnet-4" }],
  };

  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    capturedBodies.push(body);
    round += 1;
    if (round === 1) {
      return sseResponse([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先读取网页内容"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_abc_123"}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"web_fetch","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"url\\":\\"https://example.com\\"}"}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]);
    }
    return sseResponse([
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"已经读完啦。"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]);
  };

  const result = await runBotToolLoop(
    { provider, modelId: "claude-sonnet-4", label: "Anthropic / claude-sonnet-4" },
    [
      { role: "system", content: "你是个人助手" },
      { role: "user", content: "帮我看下 example.com" },
    ],
    {
      userId: "alice",
      botStore: new BotStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cca-bot-ant-")), "bot.json")),
      webFetchImpl: async () => new Response("<html><title>Example</title><body>Hello</body></html>"),
    },
    {},
    { fetchImpl },
  );

  assert.equal(round, 2);
  assert.equal(result.content, "已经读完啦。");
  const secondMessages = capturedBodies[1]?.messages as Array<{ role: string; content: unknown }>;
  const assistantTurn = secondMessages.find((m) => m.role === "assistant");
  assert.ok(Array.isArray(assistantTurn?.content));
  const blocks = assistantTurn!.content as Array<Record<string, unknown>>;
  assert.equal(blocks[0]?.type, "thinking");
  assert.equal(blocks[0]?.thinking, "先读取网页内容");
  assert.equal(blocks[0]?.signature, "sig_abc_123");
  assert.equal(blocks[1]?.type, "tool_use");
});

test("QQ bot marks error replies with meta.error=true and skips them on subsequent turns", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cca-qq-err-"));
  const testStore = new BotStore(path.join(tmpDir, "bot.json"));
  let callCount = 0;
  let secondRequestBody = "";
  const provider: ModelProviderConfig = {
    id: "qq-mock",
    name: "Mock",
    type: "openai",
    baseUrl: "https://mock.test/v1",
    wireApi: "completions",
    models: [{ id: "m1" }],
  };
  const qqSvc = new QqBotService(testStore, undefined, undefined, {
    getProviders: () => [provider],
    getDefaultModel: () => ({ providerId: "qq-mock", modelId: "m1" }),
    fetchImpl: async (_url, init) => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(JSON.stringify({ error: { message: "upstream 503 boom" } }), { status: 503 });
      }
      secondRequestBody = String(init?.body ?? "");
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"恢复正常啦"}}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    },
  });

  const conn = {
    id: "qq-err-test",
    name: "QQ Test",
    platform: "qq" as const,
    enabled: true,
    appId: "1",
    appSecret: "2",
    ownerId: "admin",
    model: { providerId: "qq-mock", modelId: "m1" },
  };
  const target = { platform: "qq" as const, kind: "private" as const, id: "u-err" };

  await qqSvc.handleInboundMessage(
    conn,
    {
      eventId: "e1",
      messageId: "m1",
      conversationId: "private:u-err",
      conversationLabel: "QQ 私聊 u-err",
      senderId: "u-err",
      text: "第一句",
      target,
    },
    undefined,
  );
  await qqSvc.handleInboundMessage(
    conn,
    {
      eventId: "e2",
      messageId: "m2",
      conversationId: "private:u-err",
      conversationLabel: "QQ 私聊 u-err",
      senderId: "u-err",
      text: "第二句",
      target,
    },
    undefined,
  );

  const threadId = computeQqThreadId(conn.id, "private", "u-err");
  const msgs = await testStore.listMessages(threadId);
  const errMsg = msgs.find((m) => m.content.includes("upstream 503 boom"));
  assert.equal(errMsg?.meta?.error, true);
  assert.equal(secondRequestBody.includes("upstream 503 boom"), false);
  assert.equal(secondRequestBody.includes("第二句"), true);
});

test("BotStore JSON file mode upserts by message id without duplicating bubbles and compaction skips error messages", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cca-bot-upsert-"));
  const testStore = new BotStore(path.join(tmpDir, "bot.json"));
  const oldTs = Date.now() - 50 * 60 * 60 * 1000;

  await testStore.appendMessage({
    id: "dup_id_1",
    userId: "alice",
    role: "assistant",
    content: "第一版气泡",
    createdAt: oldTs,
  });
  await testStore.appendMessage({
    id: "dup_id_1",
    userId: "alice",
    role: "assistant",
    content: "第一版气泡",
    reasoning: "附带思考链",
    meta: { kind: "chat", tools: [{ name: "web_search", label: "联网搜索", summary: "ok", ok: true }] },
    createdAt: oldTs,
  });
  await testStore.appendMessage({
    id: "err_msg_old",
    userId: "alice",
    role: "assistant",
    content: "处理消息失败：ERROR_SHOULD_NOT_ENTER_SUMMARY",
    meta: { kind: "chat", error: true },
    createdAt: oldTs + 1000,
  });

  const stored = await testStore.listMessages("alice");
  assert.equal(stored.filter((m) => m.id === "dup_id_1").length, 1);
  assert.equal(stored.find((m) => m.id === "dup_id_1")?.reasoning, "附带思考链");

  const compaction = await compactExpiredBotMessages("alice", {
    store: testStore,
    summarizer: async ({ expiredMessages }) =>
      expiredMessages.map((m) => m.content).join(" | "),
  });
  assert.equal(compaction.compactedCount, 2);
  assert.equal(compaction.summary.includes("ERROR_SHOULD_NOT_ENTER_SUMMARY"), false);
  assert.equal(compaction.summary.includes("第一版气泡"), true);
});

test("botCodingBridge does not write phantom task_result when dispatch fails after emitting error event", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cca-bridge-fail-"));
  const testStore = new BotStore(path.join(tmpDir, "bot.json"));
  const savedProjects = [...store.projects];
  const savedThreads = [...store.threads];
  const proj = { id: "p-bridge-fail", name: "BridgeFailProj", path: tmpDir, ownerId: "admin" };
  store.projects.push(proj);

  const listeners = new Set<(tid: string, ev: import("@cca/protocol").ThreadEvent) => void>();
  let deletedThreadId = "";
  const fakeManager = {
    onThreadEvent(cb: (tid: string, ev: import("@cca/protocol").ThreadEvent) => void) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async subscribe() {
      return { kind: "snapshot", messages: [], activities: [], running: false };
    },
    unsubscribe() {},
    async sendMessage(threadId: string) {
      for (const cb of listeners) {
        cb(threadId, { kind: "error", message: "engine crashed on startup" });
        cb(threadId, { kind: "turn.end", turnId: "t1" });
      }
      throw new Error("engine crashed on startup");
    },
    async deleteThread(threadId: string) {
      deletedThreadId = threadId;
    },
  } as unknown as import("../copilot.js").CopilotManager;

  const bridge = createBotCodingBridge({
    manager: fakeManager,
    onThreadsChanged: () => {},
    botStoreInstance: testStore,
  });
  const receivedTaskEvents: string[] = [];

  try {
    await assert.rejects(
      bridge.dispatchTask({
        userId: "admin",
        conversationUserId: "qq_t_fail",
        projectId: proj.id,
        prompt: "修个 bug",
        onTaskEvent: (ev) => {
          receivedTaskEvents.push(ev.kind);
        },
      }),
      /engine crashed on startup/,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(deletedThreadId.length > 0);
    assert.deepEqual(receivedTaskEvents, []);
    const msgs = await testStore.listMessages("qq_t_fail");
    assert.equal(msgs.length, 0);
  } finally {
    bridge.shutdown();
    store.projects.splice(0, store.projects.length, ...savedProjects);
    store.threads.splice(0, store.threads.length, ...savedThreads);
  }
});

test("botMem0 forwards rerank/keyword_search/threshold and filters low-score & expired memories", async () => {
  const { searchMem0Memories } = await import("./botMem0.js");
  let capturedBody: Record<string, unknown> = {};
  const now = Date.now();
  const hits = await searchMem0Memories("alice", "主题", {
    deps: {
      getConfig: () => ({
        enabled: true,
        mode: "cloud",
        baseUrl: "https://api.mem0.ai",
        apiKey: "m0-key",
        rerank: true,
        keywordSearch: true,
        scoreThreshold: 0.7,
      }),
      env: {},
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return Response.json({
          results: [
            { id: "keep", memory: "保留的高分记忆", score: 0.9, metadata: { expires_at: now + 60_000 } },
            { id: "low", memory: "低分记忆应被过滤", score: 0.4 },
            { id: "exp", memory: "已过期记忆应被过滤", score: 0.95, metadata: { expires_at: now - 1000 } },
          ],
        });
      },
    },
  });
  assert.equal(capturedBody.rerank, true);
  assert.equal(capturedBody.keyword_search, true);
  assert.equal(capturedBody.threshold, 0.7);
  assert.deepEqual(
    hits.map((h) => h.id),
    ["keep"],
  );
});




