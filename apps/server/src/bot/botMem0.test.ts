import assert from "node:assert/strict";
import test from "node:test";
import { buildBotSystemPrompt } from "./botEngine.js";
import {
  addMem0Messages,
  deleteMem0Memory,
  resolveMem0Config,
  searchMem0Memories,
  testMem0Connection,
  updateMem0Memory,
  type BotMem0Dependencies,
} from "./botMem0.js";
import { executeBotTool, getBotToolDefinitions } from "./botTools.js";

test("resolveMem0Config falls back to environment variables cleanly", () => {
  const cfg = resolveMem0Config({
    getConfig: () => undefined,
    env: {
      MEM0_ENABLED: "true",
      MEM0_MODE: "self_hosted",
      MEM0_BASE_URL: "http://127.0.0.1:8888/",
      MEM0_API_KEY: "oss-key",
      MEM0_TOP_K: "9",
    },
  });
  assert.equal(cfg.active, true);
  assert.equal(cfg.mode, "self_hosted");
  assert.equal(cfg.baseUrl, "http://127.0.0.1:8888");
  assert.equal(cfg.topK, 9);
  assert.equal(cfg.fromEnv, true);
});

test("Mem0 Cloud client searches with v2->v1 fallback, updates, deletes and tests connection", async () => {
  const seenRequests: Array<{ method: string; url: string; auth: string | null; body?: string }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : undefined;
    seenRequests.push({ method, url, auth: headers.get("Authorization"), body });

    if (url.includes("/v2/memories/search/")) {
      return new Response("not found", { status: 404 });
    }
    if (url.includes("/v1/memories/search/")) {
      return Response.json({
        results: [{ id: "m1", memory: "用户喜欢深色主题", score: 0.91, metadata: { category: "preference" } }],
      });
    }
    if (method === "GET" && url.includes("/v1/memories/?")) {
      return Response.json({ results: [{ id: "m1", memory: "用户喜欢深色主题" }] });
    }
    if (method === "POST" && url.endsWith("/v1/memories/")) {
      return Response.json({ results: [{ id: "m2", event: "ADD" }] });
    }
    if (method === "PUT" && url.includes("/v1/memories/m1/")) {
      return Response.json({ id: "m1" });
    }
    if (method === "DELETE" && url.includes("/v1/memories/m1/")) {
      return new Response(null, { status: 204 });
    }
    return new Response("unexpected", { status: 500 });
  };

  const deps: BotMem0Dependencies = {
    getConfig: () => ({
      enabled: true,
      mode: "cloud",
      baseUrl: "https://api.mem0.ai",
      apiKey: "m0-key-abc",
      agentId: "cca-personal-bot",
      topK: 5,
    }),
    env: {},
    fetchImpl: fakeFetch,
  };

  const conn = await testMem0Connection("alice", null, deps);
  assert.equal(conn.ok, true);
  assert.equal(conn.memoryCount, 1);

  const hits = await searchMem0Memories("alice", "主题偏好", { deps });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.memory, "用户喜欢深色主题");
  assert.equal(seenRequests[0]?.auth, "Token m0-key-abc");

  const added = await addMem0Messages("alice", [{ role: "user", content: "记住我用 TypeScript" }], { deps });
  assert.equal(added.ok, true);
  assert.equal(added.addedCount, 1);

  assert.equal(await updateMem0Memory("mem0:m1", "用户偏好浅色主题", { deps }), true);
  assert.equal(await deleteMem0Memory("mem0:m1", deps), true);

  // Verify system prompt injection & tool execution
  const prompt = buildBotSystemPrompt("", { mem0Active: true, mem0Memories: hits });
  assert.match(prompt, /【Mem0 语义记忆召回】/);
  assert.match(prompt, /\[mem0:m1\] 用户喜欢深色主题/);

  const defs = getBotToolDefinitions({ userId: "alice", mem0Active: true, mem0Deps: deps });
  assert.ok(defs.some((d) => d.name === "memory_search"));
  assert.ok(defs.some((d) => d.name === "memory_save"));

  const searchRes = await executeBotTool("memory_search", JSON.stringify({ query: "主题" }), {
    userId: "alice",
    mem0Active: true,
    mem0Deps: deps,
  });
  assert.equal(searchRes.trace.ok, true);
  assert.match(searchRes.output, /mem0:m1/);
});
