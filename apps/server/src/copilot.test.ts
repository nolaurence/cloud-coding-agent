import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { CopilotClient, CopilotSession, SessionEvent } from "@github/copilot-sdk";
import type {
  AppSettings,
  PermissionDecision,
  PermissionRequest,
  Project,
  ThreadEvent,
  ThreadMeta,
} from "@cca/protocol";
import { CopilotManager, normalizeGeneratedCommitMessage } from "./copilot.js";
import { store } from "./store.js";

function sessionEvent(
  type: SessionEvent["type"],
  data: unknown,
  agentId?: string,
): SessionEvent {
  return {
    id: randomUUID(),
    parentId: null,
    timestamp: new Date().toISOString(),
    type,
    data,
    ...(agentId ? { agentId } : {}),
  } as SessionEvent;
}

class FakeSession {
  readonly listeners = new Set<(event: SessionEvent) => void>();
  readonly sent: unknown[] = [];
  readonly history: SessionEvent[];
  abortCalls = 0;
  compactCalls = 0;
  disconnectCalls = 0;
  readonly setModelCalls: unknown[][] = [];
  compactResult = {
    success: true,
    tokensRemoved: 18_000,
    messagesRemoved: 8,
    summaryContent: "summary",
    contextWindow: {
      tokenLimit: 128_000,
      currentTokens: 12_000,
      messagesLength: 5,
    },
  };
  readonly rpc = {
    history: {
      compact: async () => {
        this.compactCalls += 1;
        return this.compactResult;
      },
    },
  };

  constructor(history: SessionEvent[] = []) {
    this.history = history;
  }

  on(handler: (event: SessionEvent) => void) {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  emit(event: SessionEvent) {
    for (const listener of this.listeners) listener(event);
  }

  async getEvents() {
    return this.history;
  }

  async send(options: unknown) {
    this.sent.push(options);
    return `message-${this.sent.length}`;
  }

  async sendAndWait(options: unknown) {
    this.sent.push(options);
    return sessionEvent("assistant.message", {
      messageId: `message-${this.sent.length}`,
      content: "```text\nfeat(git): generate commit messages\n```",
    }) as Extract<SessionEvent, { type: "assistant.message" }>;
  }

  async abort() {
    this.abortCalls += 1;
  }

  async disconnect() {
    this.disconnectCalls += 1;
  }

  async setModel(...args: unknown[]) {
    this.setModelCalls.push(args);
  }
}

class FakeClient {
  startCalls = 0;
  failFirstStart = false;
  readonly session: FakeSession;
  readonly createdConfigs: unknown[] = [];
  readonly resumedConfigs: unknown[] = [];
  readonly deletedSessionIds: string[] = [];
  readonly forkedSessions: Array<{ sourceId: string; destId: string }> = [];
  forkError: Error | undefined;
  readonly rpcRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly connection = {
    sendRequest: async (method: string, params?: unknown) => {
      this.rpcRequests.push({ method, params: (params ?? {}) as Record<string, unknown> });
      return {};
    },
  };
  models: Array<{
    id: string;
    name?: string;
    capabilities: { supports: { reasoningEffort: boolean } };
    supportedReasoningEfforts?: string[];
    defaultReasoningEffort?: string;
  }> = [];

  constructor(session = new FakeSession()) {
    this.session = session;
  }

  async start() {
    this.startCalls += 1;
    if (this.failFirstStart && this.startCalls === 1) throw new Error("runtime unavailable");
  }

  async createSession(config?: unknown) {
    this.createdConfigs.push(config);
    await this.connection.sendRequest("session.create", config as Record<string, unknown>);
    return this.session as unknown as CopilotSession;
  }

  async resumeSession(sessionId: string, config?: unknown) {
    this.resumedConfigs.push(config);
    await this.connection.sendRequest("session.resume", {
      ...(config as Record<string, unknown>),
      sessionId,
    });
    return this.session as unknown as CopilotSession;
  }

  async deleteSession(sessionId: string) {
    this.deletedSessionIds.push(sessionId);
  }

  async forkSession(sourceId: string, destId: string) {
    if (this.forkError) throw this.forkError;
    this.forkedSessions.push({ sourceId, destId });
  }

  async listModels() {
    return this.models;
  }

  async stop() {
    return [];
  }
}

function setupStore(
  t: TestContext,
  threadId: string,
  createdAt = Date.now(),
  projectPath = process.cwd(),
) {
  const previous = {
    projects: store.projects,
    threads: store.threads,
    settings: store.settings,
    upsertThread: store.upsertThread,
  };
  const project: Project = { id: "project-1", name: "Project", path: projectPath, ownerId: "admin" };
  const thread: ThreadMeta = {
    runtime: "codex",
    id: threadId,
    projectId: project.id,
    title: "会话",
    createdAt,
    updatedAt: createdAt,
    archived: false,
    userId: project.ownerId,
  };
  store.projects = [project];
  store.threads = [thread];
  store.settings = {
    providers: [],
    connectors: [],
    mcpServers: [],
    skillDirectories: [],
    disabledSkills: [],
  } satisfies AppSettings;
  store.upsertThread = (next) => {
    const index = store.threads.findIndex((candidate) => candidate.id === next.id);
    if (index >= 0) store.threads[index] = next;
    else store.threads.push(next);
  };
  t.after(() => {
    store.projects = previous.projects;
    store.threads = previous.threads;
    store.settings = previous.settings;
    store.upsertThread = previous.upsertThread;
  });
}

test("forwards an 8700-character prompt to the SDK without truncation", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const manager = new CopilotManager(
    () => new FakeClient(session) as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());
  const prompt = "测".repeat(8_700);

  await manager.sendMessage(threadId, prompt);

  assert.equal((session.sent[0] as { prompt?: string }).prompt, prompt);
  assert.equal((session.sent[0] as { prompt?: string }).prompt?.length, 8_700);
  await manager.interrupt(threadId);
});

test("does not expose skill injections as live user messages", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const manager = new CopilotManager(
    () => new FakeClient(session) as unknown as CopilotClient,
  );
  const emitted: ThreadEvent[] = [];
  manager.onThreadEvent((_id, event) => emitted.push(event));
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "用户消息");
  session.emit(sessionEvent("user.message", {
    content: "<skill-context name=customize-cloud-agent>内部技能内容</skill-context>",
    source: "skill-customize-cloud-agent",
  }));
  session.emit(sessionEvent("user.message", { content: "用户消息" }));
  session.emit(sessionEvent("session.idle", {}));

  const snapshot = manager.snapshot(threadId);
  assert.deepEqual(snapshot.messages.map((message) => message.text), ["用户消息"]);
  assert.equal(
    emitted.some((event) => event.kind === "user.message" && event.message.text.includes("skill-context")),
    false,
  );
});

test("does not restore skill injections from session history", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId, Date.now() - 10_000);
  const session = new FakeSession([
    sessionEvent("user.message", {
      content: "<skill-context name=customize-cloud-agent>内部技能内容</skill-context>",
      source: "skill-customize-cloud-agent",
    }),
    sessionEvent("user.message", { content: "历史用户消息" }),
  ]);
  const manager = new CopilotManager(
    () => new FakeClient(session) as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  const snapshot = await manager.subscribe(threadId);
  assert.equal(snapshot.kind, "snapshot");
  if (snapshot.kind !== "snapshot") return;
  assert.deepEqual(snapshot.messages.map((message) => message.text), ["历史用户消息"]);
  manager.unsubscribe(threadId);
});

test("keeps provider errors in thread snapshots", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const manager = new CopilotManager(
    () => new FakeClient(session) as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "触发模型错误");
  session.emit(sessionEvent("session.error", { message: "模型上下文长度不足" }));
  const snapshot = await manager.subscribe(threadId);

  assert.equal(snapshot.kind, "snapshot");
  assert.equal(snapshot.kind === "snapshot" ? snapshot.error : undefined, "模型上下文长度不足");
  manager.unsubscribe(threadId);
});

test("restores the latest provider error from session history", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId, Date.now() - 10_000);
  const session = new FakeSession([
    sessionEvent("user.message", { content: "触发错误" }),
    sessionEvent("session.error", { message: "历史中的模型错误" }),
  ]);
  const manager = new CopilotManager(
    () => new FakeClient(session) as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  const snapshot = await manager.subscribe(threadId);

  assert.equal(snapshot.kind === "snapshot" ? snapshot.error : undefined, "历史中的模型错误");
  manager.unsubscribe(threadId);
});

test("clears an earlier provider error when history contains a later user turn", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId, Date.now() - 10_000);
  const session = new FakeSession([
    sessionEvent("user.message", { content: "触发错误" }),
    sessionEvent("session.error", { message: "已被后续消息取代" }),
    sessionEvent("user.message", { content: "重试" }),
  ]);
  const manager = new CopilotManager(
    () => new FakeClient(session) as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  const snapshot = await manager.subscribe(threadId);

  assert.equal(snapshot.kind === "snapshot" ? snapshot.error : undefined, undefined);
  manager.unsubscribe(threadId);
});

test("runs the synchronous send guard after attach and before SDK send", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const manager = new CopilotManager(
    () => new FakeClient(session) as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  await assert.rejects(
    manager.sendMessage(threadId, "不要发送", undefined, "admin", () => {
      throw new Error("ownership lost");
    }),
    /ownership lost/,
  );

  assert.equal(session.sent.length, 0);
  assert.equal(manager.isRunning(threadId), false);
});

