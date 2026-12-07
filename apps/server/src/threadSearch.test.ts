import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEvent } from "@github/copilot-sdk";
import type { Project, ThreadMeta } from "@cca/protocol";
import {
  listAccessibleThreads,
  listAccessibleWorkspaces,
  readAccessibleThread,
  searchAccessibleThreads,
  type ThreadSearchDependencies,
} from "./threadSearch.js";
import {
  CCA_THREAD_LIST_TOOL_NAME,
  CCA_THREAD_READ_TOOL_NAME,
  CCA_THREAD_SEARCH_TOOL_NAME,
  startThreadSearchMcpServer,
} from "./threadSearchMcp.js";

function makeEvent(type: "user.message" | "assistant.message", content: string, idx: number): SessionEvent {
  return {
    id: `ev-${idx}`,
    parentId: null,
    timestamp: `2026-12-07T10:0${idx}:00.000Z`,
    type,
    data: { content },
  } as unknown as SessionEvent;
}

function makeDeps(): ThreadSearchDependencies {
  const projects: Project[] = [
    { id: "p1", name: "cloud-coding-agent", path: "/ws/cca", ownerId: "alice" },
    { id: "p2", name: "payments-api", path: "/ws/pay", ownerId: "alice" },
    { id: "p3", name: "bobs-secret-repo", path: "/ws/bob", ownerId: "bob" },
  ];
  const threads: ThreadMeta[] = [
    {
      id: "t1",
      projectId: "p1",
      title: "修复个人助手 SSE 断开重连",
      userId: "alice",
      runtime: "codex",
      createdAt: 1000,
      updatedAt: 5000,
      archived: false,
    },
    {
      id: "t2",
      projectId: "p2",
      title: "排查支付宝 webhook 验签超时",
      userId: "alice",
      runtime: "dsh",
      createdAt: 2000,
      updatedAt: 4000,
      archived: false,
    },
    {
      id: "t3",
      projectId: "p3",
      title: "Bob 内部密钥轮换",
      userId: "bob",
      runtime: "codex",
      createdAt: 3000,
      updatedAt: 6000,
      archived: false,
    },
  ];
  const eventsByThread: Record<string, SessionEvent[]> = {
    t1: [
      makeEvent("user.message", "为什么 48h 压缩后前端没有立刻刷新？", 1),
      makeEvent("assistant.message", "已添加 /api/bot/events SSE 主动推送通道解决这个问题。", 2),
    ],
    t2: [
      makeEvent("user.message", "帮我查一下 RSA2 验签失败的原因", 1),
      makeEvent("assistant.message", "根因是 nginx 网关超时导致回包被截断，调整 proxy_read_timeout 后恢复。", 2),
    ],
    t3: [
      makeEvent("user.message", "不要泄露 nginx 秘密配置", 1),
    ],
  };

  return {
    getProjects: () => projects,
    getThreads: () => threads,
    getUser: (username) => ({ username, role: "user" }),
    readEvents: async (threadId) => eventsByThread[threadId] ?? [],
  };
}

test("threadSearch searches across user workspaces with strict permission isolation", async () => {
  const deps = makeDeps();

  const workspaces = listAccessibleWorkspaces("alice", deps);
  assert.deepEqual(
    workspaces.map((w) => w.id),
    ["p1", "p2"],
  );

  const threads = listAccessibleThreads("alice", {}, deps);
  assert.deepEqual(
    threads.map((t) => t.threadId),
    ["t1", "t2"],
  );

  // Searches message body across all workspaces, skipping Bob's thread even though it also mentions nginx
  const res = await searchAccessibleThreads("alice", { query: "nginx 网关" }, deps);
  assert.equal(res.matches.length, 1);
  assert.equal(res.matches[0]?.threadId, "t2");
  assert.equal(res.matches[0]?.source, "assistant");
  assert.ok(res.matches[0]?.snippet?.includes("nginx 网关超时"));

  // Scoped to projectId
  const scoped = await searchAccessibleThreads("alice", { query: "SSE", projectId: "p1" }, deps);
  assert.equal(scoped.matches.length, 1);
  assert.equal(scoped.matches[0]?.threadId, "t1");

  // Reading accessible thread works; reading Bob's thread is rejected
  const read = await readAccessibleThread("alice", { threadId: "t1", limit: 1 }, deps);
  assert.equal(read.totalMessages, 2);
  assert.equal(read.messages.length, 1);
  assert.equal(read.nextOffset, 1);
  await assert.rejects(() => readAccessibleThread("alice", { threadId: "t3" }, deps), /无权访问/);
});

test("startThreadSearchMcpServer serves JSON-RPC tools over streamable HTTP with auth", async (t) => {
  const deps = makeDeps();
  const handle = await startThreadSearchMcpServer({
    userId: "alice",
    currentThreadId: "t1",
    deps,
  });
  t.after(() => handle.close());

  // Unauthenticated rejected
  const unauth = await fetch(handle.url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(unauth.status, 401);

  const callRpc = async (id: number, method: string, params?: Record<string, unknown>) => {
    const res = await fetch(handle.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${handle.token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as { result: Record<string, unknown> };
  };

  const listed = await callRpc(1, "tools/list");
  const tools = listed.result.tools as Array<{ name: string }>;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [CCA_THREAD_SEARCH_TOOL_NAME, CCA_THREAD_LIST_TOOL_NAME, CCA_THREAD_READ_TOOL_NAME],
  );

  const searched = await callRpc(2, "tools/call", {
    name: CCA_THREAD_SEARCH_TOOL_NAME,
    arguments: { query: "RSA2 验签" },
  });
  const searchPayload = JSON.parse(
    ((searched.result.content as Array<{ text: string }>)[0]!).text,
  ) as { currentThreadId: string; matches: Array<{ threadId: string }> };
  assert.equal(searchPayload.currentThreadId, "t1");
  assert.equal(searchPayload.matches[0]?.threadId, "t2");

  const read = await callRpc(3, "tools/call", {
    name: CCA_THREAD_READ_TOOL_NAME,
    arguments: { threadId: "t2" },
  });
  const readPayload = JSON.parse(
    ((read.result.content as Array<{ text: string }>)[0]!).text,
  ) as { messages: Array<{ content: string }> };
  assert.equal(readPayload.messages.length, 2);
});
