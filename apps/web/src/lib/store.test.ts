import assert from "node:assert/strict";
import test from "node:test";
import type { ThreadEvent } from "@cca/protocol";
import {
  applyThreadEvent,
  beginOptimisticSend,
  revertOptimisticSend,
  settleOptimisticSend,
} from "./store.js";

type ThreadState = ReturnType<typeof applyThreadEvent>;
type Snapshot = Extract<ThreadEvent, { kind: "snapshot" }>;

function emptyState(): ThreadState {
  return {
    messages: [],
    activities: [],
    subagents: [],
    contextUsage: null,
    runtimeStats: null,
    running: false,
    loaded: false,
    activeTurnId: null,
    activeTurnStartedAt: null,
    live: { text: "", reasoning: "", turnId: null },
    pendingPermission: null,
    error: null,
  };
}

function runningState(): ThreadState {
  return {
    ...emptyState(),
    running: true,
    activeTurnId: "turn-1",
    activeTurnStartedAt: 1_000,
  };
}

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    kind: "snapshot",
    messages: [],
    activities: [],
    running: true,
    ...overrides,
  };
}

test("running snapshots use the request start rather than the current Codex message", () => {
  const next = applyThreadEvent(runningState(), snapshot({
    activeTurn: { turnId: "turn-1", startedAt: 1_000 },
    live: { text: "继续处理", reasoning: "", turnId: "turn-1", startedAt: 8_000 },
  }));

  assert.equal(next.activeTurnId, "turn-1");
  assert.equal(next.activeTurnStartedAt, 1_000);
  assert.equal(next.live.text, "继续处理");
});

test("reloading before the first response restores the server request start", () => {
  const next = applyThreadEvent(emptyState(), snapshot({
    activeTurn: { turnId: "turn-1", startedAt: 1_000 },
  }));

  assert.equal(next.running, true);
  assert.equal(next.activeTurnId, "turn-1");
  assert.equal(next.activeTurnStartedAt, 1_000);
});

test("older server snapshots preserve the timer when the same request reconnects", () => {
  const next = applyThreadEvent(runningState(), snapshot({
    live: { text: "第二段回复", reasoning: "", turnId: "turn-1", startedAt: 8_000 },
  }));

  assert.equal(next.activeTurnStartedAt, 1_000);
});

test("older server snapshots infer the request start from its user message on reload", () => {
  const next = applyThreadEvent(emptyState(), snapshot({
    messages: [
      { id: "user-1", role: "user", text: "继续", turnId: "turn-1", createdAt: 1_000 },
      { id: "assistant-1", role: "assistant", text: "开始处理", turnId: "turn-1", createdAt: 4_000 },
    ],
    live: { text: "继续处理", reasoning: "", turnId: "turn-1", startedAt: 8_000 },
  }));

  assert.equal(next.activeTurnStartedAt, 1_000);
});

test("a delayed Codex user message does not reset the active request timer", () => {
  const next = applyThreadEvent(runningState(), {
    kind: "user.message",
    message: { id: "user-1", role: "user", text: "继续", turnId: "turn-1", createdAt: 8_000 },
  });

  assert.equal(next.activeTurnStartedAt, 1_000);
  assert.equal(next.messages[0]?.createdAt, 8_000);
});

test("the timer survives snapshots between Codex messages while tools run", () => {
  const next = applyThreadEvent(runningState(), snapshot({
    activeTurn: { turnId: "turn-1", startedAt: 1_000 },
    messages: [
      { id: "user-1", role: "user", text: "继续", turnId: "turn-1", createdAt: 3_000 },
      { id: "assistant-1", role: "assistant", text: "执行工具", turnId: "turn-1", createdAt: 4_000 },
    ],
  }));

  assert.equal(next.activeTurnStartedAt, 1_000);
  assert.equal(next.live.text, "");
});

test("a new request uses the server timestamp and resets only after the previous request ends", () => {
  const ended = applyThreadEvent(runningState(), { kind: "turn.end", turnId: "turn-1" });
  assert.equal(ended.activeTurnStartedAt, null);

  const next = applyThreadEvent(ended, { kind: "turn.start", turnId: "turn-2", startedAt: 20_000 });
  assert.equal(next.activeTurnId, "turn-2");
  assert.equal(next.activeTurnStartedAt, 20_000);
});