test("calls the SDK send immediately after the synchronous guard", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  let resolveSend!: () => void;
  const order: string[] = [];
  const session = new FakeSession();
  session.send = (options: unknown) => {
    order.push("send");
    session.sent.push(options);
    return new Promise<string>((resolve) => {
      resolveSend = () => resolve("message-1");
    });
  };
  const manager = new CopilotManager(
    () => new FakeClient(session) as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  const sending = manager.sendMessage(threadId, "发送", undefined, "admin", () => {
    order.push("guard");
    queueMicrotask(() => order.push("microtask"));
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(order, ["guard", "send", "microtask"]);
  resolveSend();
  await sending;
  await manager.interrupt(threadId);
});

test("reports SDK acceptance before a post-send metadata update fails", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const manager = new CopilotManager(
    () => new FakeClient(session) as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());
  const previousUpsertThread = store.upsertThread;
  let accepted = false;
  store.upsertThread = () => {
    throw new Error("metadata persistence failed");
  };

  try {
    await manager.sendMessage(
      threadId,
      "发送后更新元数据",
      undefined,
      "admin",
      undefined,
      () => {
        accepted = true;
      },
    );
  } finally {
    store.upsertThread = previousUpsertThread;
  }

  assert.equal(session.sent.length, 1);
  assert.equal(accepted, true);
  assert.equal(manager.isRunning(threadId), true);
  await manager.interrupt(threadId);
  assert.equal(manager.isRunning(threadId), false);
});

test("keeps accumulated reasoning when the final message omits reasoning text", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "检查代码");
  session.emit(
    sessionEvent("assistant.reasoning_delta", {
      reasoningId: "reasoning-1",
      deltaContent: "先检查相关实现。",
    }),
  );
  session.emit(
    sessionEvent("assistant.message", {
      messageId: "message-1",
      content: "检查完成。",
    }),
  );
  session.emit(sessionEvent("session.idle", {}));

  const snapshot = await manager.subscribe(threadId);
  assert.equal(snapshot.kind, "snapshot");
  if (snapshot.kind !== "snapshot") return;
  const message = snapshot.messages.find((candidate) => candidate.id === "message-1");
  assert.equal(message?.text, "检查完成。");
  assert.equal(message?.reasoning, "先检查相关实现。");
});

test("keeps a request running across assistant tool turns until session.idle", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  const emitted: ThreadEvent[] = [];
  manager.onThreadEvent((_id, event) => emitted.push(event));
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "修改文件");
  assert.equal(manager.isRunning(threadId), true);
  await manager.sendMessage(threadId, "补充测试");
  assert.equal(session.sent.length, 1);

  session.emit(sessionEvent("assistant.turn_start", { turnId: "0" }));
  session.emit(
    sessionEvent("tool.execution_start", {
      toolCallId: "tool-1",
      toolName: "apply_patch",
      arguments: { path: "src/index.ts" },
      turnId: "0",
    }),
  );
  session.emit(sessionEvent("assistant.turn_end", { turnId: "0" }));

  assert.equal(manager.isRunning(threadId), true);
  assert.equal(emitted.filter((event) => event.kind === "turn.end").length, 0);

  session.emit(
    sessionEvent("tool.execution_complete", {
      toolCallId: "tool-1",
      success: true,
      result: { content: "ok", detailedContent: "updated src/index.ts" },
      turnId: "0",
    }),
  );
  session.emit(sessionEvent("session.idle", {}));

  assert.equal(emitted.filter((event) => event.kind === "turn.end").length, 1);
  const toolComplete = emitted.find((event) => event.kind === "tool.complete");
  assert.equal(toolComplete?.kind === "tool.complete" ? toolComplete.activity.result : undefined, "updated src/index.ts");

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(session.sent.length, 2);
  assert.equal((session.sent[1] as { prompt?: string })?.prompt, "补充测试");
  assert.equal(manager.isRunning(threadId), true);

  session.emit(sessionEvent("session.idle", {}));
  assert.equal(manager.isRunning(threadId), false);
});

test("streams SDK subagent work without flattening child tools into the parent", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  const emitted: ThreadEvent[] = [];
  manager.onThreadEvent((_id, event) => emitted.push(event));
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "并行探索代码库");
  session.emit(
    sessionEvent("tool.execution_start", {
      toolCallId: "task-call",
      toolName: "task",
      arguments: {
        description: "查找会话恢复逻辑",
        prompt: "定位并解释会话恢复相关代码",
        agent_type: "explore",
      },
    }),
  );
  session.emit(
    sessionEvent(
      "subagent.started",
      {
        toolCallId: "task-call",
        agentName: "explore",
        agentDisplayName: "Explore",
        agentDescription: "代码库探索代理",
        model: "gpt-5-mini",
      },
      "agent-1",
    ),
  );
  session.emit(
    sessionEvent(
      "tool.execution_start",
      {
        toolCallId: "child-read",
        toolName: "read_file",
        arguments: { path: "src/session.ts" },
      },
      "agent-1",
    ),
  );
  session.emit(
    sessionEvent(
      "assistant.message_delta",
      { messageId: "child-message", deltaContent: "正在检查" },
      "agent-1",
    ),
  );
  session.emit(
    sessionEvent(
      "tool.execution_complete",
      {
        toolCallId: "child-read",
        success: true,
        result: { content: "session source" },
      },
      "agent-1",
    ),
  );
  session.emit(
    sessionEvent(
      "assistant.message",
      {
        messageId: "child-message",
        content: "恢复逻辑位于 src/session.ts",
      },
      "agent-1",
    ),
  );
  session.emit(
    sessionEvent(
      "subagent.completed",
      {
        toolCallId: "task-call",
        agentName: "explore",
        agentDisplayName: "Explore",
        model: "gpt-5-mini",
        durationMs: 1_250,
        totalTokens: 420,
        totalToolCalls: 1,
      },
      "agent-1",
    ),
  );
  session.emit(
    sessionEvent("tool.execution_complete", {
      toolCallId: "task-call",
      success: true,
      result: { content: "恢复逻辑位于 src/session.ts" },
    }),
  );
  session.emit(sessionEvent("session.idle", {}));

  const snapshot = await manager.subscribe(threadId);
  assert.equal(snapshot.kind, "snapshot");
  if (snapshot.kind !== "snapshot") return;
  assert.deepEqual(snapshot.activities.map((activity) => activity.id), ["task-call"]);
  assert.equal(snapshot.subagents?.length, 1);
  const subagent = snapshot.subagents?.[0];
  assert.equal(subagent?.id, "agent-1");
  assert.equal(subagent?.agentDescription, "代码库探索代理");
  assert.equal(subagent?.taskDescription, "查找会话恢复逻辑");
  assert.equal(subagent?.prompt, "定位并解释会话恢复相关代码");
  assert.equal(subagent?.status, "complete");
  assert.equal(subagent?.messages[0]?.role, "assistant");
  assert.equal(subagent?.messages[0]?.text, "恢复逻辑位于 src/session.ts");
  assert.deepEqual(subagent?.activities.map((activity) => activity.id), ["child-read"]);
  assert.ok(emitted.some((event) => event.kind === "subagent.message_delta"));
});

test("keeps background multi-turn agents idle and preserves every follow-up prompt", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const manager = new CopilotManager(
    () => new FakeClient(session) as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "后台检查代码");
  session.emit(sessionEvent("tool.execution_start", {
    toolCallId: "background-task",
    toolName: "task",
    arguments: {
      description: "持续检查代码",
      prompt: "先检查服务端",
      agent_type: "explore",
      mode: "background",
    },
  }));
  session.emit(sessionEvent("subagent.started", {
    toolCallId: "background-task",
    agentName: "explore",
    agentDisplayName: "Explore",
    agentDescription: "代码库探索代理",
  }, "background-agent"));
  session.emit(sessionEvent("tool.execution_complete", {
    toolCallId: "background-task",
    success: true,
    result: { content: "后台代理已启动，agent_id=background-agent" },
  }));
  session.emit(sessionEvent("user.message", { content: "先检查服务端" }, "background-agent"));
  session.emit(sessionEvent("assistant.message", {
    messageId: "background-answer-1",
    content: "服务端检查完成",
  }, "background-agent"));
  session.emit(sessionEvent("system.notification", {
    content: "后台代理正在等待后续任务",
    kind: {
      type: "agent_idle",
      agentId: "background-agent",
      agentType: "explore",
      description: "持续检查代码",
    },
  }));
  session.emit(sessionEvent("session.idle", {}));

  let snapshot = await manager.subscribe(threadId);
  assert.equal(snapshot.kind, "snapshot");
  if (snapshot.kind !== "snapshot") return;
  let subagent = snapshot.subagents?.[0];
  assert.equal(subagent?.status, "idle");
  assert.deepEqual(
    subagent?.messages.map((message) => [message.role, message.text]),
    [
      ["user", "先检查服务端"],
      ["assistant", "服务端检查完成"],
    ],
  );
  assert.ok(!subagent?.messages.some((message) => message.text.includes("agent_id")));

  await manager.sendMessage(threadId, "让后台代理继续检查");
  session.emit(sessionEvent("user.message", { content: "继续检查 Web 状态" }, "background-agent"));
  session.emit(sessionEvent("assistant.message", {
    messageId: "background-answer-2",
    content: "Web 状态检查完成",
  }, "background-agent"));
  session.emit(sessionEvent("system.notification", {
    content: "后台代理再次等待",
    kind: {
      type: "agent_idle",
      agentId: "background-agent",
      agentType: "explore",
      description: "持续检查代码",
    },
  }));
  session.emit(sessionEvent("session.idle", {}));

  snapshot = await manager.subscribe(threadId);
  assert.equal(snapshot.kind, "snapshot");
  if (snapshot.kind !== "snapshot") return;
  subagent = snapshot.subagents?.[0];
  assert.equal(subagent?.status, "idle");
  assert.deepEqual(
    subagent?.messages.map((message) => [message.role, message.text]),
    [
      ["user", "先检查服务端"],
      ["assistant", "服务端检查完成"],
      ["user", "继续检查 Web 状态"],
      ["assistant", "Web 状态检查完成"],
    ],
  );
});

