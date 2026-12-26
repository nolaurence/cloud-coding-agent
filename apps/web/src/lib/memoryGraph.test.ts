import assert from "node:assert/strict";
import test from "node:test";
import type { BotMemoryItem, BotMemoryStatus } from "./botClient.js";
import {
  buildMemoryGraph,
  computeMemoryGraphLayout,
  tokenizeMemoryContent,
} from "./memoryGraph.js";

function memory(
  id: string,
  content: string,
  overrides: Partial<BotMemoryItem> = {},
): BotMemoryItem {
  return {
    id,
    userId: "tester",
    category: "fact",
    content,
    tags: [],
    source: "manual",
    importance: 3,
    pinned: false,
    status: "active" as BotMemoryStatus,
    accessCount: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function edgeBetween(
  graph: ReturnType<typeof buildMemoryGraph>,
  left: string,
  right: string,
) {
  return graph.edges.find(
    (edge) =>
      (edge.source === left && edge.target === right) ||
      (edge.source === right && edge.target === left),
  );
}

test("buildMemoryGraph connects shared tags, same workspace, similar content and version chains", () => {
  const graph = buildMemoryGraph([
    memory("a", "用户偏好使用深色主题界面", { tags: ["主题", "界面"] }),
    memory("b", "浅色主题和深色主题都可以", { tags: ["主题"] }),
    memory("c", "项目使用 Spring Boot 和 MySQL", {
      tags: ["后端"],
      scopeProjectId: "project-1",
    }),
    memory("d", "项目部署在 Kubernetes 集群", {
      tags: ["部署"],
      scopeProjectId: "project-1",
    }),
    memory("e", "今天天气不错"),
    memory("old", "旧的偏好", { status: "superseded", supersededBy: "new" }),
    memory("new", "新的偏好"),
  ]);

  assert.equal(edgeBetween(graph, "a", "b")?.kind, "tag");
  assert.equal(edgeBetween(graph, "c", "d")?.kind, "project");
  assert.equal(edgeBetween(graph, "old", "new")?.kind, "update");
  assert.equal(graph.nodes.length, 7);
  assert.ok(!graph.edges.some((edge) => edge.source === "e" || edge.target === "e"));

  const similar = buildMemoryGraph([
    memory("x", "用户偏好使用深色主题界面"),
    memory("y", "用户喜欢深色主题界面"),
  ]);
  assert.equal(edgeBetween(similar, "x", "y")?.kind, "similar");
});

test("buildMemoryGraph caps degree and truncates low-priority memories", () => {
  const sharedTagMemories = Array.from({ length: 8 }, (_, index) =>
    memory(`tag-${index}`, `记忆条目 ${index}`, { tags: ["Java"] }),
  );
  const capped = buildMemoryGraph(sharedTagMemories, { maxDegree: 2 });
  const degrees = new Map<string, number>();
  for (const edge of capped.edges) {
    degrees.set(edge.source, (degrees.get(edge.source) ?? 0) + 1);
    degrees.set(edge.target, (degrees.get(edge.target) ?? 0) + 1);
  }
  assert.ok([...degrees.values()].every((degree) => degree <= 2));

  const graph = buildMemoryGraph(
    [
      memory("normal", "普通记忆", { updatedAt: 100 }),
      memory("pinned", "置顶记忆", { pinned: true, updatedAt: 1 }),
      memory("important", "重要记忆", { importance: 5, updatedAt: 2 }),
    ],
    { maxNodes: 2 },
  );
  assert.equal(graph.nodes.length, 2);
  assert.equal(graph.totalMemories, 3);
  assert.equal(graph.truncated, true);
  assert.ok(graph.nodes.some((node) => node.id === "pinned"));
});

test("buildMemoryGraph handles empty, whitespace, duplicate IDs, self-superseded and missing targets", () => {
  const empty = buildMemoryGraph([]);
  assert.deepEqual(empty, {
    nodes: [],
    edges: [],
    totalMemories: 0,
    truncated: false,
  });

  const graph = buildMemoryGraph([
    memory("blank", "   \n\t  "),
    memory("dup", "第一条保留", { tags: ["React"] }),
    memory("dup", "重复 ID 应被忽略", { tags: ["Vue"] }),
    memory("self", "自引用不应成环", { status: "superseded", supersededBy: "self" }),
    memory("dangling", "指向不存在的后续版本", {
      status: "superseded",
      supersededBy: "missing-id",
    }),
    memory("other", "使用 React 19 开发前端", { tags: [" react ", "UI"] }),
  ]);

  assert.equal(graph.totalMemories, 4);
  assert.equal(graph.nodes.length, 4);
  assert.equal(graph.nodes.find((n) => n.id === "dup")?.memory.content, "第一条保留");
  assert.ok(!graph.edges.some((edge) => edge.source === edge.target));
  assert.ok(!graph.edges.some((edge) => edge.target === "missing-id"));
  assert.equal(edgeBetween(graph, "dup", "other")?.kind, "tag");
  assert.equal(edgeBetween(graph, "dup", "other")?.label, "#react");
});

test("buildMemoryGraph sorts shared tag labels, summarizes >3 tags, and keeps update chains outside maxDegree", () => {
  const tagGraph = buildMemoryGraph([
    memory("m1", "节点一", { tags: ["zeta", "Alpha", "beta", "gamma"] }),
    memory("m2", "节点二", { tags: ["gamma", "beta", "alpha", "zeta"] }),
  ]);
  const tagEdge = edgeBetween(tagGraph, "m1", "m2");
  assert.equal(tagEdge?.kind, "tag");
  assert.equal(tagEdge?.label, "#alpha #beta #gamma +1");

  const chainGraph = buildMemoryGraph(
    [
      memory("v1", "版本一", { status: "superseded", supersededBy: "v2", tags: ["core"] }),
      memory("v2", "版本二", { status: "superseded", supersededBy: "v3", tags: ["core"] }),
      memory("v3", "版本三", { tags: ["core"] }),
      memory("peer", "同标签伙伴", { tags: ["core"] }),
    ],
    { maxDegree: 1 },
  );
  assert.equal(edgeBetween(chainGraph, "v1", "v2")?.kind, "update");
  assert.equal(edgeBetween(chainGraph, "v2", "v3")?.kind, "update");
  assert.ok(
    chainGraph.edges.some(
      (edge) => edge.kind === "tag" && (edge.source === "peer" || edge.target === "peer"),
    ),
  );
});

test("buildMemoryGraph prioritizes active over archived/superseded and guards invalid numeric options", () => {
  const graph = buildMemoryGraph(
    [
      memory("archived-pinned", "已归档置顶", { status: "archived", pinned: true, importance: 5 }),
      memory("active-normal", "活跃记忆", { status: "active", importance: 1 }),
    ],
    { maxNodes: 1 },
  );
  assert.equal(graph.nodes.length, 1);
  assert.equal(graph.nodes[0]?.id, "active-normal");

  const invalidOpts = buildMemoryGraph([memory("a", "正常节点")], {
    maxNodes: Number.NaN,
    maxDegree: Number.POSITIVE_INFINITY,
  });
  assert.equal(invalidOpts.nodes.length, 1);
});

test("computeMemoryGraphLayout is deterministic, handles 0/1 nodes and non-finite canvas sizes", () => {
  assert.deepEqual(
    computeMemoryGraphLayout(buildMemoryGraph([]), 320, 300),
    {},
  );

  const single = computeMemoryGraphLayout(buildMemoryGraph([memory("only", "孤立记忆")]), 400, 260);
  assert.deepEqual(single, { only: { x: 200, y: 130 } });

  const graph = buildMemoryGraph([
    memory("a", "用户偏好使用深色主题界面", { tags: ["主题"] }),
    memory("b", "浅色主题和深色主题都可以", { tags: ["主题"] }),
    memory("c", "项目使用 Spring Boot 和 MySQL"),
  ]);
  const first = computeMemoryGraphLayout(graph, 320, 300);
  const second = computeMemoryGraphLayout(graph, 320, 300);
  assert.deepEqual(first, second);
  for (const point of Object.values(first)) {
    assert.ok(Number.isFinite(point.x));
    assert.ok(Number.isFinite(point.y));
    assert.ok(point.x >= 0 && point.x <= 320);
    assert.ok(point.y >= 0 && point.y <= 300);
  }

  const tinyOrNaN = computeMemoryGraphLayout(graph, Number.NaN, -50);
  for (const point of Object.values(tinyOrNaN)) {
    assert.ok(Number.isFinite(point.x));
    assert.ok(Number.isFinite(point.y));
    assert.ok(point.x >= 0 && point.x <= 320);
    assert.ok(point.y >= 0 && point.y <= 200);
  }
});

test("tokenizeMemoryContent ignores stop words, handles NFKC fullwidth and punctuation-only text", () => {
  const tokens = tokenizeMemoryContent("用户偏好使用 Spring Boot 3 和 MySQL 数据库");
  assert.ok(!tokens.has("用户"));
  assert.ok(!tokens.has("偏好"));
  assert.ok(tokens.has("spring"));
  assert.ok(tokens.has("boot"));
  assert.ok(tokens.has("mysql"));
  assert.ok(tokens.has("数据"));

  const fullwidth = tokenizeMemoryContent("Ｊａｖａ２１ / ＴｙｐｅＳｃｒｉｐｔ");
  assert.ok(fullwidth.has("java21"));
  assert.ok(fullwidth.has("typescript"));

  assert.equal(tokenizeMemoryContent("   --- !!! ...   ").size, 0);
  assert.ok(tokenizeMemoryContent("家").has("家"));
});