test("snapshots of another request replace rather than inherit the previous timer", () => {
  const next = applyThreadEvent(runningState(), snapshot({
    activeTurn: { turnId: "turn-2", startedAt: 20_000 },
    live: { text: "新的任务", reasoning: "", turnId: "turn-2", startedAt: 25_000 },
  }));

  assert.equal(next.activeTurnId, "turn-2");
  assert.equal(next.activeTurnStartedAt, 20_000);
});

test("idle snapshots clear request timing even if stale turn metadata is present", () => {
  const next = applyThreadEvent(runningState(), snapshot({
    running: false,
    activeTurn: { turnId: "turn-1", startedAt: 1_000 },
  }));

  assert.equal(next.running, false);
  assert.equal(next.activeTurnId, null);
  assert.equal(next.activeTurnStartedAt, null);
});

test("optimistic send renders immediately, rebinds on turn.start, and reconciles on user.message", () => {
  const initial = {
    ...emptyState(),
    loaded: true,
    error: "上一轮错误",
    messages: [{ id: "m-0", role: "user" as const, text: "旧消息", turnId: "turn-0", createdAt: 500 }],
  };
  const optimistic = beginOptimisticSend(initial, {
    id: "optimistic-user-1",
    turnId: "optimistic-turn-1",
    text: "帮我看看这里",
    authorId: "alice",
    attachments: [{ path: "/tmp/a.png", imageId: "img-1.png", displayName: "截屏.png" }],
    createdAt: 2_000,
  });

  assert.equal(optimistic.running, true);
  assert.equal(optimistic.error, null);
  assert.equal(optimistic.activeTurnId, "optimistic-turn-1");
  assert.equal(optimistic.messages.length, 2);
  assert.equal(optimistic.messages[1]?.id, "optimistic-user-1");
  assert.deepEqual(optimistic.messages[1]?.attachments, [
    { id: "img-1.png", displayName: "截屏.png", kind: "image", ownerId: "alice" },
  ]);

  const started = applyThreadEvent(optimistic, {
    kind: "turn.start",
    turnId: "turn-server-1",
    startedAt: 2_050,
  });
  assert.equal(started.activeTurnId, "turn-server-1");
  assert.equal(started.messages[1]?.turnId, "turn-server-1");

  const confirmed = applyThreadEvent(started, {
    kind: "user.message",
    message: {
      id: "server-user-1",
      role: "user",
      text: "帮我看看这里",
      authorId: "alice",
      attachments: [{ id: "img-1.png", displayName: "截屏.png", kind: "image", ownerId: "alice" }],
      turnId: "turn-server-1",
      createdAt: 2_500,
    },
  });
  assert.equal(confirmed.messages.length, 2);
  assert.equal(confirmed.messages[1]?.id, "server-user-1");
  assert.equal(confirmed.pendingSend, null);
});

test("optimistic send survives early snapshots before server emits user.message", () => {
  const optimistic = beginOptimisticSend(emptyState(), {
    id: "optimistic-user-2",
    turnId: "optimistic-turn-2",
    text: "首条消息",
    authorId: "alice",
    createdAt: 3_000,
  });

  // 场景 A：新建会话立刻订阅，snapshot 在 turn.start 到达服务端之前返回 running: false
  const earlyIdleSnapshot = applyThreadEvent(optimistic, snapshot({
    running: false,
    messages: [],
    error: "不应恢复旧错误",
  }));
  assert.equal(earlyIdleSnapshot.running, true);
  assert.equal(earlyIdleSnapshot.error, null);
  assert.equal(earlyIdleSnapshot.messages.length, 1);
  assert.equal(earlyIdleSnapshot.messages[0]?.id, "optimistic-user-2");

  // 场景 B：DSH 等引擎 turn.start RPC 已返回，但 user/message 还没从子进程吐回时收到 running snapshot
  const settled = settleOptimisticSend(earlyIdleSnapshot, "optimistic-user-2");
  const runningSnapshot = applyThreadEvent(settled, snapshot({
    running: true,
    activeTurn: { turnId: "turn-dsh-1", startedAt: 3_100 },
    messages: [],
  }));
  assert.equal(runningSnapshot.running, true);
  assert.equal(runningSnapshot.activeTurnId, "turn-dsh-1");
  assert.equal(runningSnapshot.messages.length, 1);
  assert.equal(runningSnapshot.messages[0]?.turnId, "turn-dsh-1");

  // 场景 C：snapshot 已包含服务端正式用户消息，替换乐观消息
  const confirmedSnapshot = applyThreadEvent(runningSnapshot, snapshot({
    running: true,
    activeTurn: { turnId: "turn-dsh-1", startedAt: 3_100 },
    messages: [
      { id: "dsh-user-1", role: "user", text: "首条消息", authorId: "alice", turnId: "turn-dsh-1", createdAt: 3_500 },
    ],
  }));
  assert.equal(confirmedSnapshot.messages.length, 1);
  assert.equal(confirmedSnapshot.messages[0]?.id, "dsh-user-1");
  assert.equal(confirmedSnapshot.pendingSend, null);
});