test("tracks context usage in events, snapshots, and thread metadata", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  const emitted: ThreadEvent[] = [];
  manager.onThreadEvent((_id, event) => emitted.push(event));
  t.after(() => manager.shutdown());

  await manager.subscribe(threadId);
  session.emit(
    sessionEvent("session.usage_info", {
      currentTokens: 24_576,
      tokenLimit: 128_000,
      messagesLength: 12,
    }),
  );

  const usage = { usedTokens: 24_576, maxTokens: 128_000 };
  assert.deepEqual(
    emitted.find((event) => event.kind === "context.usage"),
    { kind: "context.usage", usage },
  );
  assert.deepEqual(store.getThread(threadId)?.contextUsage, usage);
  const snapshot = await manager.subscribe(threadId);
  assert.equal(snapshot.kind, "snapshot");
  if (snapshot.kind !== "snapshot") return;
  assert.deepEqual(snapshot.contextUsage, usage);
});

test("uses configured context limits for the session and usage display", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.model = { providerId: "provider-1", modelId: "gpt-5.6-sol" };
  store.settings.providers = [
    {
      id: "provider-1",
      name: "OpenAI compatible",
      type: "openai",
      baseUrl: "https://example.com/v1",
      models: [{ id: "gpt-5.6-sol", contextWindowTokens: 300_000 }],
    },
  ];
  const session = new FakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.subscribe(threadId);
  const config = client.createdConfigs[0] as {
    modelCapabilities?: { limits?: Record<string, number> };
    provider?: { maxPromptTokens?: number };
  };
  assert.deepEqual(config.modelCapabilities, {
    limits: {
      max_context_window_tokens: 300_000,
      max_prompt_tokens: 284_000,
    },
  });
  assert.equal(config.provider?.maxPromptTokens, 284_000);

  session.emit(
    sessionEvent("session.usage_info", {
      currentTokens: 24_576,
      tokenLimit: 128_000,
      messagesLength: 12,
    }),
  );
  assert.deepEqual(store.getThread(threadId)?.contextUsage, {
    usedTokens: 24_576,
    maxTokens: 300_000,
  });
});

test("defaults gpt-5.6-sol to 258K when the runtime reports 128K", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.model = { providerId: "provider-1", modelId: "gpt-5.6-sol" };
  store.settings.providers = [
    {
      id: "provider-1",
      name: "OpenAI compatible",
      type: "openai",
      baseUrl: "https://example.com/v1",
      models: [{ id: "gpt-5.6-sol" }],
    },
  ];
  const session = new FakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.subscribe(threadId);
  const config = client.createdConfigs[0] as {
    modelCapabilities?: { limits?: Record<string, number> };
    provider?: { maxPromptTokens?: number };
  };
  assert.deepEqual(config.modelCapabilities, {
    limits: {
      max_context_window_tokens: 258_000,
      max_prompt_tokens: 242_000,
    },
  });
  assert.equal(config.provider?.maxPromptTokens, 242_000);

  session.emit(
    sessionEvent("session.usage_info", {
      currentTokens: 24_576,
      tokenLimit: 128_000,
      messagesLength: 12,
    }),
  );
  assert.deepEqual(store.getThread(threadId)?.contextUsage, {
    usedTokens: 24_576,
    maxTokens: 258_000,
  });
});

test("manually compacts context and updates usage", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.model = { providerId: "provider-1", modelId: "gpt-5.6-sol" };
  store.settings.providers = [
    {
      id: "provider-1",
      name: "OpenAI compatible",
      type: "openai",
      baseUrl: "https://example.com/v1",
      models: [{ id: "gpt-5.6-sol" }],
    },
  ];
  const session = new FakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  const emitted: ThreadEvent[] = [];
  manager.onThreadEvent((_id, event) => emitted.push(event));
  t.after(() => manager.shutdown());

  const result = await manager.compactContext(threadId, "admin");

  assert.equal(session.compactCalls, 1);
  assert.deepEqual(result, {
    tokensRemoved: 18_000,
    messagesRemoved: 8,
    contextUsage: { usedTokens: 12_000, maxTokens: 258_000 },
  });
  assert.deepEqual(store.getThread(threadId)?.contextUsage, result.contextUsage);
  assert.deepEqual(
    emitted.find((event) => event.kind === "context.usage"),
    { kind: "context.usage", usage: result.contextUsage },
  );
});

test("rejects manual compaction while a turn is running", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const manager = new CopilotManager(
    () => new FakeClient(session) as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "继续处理");
  await assert.rejects(manager.compactContext(threadId, "admin"), /仍在运行/);
  assert.equal(session.compactCalls, 0);
});

test("restores context usage from stored thread metadata", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.contextUsage = { usedTokens: 8_192, maxTokens: 64_000 };
  const manager = new CopilotManager(
    () => new FakeClient(new FakeSession()) as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  const snapshot = await manager.subscribe(threadId);
  assert.equal(snapshot.kind, "snapshot");
  if (snapshot.kind !== "snapshot") return;
  assert.deepEqual(snapshot.contextUsage, { usedTokens: 8_192, maxTokens: 64_000 });
});

test("normalizes restored 128K metadata and history for gpt-5.6-sol", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId, Date.now() - 10_000);
  store.threads[0]!.model = { providerId: "provider-1", modelId: "gpt-5.6-sol" };
  store.threads[0]!.contextUsage = { usedTokens: 8_192, maxTokens: 128_000 };
  store.settings.providers = [
    {
      id: "provider-1",
      name: "OpenAI compatible",
      type: "openai",
      baseUrl: "https://example.com/v1",
      models: [{ id: "gpt-5.6-sol" }],
    },
  ];
  const history = [
    sessionEvent("session.usage_info", {
      currentTokens: 12_345,
      tokenLimit: 128_000,
      messagesLength: 6,
    }),
  ];
  const manager = new CopilotManager(
    () => new FakeClient(new FakeSession(history)) as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  const snapshot = await manager.subscribe(threadId);
  assert.equal(snapshot.kind, "snapshot");
  if (snapshot.kind !== "snapshot") return;
  assert.deepEqual(snapshot.contextUsage, { usedTokens: 12_345, maxTokens: 258_000 });
  assert.deepEqual(store.getThread(threadId)?.contextUsage, snapshot.contextUsage);
});

test("updates open and stored usage when context settings change", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.model = { providerId: "provider-1", modelId: "custom-model" };
  store.threads[0]!.contextUsage = { usedTokens: 8_192, maxTokens: 128_000 };
  const previousSettings: AppSettings = {
    ...store.settings,
    providers: [
      {
        id: "provider-1",
        name: "OpenAI compatible",
        type: "openai",
        baseUrl: "https://example.com/v1",
        models: [{ id: "custom-model" }],
      },
    ],
  };
  store.settings = previousSettings;
  const nextSettings: AppSettings = {
    ...previousSettings,
    providers: [
      {
        ...previousSettings.providers[0]!,
        models: [{ id: "custom-model", contextWindowTokens: 300_000 }],
      },
    ],
  };
  const session = new FakeSession();
  const manager = new CopilotManager(
    () => new FakeClient(session) as unknown as CopilotClient,
  );
  const emitted: ThreadEvent[] = [];
  manager.onThreadEvent((_id, event) => emitted.push(event));
  t.after(() => manager.shutdown());

  await manager.subscribe(threadId);
  await manager.reconfigureOpenSessions(nextSettings, previousSettings);

  const usage = { usedTokens: 8_192, maxTokens: 300_000 };
  assert.deepEqual(store.getThread(threadId)?.contextUsage, usage);
  assert.deepEqual(
    emitted.find((event) => event.kind === "context.usage"),
    { kind: "context.usage", usage },
  );
  assert.equal(session.disconnectCalls, 1);
});

test("generates a commit message in an isolated tool-free session", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  const message = await manager.generateCommitMessage(threadId, "admin", "diff --git a/a b/a\n+change", false);
  assert.equal(message, "feat(git): generate commit messages");
  assert.equal(client.createdConfigs.length, 1);
  const config = client.createdConfigs[0] as { sessionId: string; tools: unknown[]; availableTools: unknown[] };
  assert.match(config.sessionId, /^commit-message-/);
  assert.deepEqual(config.tools, []);
  assert.deepEqual(config.availableTools, []);
  assert.match(JSON.stringify(session.sent[0]), /<staged_diff>/);
  assert.equal(session.disconnectCalls, 1);
  assert.deepEqual(client.deletedSessionIds, [config.sessionId]);
});

test("normalizes generated commit message wrappers and rejects empty output", () => {
  assert.equal(normalizeGeneratedCommitMessage('Commit message: "fix: handle empty input"'), "fix: handle empty input");
  assert.throws(() => normalizeGeneratedCommitMessage("  "), /未生成有效/);
});

