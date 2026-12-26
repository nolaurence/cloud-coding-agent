import type { BotMemoryItem } from "./botClient";

export type MemoryGraphEdgeKind = "update" | "tag" | "project" | "similar";

export interface MemoryGraphNode {
  id: string;
  memory: BotMemoryItem;
}

export interface MemoryGraphEdge {
  id: string;
  source: string;
  target: string;
  kind: MemoryGraphEdgeKind;
  label: string;
  weight: number;
}

export interface MemoryGraph {
  nodes: MemoryGraphNode[];
  edges: MemoryGraphEdge[];
  totalMemories: number;
  truncated: boolean;
}

export interface BuildMemoryGraphOptions {
  /** 最多展示多少次记忆，超出时优先保留活跃、置顶、重要且最近更新的条目。 */
  maxNodes?: number;
  /** 每条记忆最多连出多少条非版本关联边。 */
  maxDegree?: number;
}

export interface MemoryGraphPoint {
  x: number;
  y: number;
}

const DEFAULT_MAX_NODES = 120;
const DEFAULT_MAX_DEGREE = 4;
const SIMILARITY_THRESHOLD = 0.28;
const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const LATIN_CHAR = /[a-z0-9]/;

// 过滤跨记忆高频出现、但几乎不能说明主题关联的二元组，避免"用户/偏好"把整张图连成一团。
const STOP_TOKENS = new Set([
  "用户",
  "我的",
  "我们",
  "他们",
  "自己",
  "可以",
  "需要",
  "使用",
  "进行",
  "以及",
  "或者",
  "但是",
  "因为",
  "所以",
  "如果",
  "然后",
  "还是",
  "已经",
  "现在",
  "目前",
  "时候",
  "这个",
  "那个",
  "一个",
  "什么",
  "怎么",
  "如何",
  "不要",
  "不是",
  "就是",
  "没有",
  "偏好",
  "习惯",
  "喜欢",
  "希望",
  "建议",
  "问题",
  "功能",
  "内容",
  "信息",
  "记录",
  "相关",
  "主要",
  "比较",
  "非常",
  "其他",
  "之后",
  "之前",
  "以后",
  "用来",
  "用于",
  "而是",
]);

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 中文按二元组、英文/数字按词切分，用来近似文本相似度（不引入额外依赖）。 */
export function tokenizeMemoryContent(content: string): Set<string> {
  const normalized = content.normalize("NFKC").toLowerCase();
  const tokens = new Set<string>();
  let cjk = "";
  let latin = "";

  const flushCjk = () => {
    if (!cjk) return;
    if (cjk.length === 1) {
      if (!STOP_TOKENS.has(cjk)) tokens.add(cjk);
    } else {
      for (let index = 0; index < cjk.length - 1; index += 1) {
        const token = cjk.slice(index, index + 2);
        if (!STOP_TOKENS.has(token)) tokens.add(token);
      }
    }
    cjk = "";
  };

  const flushLatin = () => {
    if (latin.length >= 2 && !STOP_TOKENS.has(latin)) tokens.add(latin);
    latin = "";
  };

  for (const char of normalized) {
    if (CJK_CHAR.test(char)) {
      flushLatin();
      cjk += char;
    } else if (LATIN_CHAR.test(char)) {
      flushCjk();
      latin += char;
    } else {
      flushCjk();
      flushLatin();
    }
  }
  flushCjk();
  flushLatin();
  return tokens;
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  const smaller = left.size <= right.size ? left : right;
  const larger = left.size <= right.size ? right : left;
  let intersection = 0;
  for (const token of smaller) {
    if (larger.has(token)) intersection += 1;
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase();
}

function pairKey(left: string, right: string): string {
  return left <= right ? `${left}::${right}` : `${right}::${left}`;
}

function prioritizeMemories(memories: readonly BotMemoryItem[]): BotMemoryItem[] {
  const unique = new Map<string, BotMemoryItem>();
  for (const memory of memories) {
    if (!memory.content?.trim() || unique.has(memory.id)) continue;
    unique.set(memory.id, memory);
  }
  return [...unique.values()].sort((left, right) => {
    const activeRank = (memory: BotMemoryItem) => (memory.status === "active" ? 0 : 1);
    return (
      activeRank(left) - activeRank(right) ||
      Number(right.pinned) - Number(left.pinned) ||
      right.importance - left.importance ||
      right.updatedAt - left.updatedAt ||
      left.id.localeCompare(right.id)
    );
  });
}

interface CandidateEdge {
  source: string;
  target: string;
  kind: MemoryGraphEdgeKind;
  label: string;
  weight: number;
}

/**
 * 用现有记忆数据构建图谱：
 * - update：被覆盖记忆指向新版本的版本链
 * - tag：共享标签
 * - project：同一工作区
 * - similar：正文内容近似
 *
 * 目前不依赖向量库或 LLM 抽取，因此可以在前端用当前记忆列表实时重算。
 */
export function buildMemoryGraph(
  memories: readonly BotMemoryItem[],
  options: BuildMemoryGraphOptions = {},
): MemoryGraph {
  const rawMaxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
  const maxNodes = Number.isFinite(rawMaxNodes)
    ? Math.max(1, Math.floor(rawMaxNodes))
    : DEFAULT_MAX_NODES;
  const rawMaxDegree = options.maxDegree ?? DEFAULT_MAX_DEGREE;
  const maxDegree = Number.isFinite(rawMaxDegree)
    ? Math.max(1, Math.floor(rawMaxDegree))
    : DEFAULT_MAX_DEGREE;
  const prioritized = prioritizeMemories(memories);
  const selected = prioritized.slice(0, maxNodes);
  const nodes = selected.map((memory) => ({ id: memory.id, memory }));
  const nodeIds = new Set(nodes.map((node) => node.id));

  const edges: MemoryGraphEdge[] = [];
  const usedPairs = new Map<string, MemoryGraphEdge>();
  const nonUpdateDegrees = new Map<string, number>();

  const addEdge = (candidate: CandidateEdge) => {
    if (candidate.source === candidate.target) return;
    const key = pairKey(candidate.source, candidate.target);
    if (usedPairs.has(key)) return;
    const edge: MemoryGraphEdge = {
      id: `${candidate.kind}:${key}`,
      source: candidate.source,
      target: candidate.target,
      kind: candidate.kind,
      label: candidate.label,
      weight: candidate.weight,
    };
    usedPairs.set(key, edge);
    edges.push(edge);
    if (candidate.kind !== "update") {
      nonUpdateDegrees.set(candidate.source, (nonUpdateDegrees.get(candidate.source) ?? 0) + 1);
      nonUpdateDegrees.set(candidate.target, (nonUpdateDegrees.get(candidate.target) ?? 0) + 1);
    }
  };

  // 版本链优先，且不受 maxDegree 裁剪，保证"更新"关系不会被标签边挤掉。
  for (const node of nodes) {
    const next = node.memory.supersededBy;
    if (next && nodeIds.has(next)) {
      addEdge({
        source: node.id,
        target: next,
        kind: "update",
        label: "更新",
        weight: 4,
      });
    }
  }

  const tokens = new Map<string, Set<string>>();
  const tagSets = new Map<string, Set<string>>();
  for (const node of nodes) {
    tokens.set(node.id, tokenizeMemoryContent(node.memory.content));
    tagSets.set(
      node.id,
      new Set((node.memory.tags ?? []).map(normalizeTag).filter(Boolean)),
    );
  }

  const candidates: CandidateEdge[] = [];
  for (let leftIndex = 0; leftIndex < nodes.length; leftIndex += 1) {
    const left = nodes[leftIndex]!;
    for (let rightIndex = leftIndex + 1; rightIndex < nodes.length; rightIndex += 1) {
      const right = nodes[rightIndex]!;
      if (usedPairs.has(pairKey(left.id, right.id))) continue;

      const leftTags = tagSets.get(left.id) ?? new Set<string>();
      const rightTags = tagSets.get(right.id) ?? new Set<string>();
      const sharedTags: string[] = [];
      const [smallerTags, largerTags] =
        leftTags.size <= rightTags.size ? [leftTags, rightTags] : [rightTags, leftTags];
      for (const tag of smallerTags) {
        if (largerTags.has(tag)) sharedTags.push(tag);
      }
      sharedTags.sort((a, b) => a.localeCompare(b));
      const sharedTagCount = sharedTags.length;
      const sameProject = Boolean(
        left.memory.scopeProjectId &&
          left.memory.scopeProjectId === right.memory.scopeProjectId,
      );
      const similarity = jaccard(
        tokens.get(left.id) ?? new Set<string>(),
        tokens.get(right.id) ?? new Set<string>(),
      );

      if (!sharedTagCount && !sameProject && similarity < SIMILARITY_THRESHOLD) continue;

      let kind: MemoryGraphEdgeKind;
      let label: string;
      let weight: number;
      if (sharedTagCount > 0) {
        kind = "tag";
        const shown = sharedTags.slice(0, 3).map((tag) => `#${tag}`);
        label = sharedTagCount > shown.length ? `${shown.join(" ")} +${sharedTagCount - shown.length}` : shown.join(" ");
        weight = 1 + sharedTagCount * 0.7 + (sameProject ? 0.4 : 0) + similarity * 1.2;
      } else if (sameProject) {
        kind = "project";
        label = "同工作区";
        weight = 0.9 + similarity;
      } else {
        kind = "similar";
        label = `相似 ${Math.round(similarity * 100)}%`;
        weight = similarity * 1.6;
      }

      candidates.push({
        source: left.id,
        target: right.id,
        kind,
        label,
        weight,
      });
    }
  }

  candidates.sort(
    (left, right) =>
      right.weight - left.weight ||
      left.source.localeCompare(right.source) ||
      left.target.localeCompare(right.target),
  );
  for (const candidate of candidates) {
    if ((nonUpdateDegrees.get(candidate.source) ?? 0) >= maxDegree) continue;
    if ((nonUpdateDegrees.get(candidate.target) ?? 0) >= maxDegree) continue;
    addEdge(candidate);
  }

  return {
    nodes,
    edges,
    totalMemories: prioritized.length,
    truncated: prioritized.length > selected.length,
  };
}

/**
 * 确定性的轻量力导向布局：不使用随机数，也不依赖 d3；同一份数据每次得到相同位置。
 */
export function computeMemoryGraphLayout(
  graph: MemoryGraph,
  width: number,
  height: number,
): Record<string, MemoryGraphPoint> {
  const count = graph.nodes.length;
  if (count === 0) return {};
  const w = Math.max(180, Number.isFinite(width) ? width : 320);
  const h = Math.max(200, Number.isFinite(height) ? height : 300);
  const centerX = w / 2;
  const centerY = h / 2;
  const padding = Math.min(32, w * 0.08, h * 0.08);
  const minDimension = Math.min(w, h);
  const initialRadius = minDimension * 0.34;

  interface PositionedNode {
    id: string;
    x: number;
    y: number;
    dx: number;
    dy: number;
  }

  const positions: PositionedNode[] = graph.nodes.map((node, index) => {
    if (count === 1) {
      return { id: node.id, x: centerX, y: centerY, dx: 0, dy: 0 };
    }
    const angle = index * 2.399963229728653;
    const radius = initialRadius * Math.sqrt((index + 0.6) / count);
    return {
      id: node.id,
      x: centerX + Math.cos(angle) * radius,
      y: centerY + Math.sin(angle) * radius,
      dx: 0,
      dy: 0,
    };
  });

  const indexById = new Map(positions.map((position, index) => [position.id, index]));
  const edgeIndexes: Array<{ left: number; right: number }> = [];
  for (const edge of graph.edges) {
    const left = indexById.get(edge.source);
    const right = indexById.get(edge.target);
    if (left === undefined || right === undefined || left === right) continue;
    edgeIndexes.push({ left, right });
  }

  const idealLength = Math.max(44, Math.min(150, Math.sqrt((w * h) / count) * 0.62));
  let temperature = minDimension * 0.12;

  for (let iteration = 0; iteration < 220; iteration += 1) {
    for (const position of positions) {
      position.dx = 0;
      position.dy = 0;
    }

    for (let i = 0; i < positions.length; i += 1) {
      const first = positions[i]!;
      for (let j = i + 1; j < positions.length; j += 1) {
        const second = positions[j]!;
        let dx = first.x - second.x;
        let dy = first.y - second.y;
        let distance = Math.hypot(dx, dy);
        if (distance < 0.01) {
          dx = (i % 3) - 1 + 0.1;
          dy = (j % 3) - 1 + 0.1;
          distance = Math.hypot(dx, dy) || 1;
        }
        const force = (idealLength * idealLength) / Math.max(distance, 1);
        const ux = dx / distance;
        const uy = dy / distance;
        first.dx += ux * force;
        first.dy += uy * force;
        second.dx -= ux * force;
        second.dy -= uy * force;
      }
    }

    for (const edge of edgeIndexes) {
      const left = positions[edge.left]!;
      const right = positions[edge.right]!;
      const dx = right.x - left.x;
      const dy = right.y - left.y;
      const distance = Math.max(1, Math.hypot(dx, dy));
      const force = (distance * distance) / idealLength / 1.8;
      const ux = dx / distance;
      const uy = dy / distance;
      left.dx += ux * force;
      left.dy += uy * force;
      right.dx -= ux * force;
      right.dy -= uy * force;
    }

    for (const position of positions) {
      position.dx += (centerX - position.x) * 0.035;
      position.dy += (centerY - position.y) * 0.035;
      const displacement = Math.hypot(position.dx, position.dy);
      if (displacement > 0) {
        const step = Math.min(displacement, temperature);
        position.x += (position.dx / displacement) * step;
        position.y += (position.dy / displacement) * step;
      }
      position.x = clamp(position.x, padding, w - padding);
      position.y = clamp(position.y, padding, h - padding);
    }

    temperature = Math.max(0.4, temperature * 0.945);
  }

  const layout: Record<string, MemoryGraphPoint> = {};
  for (const position of positions) {
    layout[position.id] = { x: position.x, y: position.y };
  }
  return layout;
}