test("revertOptimisticSend removes unconfirmed message and reports error", () => {
  const optimistic = beginOptimisticSend(emptyState(), {
    id: "optimistic-user-3",
    turnId: "optimistic-turn-3",
    text: "会失败的消息",
    authorId: "alice",
    createdAt: 4_000,
  });

  const reverted = revertOptimisticSend(optimistic, "optimistic-user-3", "引擎启动失败");
  assert.equal(reverted.messages.length, 0);
  assert.equal(reverted.running, false);
  assert.equal(reverted.activeTurnId, null);
  assert.equal(reverted.error, "引擎启动失败");
  assert.equal(reverted.pendingSend, null);
});

test("collaborator user.message arriving during optimistic send does not overwrite local optimistic message", () => {
  const optimistic = beginOptimisticSend(emptyState(), {
    id: "optimistic-user-4",
    turnId: "optimistic-turn-4",
    text: "我的消息",
    authorId: "alice",
    createdAt: 5_000,
  });

  const withOther = applyThreadEvent(optimistic, {
    kind: "user.message",
    message: {
      id: "bob-msg-1",
      role: "user",
      text: "同事的消息",
      authorId: "bob",
      turnId: "turn-bob",
      createdAt: 4_900,
    },
  });
  assert.deepEqual(withOther.messages.map((m) => m.id), ["bob-msg-1", "optimistic-user-4"]);
  assert.equal(withOther.pendingSend?.messageId, "optimistic-user-4");
});

test("tool.complete preserves args and startedAt from tool.start when server omits them", () => {
  const started = applyThreadEvent(runningState(), {
    kind: "tool.start",
    activity: {
      id: "call-1",
      turnId: "turn-1",
      toolName: "bash",
      status: "running",
      args: JSON.stringify({ command: "curl -s https://wttr.in/Hangzhou" }),
      startedAt: 1_500,
    },
  });

  const completed = applyThreadEvent(started, {
    kind: "tool.complete",
    activity: {
      id: "call-1",
      turnId: "turn-1",
      toolName: "bash",
      status: "error",
      result: "/bin/bash: line 1: curl: command not found",
      startedAt: 2_500,
      endedAt: 2_500,
    },
  });

  assert.equal(completed.activities.length, 1);
  assert.equal(completed.activities[0]?.args, JSON.stringify({ command: "curl -s https://wttr.in/Hangzhou" }));
  assert.equal(completed.activities[0]?.startedAt, 1_500);
  assert.equal(completed.activities[0]?.endedAt, 2_500);
  assert.equal(completed.activities[0]?.status, "error");
});

test("snapshot and queue.update hydrate and replace queuedMessages", () => {
  const fromSnapshot = applyThreadEvent(emptyState(), snapshot({
    queuedMessages: [
      { id: "q-1", text: "顺便跑下测试", createdAt: 10_000 },
    ],
  }));
  assert.deepEqual(fromSnapshot.queuedMessages, [
    { id: "q-1", text: "顺便跑下测试", createdAt: 10_000 },
  ]);

  const updated = applyThreadEvent(fromSnapshot, {
    kind: "queue.update",
    items: [
      { id: "q-1", text: "顺便跑下测试", createdAt: 10_000 },
      { id: "q-2", text: "补一下文档", createdAt: 11_000 },
    ],
  });
  assert.equal(updated.queuedMessages?.length, 2);
  assert.equal(updated.queuedMessages?.[1]?.text, "补一下文档");

  const cleared = applyThreadEvent(updated, {
    kind: "queue.update",
    items: [],
  });
  assert.deepEqual(cleared.queuedMessages, []);
});