test("attaches uploaded images to the emitted and restored user message", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  const emitted: ThreadEvent[] = [];
  manager.onThreadEvent((_id, event) => emitted.push(event));
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "看一下截图", [
    { path: "/tmp/image.png", displayName: "screenshot.png", imageId: "image.png" },
  ]);
  session.emit(sessionEvent("user.message", { content: "看一下截图" }));

  const userEvent = emitted.find((event) => event.kind === "user.message");
  assert.deepEqual(userEvent?.kind === "user.message" ? userEvent.message.attachments : undefined, [
    { id: "image.png", displayName: "screenshot.png", kind: "image", ownerId: "" },
  ]);
  assert.deepEqual(store.getThread(threadId)?.messageAttachments, {
    [userEvent?.kind === "user.message" ? userEvent.message.id : ""]: [
      { id: "image.png", displayName: "screenshot.png", kind: "image", ownerId: "" },
    ],
  });
});

test("records mixed uploaded attachments and restores files with the original author", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const manager = new CopilotManager(() => new FakeClient(session) as unknown as CopilotClient);
  t.after(() => manager.shutdown());
  const attachments = [
    { path: "/uploads/file.txt", displayName: "report.txt", fileId: "uploaded.txt" },
    { path: "/uploads/image.png", displayName: "screen.png", imageId: "uploaded.png" },
    { path: "/workspace/src/index.ts", displayName: "index.ts" },
  ];
  await manager.sendMessage(threadId, "检查附件", attachments, "collaborator");
  assert.deepEqual(session.sent[0], { prompt: "检查附件", attachments: attachments.map(({ path, displayName }) =>
    ({ type: "file", path, displayName })) });
  const event = sessionEvent("user.message", { content: "检查附件" });
  session.emit(event);
  const expected = [
    { id: "uploaded.txt", displayName: "report.txt", kind: "file", ownerId: "collaborator" },
    { id: "uploaded.png", displayName: "screen.png", kind: "image", ownerId: "collaborator" },
  ];
  assert.deepEqual(store.getThread(threadId)?.messageAttachments?.[event.id], expected);
  assert.deepEqual(manager.snapshot(threadId).messages[0]?.attachments, expected);
  const restored = new CopilotManager(() => new FakeClient(new FakeSession([event])) as unknown as CopilotClient);
  t.after(() => restored.shutdown());
  await restored.subscribe(threadId, "admin");
  assert.deepEqual(restored.snapshot(threadId).messages[0]?.attachments, expected);
  assert.equal(restored.snapshot(threadId).messages[0]?.authorId, "collaborator");
});

test("keeps attachments when the first image message updates the title", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.title = "新会话";
  const session = new FakeSession();
  const manager = new CopilotManager(() => new FakeClient(session) as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "看一下截图", [
    { path: "/tmp/image.png", displayName: "screenshot.png", imageId: "image.png" },
  ]);
  const event = sessionEvent("user.message", { content: "看一下截图" });
  session.emit(event);

  assert.equal(store.getThread(threadId)?.title, "看一下截图");
  assert.deepEqual(store.getThread(threadId)?.messageAttachments?.[event.id], [
    { id: "image.png", displayName: "screenshot.png", kind: "image", ownerId: "" },
  ]);
});

test("clears failed startup state so a message can be retried", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const client = new FakeClient(session);
  client.failFirstStart = true;
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await assert.rejects(manager.sendMessage(threadId, "first"), /runtime unavailable/);
  assert.equal(manager.isRunning(threadId), false);

  await manager.sendMessage(threadId, "second");
  assert.equal(client.startCalls, 2);
  assert.equal(session.sent.length, 1);
  assert.equal(manager.isRunning(threadId), true);
  await manager.interrupt(threadId);
  assert.equal(session.abortCalls, 1);
  assert.equal(manager.isRunning(threadId), false);
});

test("keeps request timing across Codex messages, tool gaps, and reconnect snapshots", async (context) => {
  const threadId = randomUUID();
  setupStore(context, threadId);
  const session = new FakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  const emitted: ThreadEvent[] = [];
  manager.onThreadEvent((_threadId, event) => emitted.push(event));
  context.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "检查并修改代码");
  const start = emitted.find((event) => event.kind === "turn.start");
  assert.equal(start?.kind, "turn.start");
  if (start?.kind !== "turn.start") return;
  assert.equal(typeof start.startedAt, "number");
  const activeTurn = { turnId: start.turnId, startedAt: start.startedAt };
  assert.deepEqual(manager.snapshot(threadId).activeTurn, activeTurn);

  const delta = sessionEvent("assistant.message_delta", {
    messageId: "assistant-first",
    deltaContent: "先检查代码。",
  });
  delta.timestamp = new Date(start.startedAt! + 5_000).toISOString();
  session.emit(delta);
  assert.deepEqual(manager.snapshot(threadId).activeTurn, activeTurn);
  assert.equal(manager.snapshot(threadId).live?.startedAt, start.startedAt! + 5_000);

  session.emit(sessionEvent("assistant.message", {
    messageId: "assistant-first",
    content: "先检查代码。",
  }));
  assert.equal(manager.snapshot(threadId).live, undefined);
  assert.deepEqual(manager.snapshot(threadId).activeTurn, activeTurn);

  session.emit(sessionEvent("assistant.turn_start", { turnId: "native-next-step" }));
  session.emit(sessionEvent("assistant.message_delta", {
    messageId: "assistant-second",
    deltaContent: "继续修改。",
  }));
  assert.deepEqual(manager.snapshot(threadId).activeTurn, activeTurn);

  session.emit(sessionEvent("session.idle", {}));
  assert.equal(manager.snapshot(threadId).activeTurn, undefined);

  await manager.sendMessage(threadId, "下一轮任务");
  assert.notEqual(manager.snapshot(threadId).activeTurn?.turnId, start.turnId);
  await manager.interrupt(threadId);
  assert.equal(manager.snapshot(threadId).activeTurn, undefined);
});

test("preserves active request metadata while rebuilding Codex history on first attach", async (context) => {
  const threadId = randomUUID();
  setupStore(context, threadId);
  const session = new FakeSession([
    sessionEvent("user.message", { content: "历史问题" }),
    sessionEvent("assistant.message", { messageId: "historical-answer", content: "历史回答" }),
    sessionEvent("session.idle", {}),
  ]);
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  const emitted: ThreadEvent[] = [];
  manager.onThreadEvent((_threadId, event) => emitted.push(event));
  context.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "新的问题");
  const start = emitted.find((event) => event.kind === "turn.start");
  assert.equal(start?.kind, "turn.start");
  if (start?.kind !== "turn.start") return;
  assert.deepEqual(manager.snapshot(threadId).activeTurn, {
    turnId: start.turnId,
    startedAt: start.startedAt,
  });

  session.emit(sessionEvent("user.message", { content: "新的问题" }));
  assert.equal(manager.snapshot(threadId).messages.at(-1)?.turnId, start.turnId);
});

test("keeps streamed assistant text in snapshots and after an interrupt", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "解释当前实现");
  session.emit(
    sessionEvent("assistant.message_delta", {
      messageId: "assistant-partial",
      deltaContent: "这是尚未完成的回答",
    }),
  );

  const runningSnapshot = await manager.subscribe(threadId);
  assert.equal(runningSnapshot.kind, "snapshot");
  if (runningSnapshot.kind !== "snapshot") return;
  assert.equal(runningSnapshot.live?.text, "这是尚未完成的回答");

  await manager.interrupt(threadId);
  const interruptedSnapshot = await manager.subscribe(threadId);
  assert.equal(interruptedSnapshot.kind, "snapshot");
  if (interruptedSnapshot.kind !== "snapshot") return;
  assert.equal(interruptedSnapshot.live, undefined);
  assert.equal(
    interruptedSnapshot.messages.find((message) => message.id === "assistant-partial")?.text,
    "这是尚未完成的回答",
  );
});

test("passes the permission mode to Codex and bridges approval requests", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.runtime = "codex";
  store.threads[0]!.permissionMode = "request";
  const session = new FakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  const emitted: ThreadEvent[] = [];
  manager.onThreadEvent((_id, event) => emitted.push(event));
  t.after(() => manager.shutdown());

  await manager.subscribe(threadId);
  const config = client.createdConfigs[0] as {
    permissionMode?: string;
    onCodexPermissionRequest?: (request: PermissionRequest) => Promise<PermissionDecision>;
  };
  assert.equal(config.permissionMode, "request");
  assert.equal(typeof config.onCodexPermissionRequest, "function");

  const pending = config.onCodexPermissionRequest!({
    requestId: "permission-1",
    kind: "command",
    command: "git push",
  });
  const request = emitted.find((event) => event.kind === "permission.request");
  assert.equal(request?.kind === "permission.request" ? request.request.command : undefined, "git push");

  manager.respondPermission(threadId, "permission-1", "accept");
  assert.equal(await pending, "accept");
  assert.ok(emitted.some((event) =>
    event.kind === "permission.resolve" &&
    event.requestId === "permission-1" &&
    event.decision === "accept"
  ));
  manager.unsubscribe(threadId);
});

test("configures Ultra mode with highest supported reasoning and subagent orchestration", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.agentMode = "ultra";
  store.threads[0]!.model = {
    providerId: "provider-1",
    modelId: "reasoning-model",
    reasoningEffort: "low",
  };
  store.settings.providers = [
    {
      id: "provider-1",
      name: "OpenAI compatible",
      type: "openai",
      baseUrl: "https://example.com/v1",
      models: [
        {
          id: "reasoning-model",
          supportedReasoningEfforts: ["low", "high", "xhigh"],
        },
      ],
    },
  ];
  const client = new FakeClient();
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "深度检查实现");
  const config = client.createdConfigs[0] as {
    reasoningEffort?: string;
    customAgents?: unknown[];
    systemMessage?: { content?: string };
  };
  assert.equal(config.reasoningEffort, "xhigh");
  assert.deepEqual(config.customAgents, []);
  assert.doesNotMatch(config.systemMessage?.content ?? "", /Ultra mode is enabled/);
  assert.doesNotMatch(config.systemMessage?.content ?? "", /spawn_agent tool/);
  await manager.interrupt(threadId);
});

test("resolves Ultra reasoning from the Copilot model catalog", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.agentMode = "ultra";
  store.threads[0]!.model = { providerId: "codex", modelId: "catalog-model" };
  const client = new FakeClient();
  client.models = [
    {
      id: "catalog-model",
      name: "Catalog model",
      capabilities: { supports: { reasoningEffort: true } },
      supportedReasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "low",
    },
  ];
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "深度检查实现");
  const config = client.createdConfigs[0] as { reasoningEffort?: string };
  assert.equal(config.reasoningEffort, "high");
  await manager.interrupt(threadId);
});

test("replaces retained Ultra instructions after switching back to standard reasoning", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.model = { providerId: "provider-1", modelId: "gpt-5.6-sol" };
  store.settings.providers = [
    {
      id: "provider-1",
      name: "OpenAI compatible",
      type: "openai",
      baseUrl: "https://example.com/v1",
      models: [{ id: "gpt-5.6-sol" }],
    },
  ];
  const session = new FakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.subscribe(threadId, "admin");
  assert.equal(client.createdConfigs.length, 1);
  await manager.setThreadAgentMode(threadId, "ultra");
  assert.equal(store.getThread(threadId)?.agentMode, "ultra");
  assert.equal(session.disconnectCalls, 1);

  await manager.subscribe(threadId, "admin");
  assert.equal(client.resumedConfigs.length, 1);
  const config = client.resumedConfigs[0] as {
    reasoningEffort?: string;
    systemMessage?: { content?: string };
  };
  assert.equal(config.reasoningEffort, "max");
  assert.doesNotMatch(config.systemMessage?.content ?? "", /Ultra mode is enabled/);

  await manager.setThreadAgentMode(threadId, "standard");
  const standardModel = {
    providerId: "provider-1",
    modelId: "gpt-5.6-sol",
    reasoningEffort: "low" as const,
  };
  await manager.setThreadModel(threadId, store.threads[0]!.model, standardModel);
  store.upsertThread({ ...store.threads[0]!, model: standardModel });
  await manager.subscribe(threadId, "admin");

  assert.equal(client.resumedConfigs.length, 2);
  const standardConfig = client.resumedConfigs[1] as {
    reasoningEffort?: string;
    systemMessage?: { content?: string };
  };
  assert.equal(standardConfig.reasoningEffort, "low");
  assert.match(standardConfig.systemMessage?.content ?? "", /Standard mode is enabled/);
  assert.match(standardConfig.systemMessage?.content ?? "", /Do not proactively invoke the spawn_agent tool/);
  assert.doesNotMatch(standardConfig.systemMessage?.content ?? "", /Ultra mode is enabled/);
});

test("keeps highest Ultra reasoning when hot-switching Copilot models", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.agentMode = "ultra";
  store.threads[0]!.model = { providerId: "codex", modelId: "first-model" };
  const session = new FakeSession();
  const client = new FakeClient(session);
  client.models = [
    {
      id: "first-model",
      capabilities: { supports: { reasoningEffort: true } },
      supportedReasoningEfforts: ["low", "high"],
    },
    {
      id: "second-model",
      capabilities: { supports: { reasoningEffort: true } },
      supportedReasoningEfforts: ["low", "xhigh", "max"],
    },
  ];
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.subscribe(threadId, "admin");
  await manager.setThreadModel(
    threadId,
    store.threads[0]!.model,
    { providerId: "codex", modelId: "second-model" },
  );
  assert.deepEqual(session.setModelCalls, [["second-model", { reasoningEffort: "max" }]]);
});

test("rejects Ultra mode changes while a turn is running", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const manager = new CopilotManager(() => new FakeClient(session) as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "继续执行");
  await assert.rejects(manager.setThreadAgentMode(threadId, "ultra"), /当前任务运行中/);
  assert.equal(session.disconnectCalls, 0);
  await manager.interrupt(threadId);
});

test("does not fall back to Copilot when a locked custom provider is missing", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.model = { providerId: "missing-provider", modelId: "model" };
  store.threads[0]!.modelProviderId = "missing-provider";
  const client = new FakeClient();
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await assert.rejects(
    manager.subscribe(threadId, "admin"),
    /模型提供方已不存在/,
  );
  assert.equal(client.createdConfigs.length, 0);
});

test("keeps free-form apply_patch available for native Responses providers", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.model = { providerId: "provider-1", modelId: "gpt-5.4" };
  store.settings.providers = [
    {
      id: "provider-1",
      name: "OpenAI compatible",
      type: "openai",
      baseUrl: "https://example.com/v1",
      apiKey: " secret ",
      wireApi: "responses",
      models: [{ id: "gpt-5.4" }],
    },
  ];
  const client = new FakeClient();
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "test");
  const config = client.createdConfigs[0] as {
    provider?: { apiKey?: string; headers?: Record<string, string> };
    excludedTools?: string[];
    systemMessage?: { content?: string };
  };
  assert.equal(config.provider?.apiKey, "secret");
  assert.equal(config.provider?.headers?.["User-Agent"], "cloud-coding-agent/0.1");
  assert.equal(config.excludedTools, undefined);
  assert.doesNotMatch(config.systemMessage?.content ?? "", /apply_patch tool is unavailable/);
  await manager.interrupt(threadId);
});

test("keeps apply_patch available for Chat Completions providers", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.model = { providerId: "provider-1", modelId: "k3" };
  store.settings.providers = [
    {
      id: "provider-1",
      name: "OpenAI compatible",
      type: "openai",
      baseUrl: "https://example.com/v1",
      wireApi: "completions",
      models: [{ id: "k3" }],
    },
  ];
  const client = new FakeClient();
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "test");
  const config = client.createdConfigs[0] as {
    excludedTools?: string[];
    systemMessage?: { content?: string };
  };
  assert.equal(config.excludedTools, undefined);
  assert.doesNotMatch(config.systemMessage?.content ?? "", /apply_patch tool is unavailable/);
  await manager.interrupt(threadId);
});

test("restores tool failures and interrupted tools from session history", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId, Date.now() - 10_000);
  const history = [
    sessionEvent("user.message", { content: "修改文件" }),
    sessionEvent("assistant.turn_start", { turnId: "0" }),
    sessionEvent("tool.execution_start", {
      toolCallId: "tool-running",
      toolName: "edit",
      arguments: { path: "a.ts" },
    }),
    sessionEvent("tool.execution_complete", {
      toolCallId: "tool-failed",
      success: false,
      error: { message: "permission denied" },
      toolDescription: { name: "write" },
    }),
  ];
  const session = new FakeSession(history);
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  const snapshot = await manager.subscribe(threadId);
  assert.equal(snapshot.kind, "snapshot");
  if (snapshot.kind !== "snapshot") return;

  assert.deepEqual(
    snapshot.activities.map((activity) => ({ id: activity.id, status: activity.status, result: activity.result })),
    [
      { id: "tool-running", status: "error", result: "工具执行被中断" },
      { id: "tool-failed", status: "error", result: "permission denied" },
    ],
  );
});

test("restores subagent history and enriches child events that precede lifecycle metadata", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId, Date.now() - 10_000);
  const history = [
    sessionEvent("user.message", { content: "探索代码" }),
    sessionEvent("tool.execution_start", {
      toolCallId: "task-history",
      toolName: "task",
      arguments: {
        description: "检查存储层",
        prompt: "检查存储层恢复行为",
        agent_type: "explore",
      },
    }),
    sessionEvent(
      "user.message",
      { content: "检查存储层恢复行为" },
      "history-agent",
    ),
    sessionEvent(
      "assistant.message",
      { messageId: "child-history-message", content: "存储层使用 JSON 回退" },
      "history-agent",
    ),
    sessionEvent(
      "tool.execution_start",
      {
        toolCallId: "child-history-tool",
        toolName: "read_file",
        arguments: { path: "src/store.ts" },
      },
      "history-agent",
    ),
    sessionEvent(
      "subagent.started",
      {
        toolCallId: "task-history",
        agentName: "explore",
        agentDisplayName: "Explore",
        agentDescription: "代码库探索代理",
      },
      "history-agent",
    ),
    sessionEvent(
      "tool.execution_complete",
      {
        toolCallId: "child-history-tool",
        success: true,
        result: { content: "store source" },
      },
      "history-agent",
    ),
    sessionEvent(
      "subagent.completed",
      {
        toolCallId: "task-history",
        agentName: "explore",
        agentDisplayName: "Explore",
        totalToolCalls: 1,
      },
      "history-agent",
    ),
    sessionEvent("tool.execution_complete", {
      toolCallId: "task-history",
      success: true,
      result: { content: "done" },
    }),
  ];
  const session = new FakeSession(history);
  const manager = new CopilotManager(
    () => new FakeClient(session) as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  const snapshot = await manager.subscribe(threadId);
  assert.equal(snapshot.kind, "snapshot");
  if (snapshot.kind !== "snapshot") return;
  const subagent = snapshot.subagents?.[0];
  assert.equal(subagent?.id, "history-agent");
  assert.equal(subagent?.toolCallId, "task-history");
  assert.equal(subagent?.agentDescription, "代码库探索代理");
  assert.equal(subagent?.taskDescription, "检查存储层");
  assert.equal(subagent?.prompt, "检查存储层恢复行为");
  assert.equal(subagent?.status, "complete");
  assert.deepEqual(
    subagent?.messages.map((message) => [message.role, message.text]),
    [
      ["user", "检查存储层恢复行为"],
      ["assistant", "存储层使用 JSON 回退"],
    ],
  );
  assert.equal(subagent?.activities[0]?.status, "complete");
  assert.deepEqual(snapshot.activities.map((activity) => activity.id), ["task-history"]);
});

test("marks a previously idle background agent interrupted after session resume", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId, Date.now() - 10_000);
  const history = [
    sessionEvent("user.message", { content: "启动后台检查" }),
    sessionEvent("tool.execution_start", {
      toolCallId: "idle-task",
      toolName: "task",
      arguments: {
        description: "后台检查",
        prompt: "检查服务端",
        agent_type: "explore",
        mode: "background",
      },
    }),
    sessionEvent("subagent.started", {
      toolCallId: "idle-task",
      agentName: "explore",
      agentDisplayName: "Explore",
      agentDescription: "代码库探索代理",
    }, "idle-agent"),
    sessionEvent("user.message", { content: "检查服务端" }, "idle-agent"),
    sessionEvent("assistant.message", {
      messageId: "idle-answer",
      content: "第一轮检查完成",
    }, "idle-agent"),
    sessionEvent("system.notification", {
      content: "后台代理正在等待",
      kind: {
        type: "agent_idle",
        agentId: "idle-agent",
        agentType: "explore",
        description: "后台检查",
      },
    }),
  ];
  const manager = new CopilotManager(
    () => new FakeClient(new FakeSession(history)) as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  const snapshot = await manager.subscribe(threadId);
  assert.equal(snapshot.kind, "snapshot");
  if (snapshot.kind !== "snapshot") return;
  assert.equal(snapshot.subagents?.[0]?.status, "cancelled");
  assert.equal(snapshot.subagents?.[0]?.error, "子代理执行已中断");
  assert.deepEqual(
    snapshot.subagents?.[0]?.messages.map((message) => message.role),
    ["user", "assistant"],
  );
});

test("restores an unfinished streamed answer from session history", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId, Date.now() - 10_000);
  const history = [
    sessionEvent("user.message", { content: "解释实现" }),
    sessionEvent("assistant.message_delta", {
      messageId: "assistant-from-history",
      deltaContent: "保留下来的半截回答",
    }),
    sessionEvent("abort", {}),
  ];
  const session = new FakeSession(history);
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  const snapshot = await manager.subscribe(threadId);
  assert.equal(snapshot.kind, "snapshot");
  if (snapshot.kind !== "snapshot") return;
  assert.equal(
    snapshot.messages.find((message) => message.id === "assistant-from-history")?.text,
    "保留下来的半截回答",
  );
});

test("records the current collaborator as the message and attachment author", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.userId = "thread-owner";
  store.projects[0]!.ownerId = "thread-owner";
  const session = new FakeSession();
  const manager = new CopilotManager(() => new FakeClient(session) as unknown as CopilotClient);
  const emitted: ThreadEvent[] = [];
  manager.onThreadEvent((_id, event) => emitted.push(event));
  t.after(() => manager.shutdown());

  await manager.sendMessage(
    threadId,
    "协作者消息",
    [{ path: "/tmp/image.png", displayName: "image.png", imageId: "image.png" }],
    "collaborator",
  );
  const event = sessionEvent("user.message", { content: "协作者消息" });
  session.emit(event);

  const messageEvent = emitted.find((candidate) => candidate.kind === "user.message");
  assert.equal(
    messageEvent?.kind === "user.message" ? messageEvent.message.authorId : undefined,
    "collaborator",
  );
  assert.equal(store.getThread(threadId)?.messageAuthors?.[event.id], "collaborator");
  assert.equal(store.getThread(threadId)?.messageAttachments?.[event.id]?.[0]?.ownerId, "collaborator");
});

test("does not detach an active turn when all subscribers disconnect", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const manager = new CopilotManager(() => new FakeClient(session) as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.subscribe(threadId, "admin");
  await manager.sendMessage(threadId, "继续执行长任务", undefined, "admin");
  manager.unsubscribe(threadId);
  const runtime = (
    manager as unknown as {
      threads: Map<string, { detachTimer: NodeJS.Timeout | null }>;
      detach: (id: string) => Promise<void>;
    }
  ).threads.get(threadId);
  await (
    manager as unknown as { detach: (id: string) => Promise<void> }
  ).detach(threadId);

  assert.equal(session.disconnectCalls, 0);
  assert.equal(manager.isRunning(threadId), true);
  assert.equal(runtime?.detachTimer, null);

  const snapshot = await manager.subscribe(threadId, "admin");
  assert.equal(snapshot.kind === "snapshot" ? snapshot.running : false, true);
  manager.unsubscribe(threadId);

  session.emit(sessionEvent("session.idle", { aborted: false }));
  await (manager as unknown as { detach: (id: string) => Promise<void> }).detach(threadId);
  assert.equal(session.disconnectCalls, 1);
  assert.equal(manager.isRunning(threadId), false);
});

test("surfaces an unexpected SDK session shutdown instead of ending silently", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const manager = new CopilotManager(() => new FakeClient(session) as unknown as CopilotClient);
  const emitted: ThreadEvent[] = [];
  const previousWarn = console.warn;
  console.warn = () => {};
  manager.onThreadEvent((_id, event) => emitted.push(event));
  t.after(() => {
    console.warn = previousWarn;
    return manager.shutdown();
  });

  await manager.subscribe(threadId, "admin");
  await manager.sendMessage(threadId, "执行长任务", undefined, "admin");
  session.emit(sessionEvent("session.shutdown", {}));

  assert.equal(manager.isRunning(threadId), false);
  assert.deepEqual(
    emitted.find((event) => event.kind === "error"),
    { kind: "error", message: "模型会话意外断开，请重试" },
  );
  assert.ok(emitted.some((event) => event.kind === "turn.end"));
});

test("a new subscriber does not replace the actor session during a running turn", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.userId = "thread-owner";
  store.projects[0]!.ownerId = "thread-owner";
  const client = new FakeClient();
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "协作者正在处理", undefined, "collaborator");
  assert.equal(client.createdConfigs.length, 1);

  await manager.subscribe(threadId, "readonly-viewer");
  assert.equal(client.createdConfigs.length, 1);
  assert.equal(manager.isRunning(threadId), true);
});

test("creates an isolated session with managed resource tools", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const client = new FakeClient();
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "拉取远程更新");
  const config = client.createdConfigs[0] as {
    workingDirectory?: string;
    includeSubAgentStreamingEvents?: boolean;
    enableConfigDiscovery?: boolean;
    requestExtensions?: boolean;
    mcpServers?: Record<string, unknown>;
    customAgents?: unknown[];
    skillDirectories?: string[];
    pluginDirectories?: string[];
    enableSkills?: boolean;
    enableFileHooks?: boolean;
    memory?: { enabled?: boolean };
    enableSessionStore?: boolean;
    skipEmbeddingRetrieval?: boolean;
    embeddingCacheStorage?: string;
    tools?: Array<{ name: string; handler?: (args: unknown) => Promise<unknown> }>;
    systemMessage?: { content?: string };
  };
  assert.equal(config.workingDirectory, process.cwd());
  assert.equal(config.includeSubAgentStreamingEvents, true);
  assert.equal(config.enableConfigDiscovery, false);
  assert.equal(config.requestExtensions, false);
  assert.deepEqual(config.mcpServers, {});
  assert.deepEqual(config.customAgents, []);
  assert.deepEqual(config.skillDirectories, []);
  assert.deepEqual(config.pluginDirectories, []);
  assert.equal(config.enableSkills, false);
  assert.equal(config.enableFileHooks, false);
  assert.deepEqual(config.memory, { enabled: false });
  assert.equal(config.enableSessionStore, false);
  assert.equal(config.skipEmbeddingRetrieval, true);
  assert.equal(config.embeddingCacheStorage, "in-memory");
  const createRequest = client.rpcRequests.find((request) => request.method === "session.create");
  assert.ok(createRequest);
  assert.equal(createRequest.params.workingDirectory, process.cwd());
  assert.deepEqual(config.tools?.map((tool) => tool.name), [
    "authenticated_git",
    "browser_use",
    "manage_skills",
    "manage_mcp_servers",
  ]);
  assert.ok(config.tools?.[0]?.handler);
  assert.ok(config.tools?.[1]?.handler);
  assert.match(config.systemMessage?.content ?? "", /authenticated_git/);
  assert.match(config.systemMessage?.content ?? "", /import_bundle/);
  assert.match(config.systemMessage?.content ?? "", /不要在 run_code 里 git init/);
  assert.doesNotMatch(config.systemMessage?.content ?? "", /Ultra mode is enabled/);
  await manager.interrupt(threadId);
});


test("loads platform and workspace MCP and Skill configuration", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cca-session-resources-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  fs.mkdirSync(path.join(workspace, ".github", "skills", "workspace-skill"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, ".github", "skills", "workspace-skill", "SKILL.md"),
    "---\nname: workspace-skill\ndescription: Local\n---\n\n# Local\n",
  );
  fs.writeFileSync(path.join(workspace, ".mcp.json"), JSON.stringify({
    mcpServers: {
      workspace: {
        type: "stdio",
        command: "node",
        args: ["server.js"],
        tools: ["read"],
      },
    },
  }));

  const threadId = randomUUID();
  setupStore(t, threadId, Date.now(), workspace);
  store.settings = {
    ...store.settings,
    disabledSkills: ["disabled-platform-skill"],
    mcpServers: [{
      id: "platform",
      name: "Platform",
      enabled: true,
      type: "http",
      url: "https://example.com/mcp",
      tools: ["*"],
    }],
  };
  const client = new FakeClient();
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "use resources");
  const config = client.createdConfigs[0] as {
    mcpServers: Record<string, { type: string; workingDirectory?: string }>;
    skillDirectories: string[];
    disabledSkills: string[];
    enableSkills: boolean;
  };
  assert.equal(config.mcpServers.platform?.type, "http");
  assert.equal(config.mcpServers.workspace?.type, "stdio");
  assert.equal(config.mcpServers.workspace?.workingDirectory, workspace);
  assert.deepEqual(config.skillDirectories, [path.join(workspace, ".github", "skills")]);
  assert.deepEqual(config.disabledSkills, ["disabled-platform-skill"]);
  assert.equal(config.enableSkills, true);
  await manager.interrupt(threadId);
});

test("rejects a thread whose owner does not own its workspace", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.userId = "other-user";
  const manager = new CopilotManager(() => new FakeClient() as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await assert.rejects(manager.sendMessage(threadId, "test"), /会话与工作区所有者不匹配/);
  assert.equal(manager.isRunning(threadId), false);
});


test("native Codex sessions store generated images without a GPT Image provider", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const client = new FakeClient();
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());
  await manager.subscribe(threadId, "admin");
  const config = client.createdConfigs[0] as { imageGenerationOwnerId?: string; imageGenerationModel?: string; imageGenerationProvider?: unknown };
  assert.equal(config.imageGenerationOwnerId, "admin");
  assert.equal(config.imageGenerationModel, undefined);
  assert.equal(config.imageGenerationProvider, undefined);
});

test("configured GPT Image 2.6 is preferred over an earlier 1.5 listing", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.model = { providerId: "chat", modelId: "chat" };
  store.settings.providers = [
    { id: "chat", name: "Chat", type: "openai", baseUrl: "https://chat.example.com/v1", models: [{ id: "chat" }, { id: "gpt-image-1.5" }] },
    { id: "images", name: "Images", type: "openai", baseUrl: "https://images.example.com/v1", models: [{ id: "gpt-image-2.6-sunburst" }] },
  ];
  const client = new FakeClient();
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());
  await manager.subscribe(threadId, "admin");
  const config = client.createdConfigs[0] as { imageGenerationModel?: string; imageGenerationProvider?: { model: string; complexityModel?: string } };
  assert.equal(config.imageGenerationModel, "gpt-image-2.6-sunburst");
  assert.equal(config.imageGenerationProvider?.model, "gpt-image-2.6-sunburst");
  assert.equal(config.imageGenerationProvider?.complexityModel, undefined);
});

test("configured GPT Image providers enable image generation independently of the chat provider", async (t) => {
  for (const configuration of ["none", "other-provider", "selected-provider", "anthropic", "similar-name"] as const) {
    await t.test(configuration, async (t) => {
      const threadId = randomUUID();
      setupStore(t, threadId);
      store.threads[0]!.model = { providerId: "selected", modelId: "chat" };
      store.settings.providers = [
        { id: "selected", name: "Selected", type: configuration === "anthropic" ? "anthropic" : "openai", baseUrl: "https://example.com/v1", models: [
          { id: "chat" },
          ...(configuration === "selected-provider" || configuration === "anthropic" ? [{ id: "gpt-image-1.5" }] : []),
          ...(configuration === "similar-name" ? [{ id: "not-gpt-image-1" }] : []),
        ] },
        { id: "other", name: "Other", type: "openai", baseUrl: "https://other.example.com/v1", models: configuration === "other-provider" ? [{ id: "gpt-image-1" }] : [] },
      ];
      const client = new FakeClient();
      const manager = new CopilotManager(() => client as unknown as CopilotClient);
      t.after(() => manager.shutdown());
      await manager.subscribe(threadId, "admin");
      const config = client.createdConfigs[0] as { imageGenerationModel?: string; imageGenerationOwnerId?: string; imageGenerationProvider?: { baseUrl: string; model: string } };
      const expectedModel = configuration === "selected-provider" ? "gpt-image-1.5" : configuration === "other-provider" ? "gpt-image-1" : undefined;
      assert.equal(config.imageGenerationModel, expectedModel);
      assert.equal(config.imageGenerationOwnerId, expectedModel ? "admin" : undefined);
      assert.deepEqual(config.imageGenerationProvider, expectedModel ? {
        baseUrl: configuration === "selected-provider" ? "https://example.com/v1" : "https://other.example.com/v1",
        apiKey: undefined,
        model: expectedModel,
      } : undefined);
    });
  }
});

test("image generation can be disabled and re-enabled for an existing session", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.settings.providers = [{
    id: "images",
    name: "Images",
    type: "openai",
    baseUrl: "https://images.example.com/v1",
    models: [{ id: "gpt-image-1.5" }],
  }];
  const client = new FakeClient();
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.subscribe(threadId, "admin");
  assert.equal((client.createdConfigs[0] as { imageGenerationModel?: string }).imageGenerationModel, "gpt-image-1.5");

  const disabledSettings = { ...store.settings, imageGenerationEnabled: false };
  await manager.sendMessage(threadId, "running task");
  await assert.rejects(manager.reconfigureOpenSessions(disabledSettings, store.settings), /当前仍有任务运行/);
  assert.equal(client.session.disconnectCalls, 0);
  await manager.interrupt(threadId);

  for (const imageGenerationEnabled of [false, true]) {
    const nextSettings = { ...store.settings, imageGenerationEnabled };
    await manager.reconfigureOpenSessions(nextSettings, store.settings);
    store.settings = nextSettings;
    await manager.subscribe(threadId, "admin");
    const config = client.resumedConfigs.at(-1) as {
      imageGenerationModel?: string;
      imageGenerationOwnerId?: string;
      imageGenerationProvider?: { model: string };
    };
    assert.equal(config.imageGenerationModel, imageGenerationEnabled ? "gpt-image-1.5" : undefined);
    assert.equal(config.imageGenerationOwnerId, imageGenerationEnabled ? "admin" : undefined);
    assert.equal(config.imageGenerationProvider?.model, imageGenerationEnabled ? "gpt-image-1.5" : undefined);
  }
  assert.equal(client.session.disconnectCalls, 2);
});

test("assistant image-only messages are emitted, persisted and restored", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const attachment = { id: "generated.png", displayName: "生成图片.png", kind: "image" as const, ownerId: "admin" };
  const imageEvent = sessionEvent("assistant.message", { messageId: "image-1", content: "", attachments: [attachment] });
  const session = new FakeSession();
  const manager = new CopilotManager(() => new FakeClient(session) as unknown as CopilotClient);
  t.after(() => manager.shutdown());
  const emitted: ThreadEvent[] = [];
  manager.onThreadEvent((_id, event) => emitted.push(event));
  await manager.sendMessage(threadId, "生成图片");
  session.emit(imageEvent);
  const message = emitted.find((event) => event.kind === "assistant.message");
  assert.deepEqual(message?.kind === "assistant.message" ? message.message.attachments : undefined, [attachment]);
  assert.deepEqual(store.getThread(threadId)?.messageAttachments?.["image-1"], [attachment]);
  const restored = new CopilotManager(() => new FakeClient(new FakeSession([imageEvent])) as unknown as CopilotClient);
  t.after(() => restored.shutdown());
  const snapshot = await restored.subscribe(threadId, "admin");
  assert.equal(snapshot.kind, "snapshot");
  assert.deepEqual(snapshot.kind === "snapshot" ? snapshot.messages[0]?.attachments : undefined, [attachment]);
});

test("routes threads to the Codex or DSH client by runtime", async (t) => {
  const dshId = randomUUID();
  setupStore(t, dshId);
  store.threads[0]!.runtime = "dsh";
  const codexId = randomUUID();
  store.upsertThread({ ...store.threads[0]!, id: codexId, runtime: "codex" });

  const dshSession = new FakeSession();
  const codexSession = new FakeSession();
  const dshClient = new FakeClient(dshSession);
  const codexClient = new FakeClient(codexSession);
  const manager = new CopilotManager(
    () => codexClient as unknown as CopilotClient,
    () => dshClient as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  await manager.subscribe(dshId, "admin");
  assert.equal(dshClient.startCalls, 1);
  assert.equal(codexClient.startCalls, 0);
  assert.equal(
    (dshClient.createdConfigs[0] as { legacySession?: boolean }).legacySession,
    false,
  );

  await manager.subscribe(codexId, "admin");
  assert.equal(codexClient.startCalls, 1);

  const attachment = { path: "/uploads/report.txt", displayName: "report.txt", fileId: "report.txt" };
  await manager.sendMessage(dshId, "hi", [attachment], "admin");
  assert.deepEqual(dshSession.sent[0], { prompt: "hi", attachments: [
    { type: "file", path: attachment.path, displayName: attachment.displayName },
  ] });
  dshSession.emit(sessionEvent("user.message", { content: "hi" }));
  assert.deepEqual(manager.snapshot(dshId).messages[0]?.attachments, [
    { id: "report.txt", kind: "file", displayName: "report.txt", ownerId: "admin" },
  ]);
  await manager.interrupt(dshId);

  await manager.deleteThread(dshId);
  assert.deepEqual(dshClient.deletedSessionIds, [dshId]);
  assert.deepEqual(codexClient.deletedSessionIds, []);
});

test("forks Codex and DSH threads through the matching engine client", async (t) => {
  const dshId = randomUUID();
  setupStore(t, dshId);
  store.threads[0]!.runtime = "dsh";
  store.threads[0]!.title = "上下文修复";
  const codexId = randomUUID();
  store.upsertThread({ ...store.threads[0]!, id: codexId, runtime: "codex", title: "Codex 会话" });

  const dshClient = new FakeClient();
  const codexClient = new FakeClient();
  const manager = new CopilotManager(
    () => codexClient as unknown as CopilotClient,
    () => dshClient as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  const forkedDsh = await manager.forkThread(dshId, "admin");
  assert.equal(forkedDsh.runtime, "dsh");
  assert.equal(forkedDsh.projectId, "project-1");
  assert.equal(forkedDsh.title, "上下文修复（分叉）");
  assert.equal(forkedDsh.archived, false);
  assert.equal(forkedDsh.pinnedAt, undefined);
  assert.notEqual(forkedDsh.id, dshId);
  assert.deepEqual(dshClient.forkedSessions, [{ sourceId: dshId, destId: forkedDsh.id }]);
  assert.equal(codexClient.forkedSessions.length, 0);
  assert.equal(store.getThread(forkedDsh.id)?.title, "上下文修复（分叉）");

  const forkedCodex = await manager.forkThread(codexId, "admin");
  assert.equal(forkedCodex.runtime, "codex");
  assert.equal(forkedCodex.title, "Codex 会话（分叉）");
  assert.deepEqual(codexClient.forkedSessions, [{ sourceId: codexId, destId: forkedCodex.id }]);
  assert.equal(dshClient.forkedSessions.length, 1);
});

test("refuses to fork a running thread and cleans up if the engine copy fails", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.runtime = "dsh";
  const client = new FakeClient();
  const manager = new CopilotManager(
    () => new FakeClient() as unknown as CopilotClient,
    () => client as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "进行中");
  await assert.rejects(manager.forkThread(threadId, "admin"), /任务仍在运行/);
  assert.equal(client.forkedSessions.length, 0);
  await manager.interrupt(threadId);

  client.forkError = new Error("磁盘不足");
  const before = store.threads.map((thread) => thread.id);
  await assert.rejects(manager.forkThread(threadId, "admin"), /磁盘不足/);
  assert.equal(client.deletedSessionIds.length, 1);
  assert.deepEqual(store.threads.map((thread) => thread.id), before);
});

test("queues messages while running, exposes them in snapshot, supports removal, and pauses auto-drain on interrupt", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  const emitted: ThreadEvent[] = [];
  manager.onThreadEvent((_id, event) => emitted.push(event));
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "第一条任务");
  await manager.sendMessage(threadId, "排队任务 A");
  await manager.sendMessage(threadId, "排队任务 B");

  const snap1 = await manager.subscribe(threadId);
  assert.equal(snap1.kind, "snapshot");
  if (snap1.kind !== "snapshot") return;
  assert.equal(snap1.queuedMessages?.length, 2);
  assert.deepEqual(
    snap1.queuedMessages?.map((item) => item.text),
    ["排队任务 A", "排队任务 B"],
  );

  const firstQueuedId = snap1.queuedMessages![0]!.id;
  manager.removeQueuedMessage(threadId, firstQueuedId);
  const snap2 = await manager.subscribe(threadId);
  assert.equal(snap2.kind, "snapshot");
  if (snap2.kind !== "snapshot") return;
  assert.deepEqual(
    snap2.queuedMessages?.map((item) => item.text),
    ["排队任务 B"],
  );

  // 手动停止应暂停自动消费队列，保留剩余排队消息由用户决定
  await manager.interrupt(threadId);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(manager.isRunning(threadId), false);
  assert.equal(session.sent.length, 1);
  const snap3 = await manager.subscribe(threadId);
  assert.equal(snap3.kind, "snapshot");
  if (snap3.kind !== "snapshot") return;
  assert.deepEqual(
    snap3.queuedMessages?.map((item) => item.text),
    ["排队任务 B"],
  );

  // 暂停后点击立即发送（steerMessage 无文本）应直接发出剩余排队消息
  await manager.steerMessage(threadId);
  assert.equal(session.sent.length, 2);
  assert.equal((session.sent[1] as { prompt?: string })?.prompt, "排队任务 B");
  assert.equal(manager.isRunning(threadId), true);
  session.emit(sessionEvent("session.idle", {}));
  assert.equal(manager.isRunning(threadId), false);
});

test("uses native session.steer when available (Codex) without aborting the active turn", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  class SteerableFakeSession extends FakeSession {
    readonly steered: unknown[] = [];
    async steer(options: unknown) {
      this.steered.push(options);
      this.emit(
        sessionEvent("user.message", {
          content: (options as { prompt?: string })?.prompt ?? "",
        }),
      );
      return `steer-${this.steered.length}`;
    }
  }
  const session = new SteerableFakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "初始任务");
  assert.equal(manager.isRunning(threadId), true);

  await manager.steerMessage(threadId, { text: "改用更简单的实现" });
  assert.equal(session.abortCalls, 0);
  assert.equal(session.sent.length, 1);
  assert.equal(session.steered.length, 1);
  assert.equal((session.steered[0] as { prompt?: string })?.prompt, "改用更简单的实现");
  assert.equal(manager.isRunning(threadId), true);

  session.emit(sessionEvent("session.idle", {}));
  assert.equal(manager.isRunning(threadId), false);
});

test("falls back to abort + send when engine has no native steer (DSH) and supports steering a specific queued item", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  store.threads[0]!.runtime = "dsh";
  const dshSession = new FakeSession();
  const dshClient = new FakeClient(dshSession);
  const manager = new CopilotManager(
    () => new FakeClient() as unknown as CopilotClient,
    () => dshClient as unknown as CopilotClient,
  );
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "分析仓库");
  await manager.sendMessage(threadId, "排队一");
  await manager.sendMessage(threadId, "排队二");

  const snap = await manager.subscribe(threadId);
  assert.equal(snap.kind, "snapshot");
  if (snap.kind !== "snapshot") return;
  const secondId = snap.queuedMessages![1]!.id;

  // 插话指定队列中的第二条：应中断当前任务并立刻发送第二条，保留第一条在队列中
  await manager.steerMessage(threadId, { queueItemId: secondId });
  assert.equal(dshSession.abortCalls, 1);
  assert.equal(dshSession.sent.length, 2);
  assert.equal((dshSession.sent[1] as { prompt?: string })?.prompt, "排队二");
  assert.equal(manager.isRunning(threadId), true);

  const afterSteerSnap = await manager.subscribe(threadId);
  assert.equal(afterSteerSnap.kind, "snapshot");
  if (afterSteerSnap.kind !== "snapshot") return;
  assert.deepEqual(
    afterSteerSnap.queuedMessages?.map((item) => item.text),
    ["排队一"],
  );

  // 当前插话回合自然完成后，应自动消费剩余的「排队一」
  dshSession.emit(sessionEvent("session.idle", {}));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(dshSession.sent.length, 3);
  assert.equal((dshSession.sent[2] as { prompt?: string })?.prompt, "排队一");

  dshSession.emit(sessionEvent("session.idle", {}));
  assert.equal(manager.isRunning(threadId), false);
});

test("does not drop queued turn if another turn starts before microtask auto-drain runs", async (t) => {
  const threadId = randomUUID();
  setupStore(t, threadId);
  const session = new FakeSession();
  const client = new FakeClient(session);
  const manager = new CopilotManager(() => client as unknown as CopilotClient);
  t.after(() => manager.shutdown());

  await manager.sendMessage(threadId, "初始任务");
  await manager.sendMessage(threadId, "不应丢失的排队任务");

  // 回合刚结束就同步启动新回合（早于 finishTurn 的 microtask），排队任务应保留而不是被提前 shift 丢弃
  session.emit(sessionEvent("session.idle", {}));
  await manager.sendMessage(threadId, "插队新任务");
  await new Promise((resolve) => setTimeout(resolve, 10));

  const snap = await manager.subscribe(threadId);
  assert.equal(snap.kind, "snapshot");
  if (snap.kind !== "snapshot") return;
  assert.deepEqual(
    snap.queuedMessages?.map((item) => item.text),
    ["不应丢失的排队任务"],
  );

  // 新任务完成后，保留的排队任务应正常自动消费
  session.emit(sessionEvent("session.idle", {}));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(session.sent.length, 3);
  assert.equal((session.sent[2] as { prompt?: string })?.prompt, "不应丢失的排队任务");
  session.emit(sessionEvent("session.idle", {}));
});

test("normalizeMem0Settings preserves advanced retrieval fields and validates scoreThreshold", async () => {
  const { normalizeMem0Settings } = await import("./hubValidation.js");
  const normalized = normalizeMem0Settings(
    {
      enabled: true,
      mode: "cloud",
      baseUrl: " https://api.mem0.ai ",
      topK: 8,
      rerank: true,
      keywordSearch: true,
      scoreThreshold: 0.65,
      profileEnabled: false,
    },
    { enabled: true, mode: "cloud", apiKey: "m0-existing-key" },
  );
  assert.deepEqual(normalized, {
    enabled: true,
    mode: "cloud",
    baseUrl: "https://api.mem0.ai",
    apiKey: "m0-existing-key",
    topK: 8,
    rerank: true,
    keywordSearch: true,
    scoreThreshold: 0.65,
    profileEnabled: false,
  });
  assert.throws(
    () =>
      normalizeMem0Settings(
        { enabled: true, mode: "cloud", scoreThreshold: 1.5 },
        undefined,
      ),
    /scoreThreshold/,
  );
});


