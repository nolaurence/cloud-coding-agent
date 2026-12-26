import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Loader2, Maximize2, Minus, Pencil, Plus, RotateCcw, X } from "lucide-react";
import type {
  BotMemoryCategory,
  BotMemoryItem,
  BotMemorySource,
} from "../../lib/botClient";
import {
  buildMemoryGraph,
  computeMemoryGraphLayout,
  type MemoryGraph,
  type MemoryGraphEdgeKind,
  type MemoryGraphPoint,
} from "../../lib/memoryGraph";
import { cn } from "../../lib/utils";

const CATEGORY_META: Record<
  BotMemoryCategory,
  { label: string; glyph: string; color: string }
> = {
  preference: { label: "偏好", glyph: "偏", color: "#4176e6" },
  profile: { label: "画像", glyph: "画", color: "#7c3aed" },
  project: { label: "项目", glyph: "项", color: "#0284c7" },
  task: { label: "事项", glyph: "事", color: "#d97706" },
  fact: { label: "事实", glyph: "实", color: "#64748b" },
};

const SOURCE_LABELS: Record<BotMemorySource, string> = {
  explicit: "明确记住",
  extracted: "自动提炼",
  compaction: "48h 归档",
  manual: "手动添加",
  mem0: "Mem0",
};

const EDGE_META: Record<
  MemoryGraphEdgeKind,
  { label: string; color: string; dash?: string }
> = {
  update: { label: "更新", color: "#d97706" },
  tag: { label: "同标签", color: "#4176e6" },
  project: { label: "同工作区", color: "#0d9488" },
  similar: { label: "内容相似", color: "#94a3b8", dash: "2 4" },
};

const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const CJK_CHAR = /[\u3000-\u9fff\uf900-\ufaff]/;
const NODE_DRAG_THRESHOLD_PX = 4;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function shortLabel(content: string, maxLength: number): string {
  const text = content.replace(/\s+/g, " ").trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function estimateLabelWidth(label: string, fontSize: number): number {
  let units = 0;
  for (const ch of label) {
    units += CJK_CHAR.test(ch) ? 1.05 : 0.62;
  }
  return Math.max(28, units * fontSize + 10);
}

function nodeRadius(memory: BotMemoryItem, compact: boolean): number {
  const base = compact ? 10 : 12.5;
  const importanceBoost = Math.min(5, Math.max(0, memory.importance - 3)) * 1.2;
  return base + importanceBoost + (memory.pinned ? 1.5 : 0);
}

function hexPoints(radius: number): string {
  return Array.from({ length: 6 }, (_, index) => {
    const angle = Math.PI / 6 + (index * Math.PI) / 3;
    return `${(radius * Math.cos(angle)).toFixed(2)},${(radius * Math.sin(angle)).toFixed(2)}`;
  }).join(" ");
}

function toSvgPoint(
  svg: SVGSVGElement | null,
  clientX: number,
  clientY: number,
): MemoryGraphPoint | null {
  if (!svg) return null;
  const matrix = svg.getScreenCTM();
  if (!matrix) return null;
  const point = svg.createSVGPoint();
  point.x = clientX;
  point.y = clientY;
  const transformed = point.matrixTransform(matrix.inverse());
  return { x: transformed.x, y: transformed.y };
}

function toGroupPoint(
  svg: SVGSVGElement | null,
  group: SVGGElement | null,
  clientX: number,
  clientY: number,
): MemoryGraphPoint | null {
  if (!svg || !group) return null;
  const matrix = group.getScreenCTM();
  if (!matrix) return null;
  const point = svg.createSVGPoint();
  point.x = clientX;
  point.y = clientY;
  const transformed = point.matrixTransform(matrix.inverse());
  return { x: transformed.x, y: transformed.y };
}

interface GraphCanvasProps {
  graph: MemoryGraph;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  compact?: boolean;
}

function GraphCanvas({ graph, selectedId, onSelect, compact = false }: GraphCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const groupRef = useRef<SVGGElement | null>(null);
  const activePointersRef = useRef<Map<number, { clientX: number; clientY: number }>>(new Map());
  const pinchRef = useRef<{
    distance: number;
    midpoint: MemoryGraphPoint;
    originView: { x: number; y: number; k: number };
  } | null>(null);
  const nodeDragRef = useRef<{
    id: string;
    pointerId: number;
    startClientX: number;
    startClientY: number;
    dragging: boolean;
  } | null>(null);
  const panRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);

  const [size, setSize] = useState({ width: 320, height: 300 });
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const layout = useMemo(
    () => computeMemoryGraphLayout(graph, size.width, size.height),
    [graph, size.height, size.width],
  );
  const [positions, setPositions] = useState<Record<string, MemoryGraphPoint>>(layout);

  useEffect(() => {
    setPositions(layout);
  }, [layout]);

  useEffect(() => {
    setView({ x: 0, y: 0, k: 1 });
  }, [graph]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const updateSize = () => {
      const rect = element.getBoundingClientRect();
      const width = Math.max(180, Math.round(rect.width));
      const height = Math.max(200, Math.round(rect.height));
      setSize((previous) =>
        previous.width === width && previous.height === height
          ? previous
          : { width, height },
      );
    };
    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const point = toSvgPoint(svg, event.clientX, event.clientY);
      if (!point) return;
      setView((previous) => {
        const nextK = clamp(previous.k * Math.exp(-event.deltaY * 0.0015), 0.45, 3.2);
        const ratio = nextK / previous.k;
        return {
          k: nextK,
          x: point.x - (point.x - previous.x) * ratio,
          y: point.y - (point.y - previous.y) * ratio,
        };
      });
    };
    svg.addEventListener("wheel", handleWheel, { passive: false });
    return () => svg.removeEventListener("wheel", handleWheel);
  }, []);

  const focusId = selectedId ?? hoveredId;
  const neighborIds = useMemo(() => {
    const result = new Set<string>();
    if (!focusId) return result;
    for (const edge of graph.edges) {
      if (edge.source === focusId) result.add(edge.target);
      if (edge.target === focusId) result.add(edge.source);
    }
    return result;
  }, [focusId, graph.edges]);

  const zoomBy = useCallback(
    (factor: number) => {
      setView((previous) => {
        const nextK = clamp(previous.k * factor, 0.45, 3.2);
        const ratio = nextK / previous.k;
        const centerX = size.width / 2;
        const centerY = size.height / 2;
        return {
          k: nextK,
          x: centerX - (centerX - previous.x) * ratio,
          y: centerY - (centerY - previous.y) * ratio,
        };
      });
    },
    [size.height, size.width],
  );

  const resetView = useCallback(() => {
    setView({ x: 0, y: 0, k: 1 });
    setPositions(layout);
  }, [layout]);

  const beginPinchIfReady = (svg: SVGSVGElement) => {
    if (activePointersRef.current.size < 2) return false;
    const [first, second] = [...activePointersRef.current.values()];
    if (!first || !second) return false;
    const p1 = toSvgPoint(svg, first.clientX, first.clientY);
    const p2 = toSvgPoint(svg, second.clientX, second.clientY);
    if (!p1 || !p2) return false;
    pinchRef.current = {
      distance: Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y)),
      midpoint: { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 },
      originView: { ...viewRef.current },
    };
    nodeDragRef.current = null;
    panRef.current = null;
    return true;
  };

  const handleBackgroundPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const svg = svgRef.current;
    if (!svg) return;
    activePointersRef.current.set(event.pointerId, {
      clientX: event.clientX,
      clientY: event.clientY,
    });
    svg.setPointerCapture(event.pointerId);

    if (beginPinchIfReady(svg)) return;

    const point = toSvgPoint(svg, event.clientX, event.clientY);
    if (!point) return;
    panRef.current = {
      pointerId: event.pointerId,
      startX: point.x,
      startY: point.y,
      originX: viewRef.current.x,
      originY: viewRef.current.y,
      moved: false,
    };
  };

  const handleNodePointerDown = (
    event: ReactPointerEvent<SVGGElement>,
    id: string,
  ) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.stopPropagation();
    const svg = svgRef.current;
    if (!svg) return;
    activePointersRef.current.set(event.pointerId, {
      clientX: event.clientX,
      clientY: event.clientY,
    });
    svg.setPointerCapture(event.pointerId);

    if (beginPinchIfReady(svg)) return;

    nodeDragRef.current = {
      id,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      dragging: false,
    };
    panRef.current = null;
    onSelect(id);
  };

  const handlePointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    if (!svg) return;

    if (activePointersRef.current.has(event.pointerId)) {
      activePointersRef.current.set(event.pointerId, {
        clientX: event.clientX,
        clientY: event.clientY,
      });
    }

    // 双指捏合缩放 + 平移
    const pinch = pinchRef.current;
    if (pinch && activePointersRef.current.size >= 2) {
      const [first, second] = [...activePointersRef.current.values()];
      if (!first || !second) return;
      const p1 = toSvgPoint(svg, first.clientX, first.clientY);
      const p2 = toSvgPoint(svg, second.clientX, second.clientY);
      if (!p1 || !p2) return;
      const distance = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
      const midpoint = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
      const nextK = clamp(pinch.originView.k * (distance / pinch.distance), 0.45, 3.2);
      const ratio = nextK / pinch.originView.k;
      setView({
        k: nextK,
        x: midpoint.x - (pinch.midpoint.x - pinch.originView.x) * ratio,
        y: midpoint.y - (pinch.midpoint.y - pinch.originView.y) * ratio,
      });
      return;
    }

    const drag = nodeDragRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      if (!drag.dragging) {
        const dist = Math.hypot(
          event.clientX - drag.startClientX,
          event.clientY - drag.startClientY,
        );
        if (dist < NODE_DRAG_THRESHOLD_PX) return;
        drag.dragging = true;
      }
      const point = toGroupPoint(svg, groupRef.current, event.clientX, event.clientY);
      if (!point) return;
      setPositions((previous) => ({
        ...previous,
        [drag.id]: { x: point.x, y: point.y },
      }));
      return;
    }

    const pan = panRef.current;
    if (!pan || pan.pointerId !== event.pointerId) return;
    const point = toSvgPoint(svg, event.clientX, event.clientY);
    if (!point) return;
    const dx = point.x - pan.startX;
    const dy = point.y - pan.startY;
    if (Math.abs(dx) + Math.abs(dy) > 3) pan.moved = true;
    setView((previous) => ({ ...previous, x: pan.originX + dx, y: pan.originY + dy }));
  };

  const finishInteraction = (event: ReactPointerEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    activePointersRef.current.delete(event.pointerId);

    if (pinchRef.current && activePointersRef.current.size < 2) {
      pinchRef.current = null;
    }
    if (nodeDragRef.current?.pointerId === event.pointerId) {
      nodeDragRef.current = null;
    }
    if (panRef.current?.pointerId === event.pointerId) {
      const wasTap = !panRef.current.moved;
      panRef.current = null;
      if (wasTap && event.type === "pointerup") {
        onSelect(null);
      }
    }
    if (svg?.hasPointerCapture(event.pointerId)) {
      svg.releasePointerCapture(event.pointerId);
    }
  };

  const showAllLabels = !compact && graph.nodes.length <= 36;
  const viewChanged =
    Math.abs(view.x) > 1 || Math.abs(view.y) > 1 || Math.abs(view.k - 1) > 0.02;

  return (
    <div ref={containerRef} className="relative h-full w-full overflow-hidden bg-[var(--bt-main)]">
      <svg
        ref={svgRef}
        viewBox={`0 0 ${size.width} ${size.height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label="记忆关系图谱，可拖拽节点、平移和缩放"
        className="h-full w-full cursor-grab touch-none select-none active:cursor-grabbing"
        onPointerDown={handleBackgroundPointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishInteraction}
        onPointerCancel={finishInteraction}
      >
        <g
          ref={groupRef}
          transform={`translate(${view.x} ${view.y}) scale(${view.k})`}
        >
          {graph.edges.map((edge) => {
            const source = positions[edge.source];
            const target = positions[edge.target];
            if (!source || !target) return null;
            const meta = EDGE_META[edge.kind];
            const incident =
              !focusId || edge.source === focusId || edge.target === focusId;
            const highlighted = Boolean(
              focusId && (edge.source === focusId || edge.target === focusId),
            );
            return (
              <line
                key={edge.id}
                x1={source.x}
                y1={source.y}
                x2={target.x}
                y2={target.y}
                stroke={meta.color}
                strokeWidth={highlighted ? 1.8 : 1.1}
                strokeDasharray={meta.dash}
                opacity={focusId ? (incident ? 0.85 : 0.14) : 0.52}
                pointerEvents="none"
              />
            );
          })}

          {graph.nodes.map((node) => {
            const point = positions[node.id];
            if (!point) return null;
            const meta = CATEGORY_META[node.memory.category] ?? CATEGORY_META.fact;
            const radius = nodeRadius(node.memory, compact);
            const selected = selectedId === node.id;
            const dimmed = Boolean(
              focusId && node.id !== focusId && !neighborIds.has(node.id),
            );
            const labelVisible =
              showAllLabels || selected || hoveredId === node.id;
            const label = shortLabel(node.memory.content, compact ? 10 : 16);
            const labelFontSize = compact ? 9.5 : 11;
            const labelWidth = estimateLabelWidth(label, labelFontSize);
            return (
              <g
                key={node.id}
                transform={`translate(${point.x} ${point.y})`}
                opacity={
                  dimmed ? 0.24 : node.memory.status === "active" ? 1 : 0.58
                }
                onPointerDown={(event) => handleNodePointerDown(event, node.id)}
                onPointerEnter={() => setHoveredId(node.id)}
                onPointerLeave={() =>
                  setHoveredId((previous) => (previous === node.id ? null : previous))
                }
                style={{ cursor: "grab" }}
              >
                {/* 扩大移动端触控命中热区 */}
                <circle r={radius + 6} fill="transparent" />
                {node.memory.pinned && (
                  <circle
                    r={radius + 3.5}
                    fill="none"
                    stroke="var(--bt-warning)"
                    strokeWidth={1.1}
                    strokeDasharray="2 3"
                    pointerEvents="none"
                  />
                )}
                {selected && (
                  <circle
                    r={radius + 6}
                    fill="none"
                    stroke={meta.color}
                    strokeWidth={1.75}
                    opacity={0.6}
                    pointerEvents="none"
                  />
                )}
                <polygon
                  points={hexPoints(radius)}
                  fill={meta.color}
                  style={{
                    stroke: selected ? "var(--bt-ink)" : "var(--bt-card)",
                  }}
                  strokeWidth={selected ? 1.8 : 1.2}
                />
                <text
                  x={0}
                  y={radius * 0.33}
                  textAnchor="middle"
                  fontSize={radius * 0.92}
                  fontWeight={600}
                  fill="#ffffff"
                  pointerEvents="none"
                >
                  {meta.glyph}
                </text>
                {labelVisible && (
                  <g pointerEvents="none">
                    <rect
                      x={-labelWidth / 2}
                      y={radius + 6}
                      width={labelWidth}
                      height={labelFontSize + 6}
                      rx={4}
                      style={{
                        fill: "var(--bt-card)",
                        stroke: "var(--bt-line-2)",
                      }}
                      strokeWidth={0.75}
                      opacity={0.94}
                    />
                    <text
                      x={0}
                      y={radius + 11.5 + labelFontSize}
                      textAnchor="middle"
                      fontSize={labelFontSize}
                      style={{ fill: "var(--bt-ink-2)" }}
                    >
                      {label}
                    </text>
                  </g>
                )}
                <title>{node.memory.content}</title>
              </g>
            );
          })}
        </g>
      </svg>

      <div className="absolute top-2 right-2 flex flex-col gap-1">
        <button
          type="button"
          title="放大"
          aria-label="放大图谱"
          onClick={() => zoomBy(1.25)}
          className="dsb-round-btn flex size-7 items-center justify-center rounded-lg sm:size-6"
        >
          <Plus className="size-3.5" strokeWidth={1.75} />
        </button>
        <button
          type="button"
          title="缩小"
          aria-label="缩小图谱"
          onClick={() => zoomBy(0.8)}
          className="dsb-round-btn flex size-7 items-center justify-center rounded-lg sm:size-6"
        >
          <Minus className="size-3.5" strokeWidth={1.75} />
        </button>
        {viewChanged && (
          <button
            type="button"
            title="重置视图"
            aria-label="重置图谱视图"
            onClick={resetView}
            className="dsb-round-btn flex size-7 items-center justify-center rounded-lg sm:size-6"
          >
            <RotateCcw className="size-3" strokeWidth={1.75} />
          </button>
        )}
      </div>
      <div className="pointer-events-none absolute bottom-2 left-2 rounded-md border border-[var(--bt-line)] bg-[var(--bt-card)]/90 px-1.5 py-0.5 text-[10px] text-[var(--bt-ink-3)]">
        拖拽节点 · 滚轮/双指缩放
      </div>
    </div>
  );
}

function EdgeLegend({ className }: { className?: string }) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-[var(--bt-ink-3)]",
        className,
      )}
    >
      {(Object.keys(EDGE_META) as MemoryGraphEdgeKind[]).map((kind) => {
        const meta = EDGE_META[kind];
        return (
          <span key={kind} className="inline-flex items-center gap-1">
            <span
              aria-hidden="true"
              className="inline-block h-px w-3.5"
              style={{
                borderTop: `1.5px ${kind === "similar" ? "dashed" : "solid"} ${meta.color}`,
              }}
            />
            <span>{meta.label}</span>
          </span>
        );
      })}
    </div>
  );
}

function CategoryLegend({
  activeCategory,
  onToggleCategory,
  className,
}: {
  activeCategory?: BotMemoryCategory | null;
  onToggleCategory?: (category: BotMemoryCategory) => void;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--bt-ink-3)]",
        className,
      )}
    >
      {(Object.keys(CATEGORY_META) as BotMemoryCategory[]).map((category) => {
        const meta = CATEGORY_META[category];
        const active = activeCategory === category;
        if (!onToggleCategory) {
          return (
            <span key={category} className="inline-flex items-center gap-1">
              <span
                aria-hidden="true"
                className="inline-block size-2 rounded-sm"
                style={{ backgroundColor: meta.color }}
              />
              <span>{meta.label}</span>
            </span>
          );
        }
        return (
          <button
            key={category}
            type="button"
            aria-pressed={active}
            onClick={() => onToggleCategory(category)}
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 transition-colors",
              active
                ? "border-[var(--bt-accent-fg)] bg-[var(--bt-accent-soft)] font-medium text-[var(--bt-accent-fg)]"
                : "border-[var(--bt-line)] text-[var(--bt-ink-2)] hover:border-[var(--bt-line-2)] hover:text-[var(--bt-ink)]",
            )}
          >
            <span
              aria-hidden="true"
              className="inline-block size-2 rounded-sm"
              style={{ backgroundColor: meta.color }}
            />
            <span>{meta.label}</span>
          </button>
        );
      })}
    </div>
  );
}

interface MemoryDetailCardProps {
  memory: BotMemoryItem;
  connections: Array<{
    label: string;
    memory: BotMemoryItem;
  }>;
  onEdit?: (memory: BotMemoryItem) => void;
  onRestore?: (id: string) => void;
  onSelect?: (id: string) => void;
}

function MemoryDetailCard({
  memory,
  connections,
  onEdit,
  onRestore,
  onSelect,
}: MemoryDetailCardProps) {
  const meta = CATEGORY_META[memory.category] ?? CATEGORY_META.fact;
  return (
    <div className="dsb-detail-card space-y-2 p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium text-white"
            style={{ backgroundColor: meta.color }}
          >
            {meta.label}
          </span>
          {memory.pinned && (
            <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-amber-600 dark:text-amber-400">
              常驻
            </span>
          )}
          {memory.source === "mem0" ? (
            <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
              Mem0
            </span>
          ) : (
            <span className="text-[10.5px] text-[var(--bt-ink-3)]">
              {SOURCE_LABELS[memory.source] ?? memory.source}
            </span>
          )}
          {memory.status !== "active" && (
            <span className="rounded-full bg-[var(--bt-hover)] px-1.5 py-0.5 text-[10.5px] text-[var(--bt-ink-3)]">
              {memory.status === "superseded" ? "已更新" : "已归档"}
            </span>
          )}
        </div>
        {onEdit && memory.status === "active" && (
          <button
            type="button"
            title="编辑记忆"
            aria-label="编辑记忆"
            onClick={() => onEdit(memory)}
            className="flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--bt-ink-3)] hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink)] sm:size-6"
          >
            <Pencil className="size-3.5" strokeWidth={1.75} />
          </button>
        )}
        {onRestore && memory.status !== "active" && (
          <button
            type="button"
            title="恢复此记忆"
            aria-label="恢复此记忆"
            onClick={() => onRestore(memory.id)}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--bt-line-2)] px-2 py-0.5 text-[11px] text-[var(--bt-ink-2)] transition-colors hover:border-[var(--bt-accent-fg)]/50 hover:text-[var(--bt-accent-fg)]"
          >
            <RotateCcw className="size-3" strokeWidth={1.75} />
            <span>恢复</span>
          </button>
        )}
      </div>

      <p className="text-[12.5px] leading-5 break-words text-[var(--bt-ink)]">{memory.content}</p>

      {(memory.tags ?? []).length > 0 && (
        <div className="flex flex-wrap gap-1">
          {(memory.tags ?? []).map((tag) => (
            <span
              key={tag}
              className="rounded bg-[var(--bt-hover)] px-1.5 py-0.5 text-[10px] text-[var(--bt-ink-2)]"
            >
              #{tag}
            </span>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px] text-[var(--bt-ink-3)]">
        <span>重要度 {memory.importance}/5</span>
        {memory.scopeProjectName && <span>· 工作区 {memory.scopeProjectName}</span>}
        <span className="tabular-nums">· {dateFormatter.format(new Date(memory.updatedAt))}</span>
      </div>

      {connections.length > 0 && (
        <div className="border-t border-[var(--bt-line)] pt-2">
          <div className="mb-1 text-[10.5px] font-medium text-[var(--bt-ink-3)]">
            关联记忆（{connections.length}）
          </div>
          <div className="space-y-1">
            {connections.map((connection, index) => (
              <button
                key={`${connection.memory.id}-${index}`}
                type="button"
                onClick={() => onSelect?.(connection.memory.id)}
                className="flex w-full min-w-0 items-start gap-1.5 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-[var(--bt-hover)]"
              >
                <span className="mt-0.5 shrink-0 rounded bg-[var(--bt-hover)] px-1 py-0.5 text-[9.5px] text-[var(--bt-ink-3)]">
                  {connection.label}
                </span>
                <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--bt-ink-2)]">
                  {shortLabel(connection.memory.content, 28)}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export interface MemoryGraphViewProps {
  memories: readonly BotMemoryItem[];
  loading?: boolean;
  searchQuery?: string;
  onClearSearch?: () => void;
  onEdit?: (memory: BotMemoryItem) => void;
  onRestore?: (id: string) => void;
}

export function MemoryGraphView({
  memories,
  loading = false,
  searchQuery = "",
  onClearSearch,
  onEdit,
  onRestore,
}: MemoryGraphViewProps) {
  const [expanded, setExpanded] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<BotMemoryCategory | null>(null);

  const visibleMemories = useMemo(() => {
    if (!categoryFilter) return memories;
    return memories.filter((item) => item.category === categoryFilter);
  }, [categoryFilter, memories]);

  const graph = useMemo(() => buildMemoryGraph(visibleMemories), [visibleMemories]);
  const nodesById = useMemo(
    () => new Map(graph.nodes.map((node) => [node.id, node.memory])),
    [graph.nodes],
  );
  const selectedMemory = selectedId ? nodesById.get(selectedId) ?? null : null;

  useEffect(() => {
    if (selectedId && !nodesById.has(selectedId)) setSelectedId(null);
  }, [nodesById, selectedId]);

  useEffect(() => {
    if (!expanded) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [expanded]);

  const connections = useMemo(() => {
    if (!selectedMemory) return [];
    const result: Array<{ label: string; memory: BotMemoryItem }> = [];
    for (const edge of graph.edges) {
      if (edge.source !== selectedMemory.id && edge.target !== selectedMemory.id) {
        continue;
      }
      const peerId = edge.source === selectedMemory.id ? edge.target : edge.source;
      const peer = nodesById.get(peerId);
      if (peer) result.push({ label: edge.label, memory: peer });
    }
    return result.sort((left, right) => left.label.localeCompare(right.label));
  }, [graph.edges, nodesById, selectedMemory]);

  const handleEdit = (memory: BotMemoryItem) => {
    setExpanded(false);
    onEdit?.(memory);
  };

  const handleToggleCategory = (category: BotMemoryCategory) => {
    setCategoryFilter((current) => (current === category ? null : category));
  };

  if (loading && memories.length === 0) {
    return (
      <div className="dsb-detail-card flex items-center justify-center gap-2 px-4 py-10 text-[12.5px] text-[var(--bt-ink-3)]">
        <Loader2 className="size-3.5 animate-spin text-[var(--bt-accent-fg)]" />
        <span>正在加载记忆图谱…</span>
      </div>
    );
  }

  if (memories.length === 0) {
    return (
      <div className="dsb-detail-card space-y-2 px-4 py-8 text-center text-[12.5px] leading-5 text-[var(--bt-ink-3)]">
        <p>
          {searchQuery.trim()
            ? `没有匹配「${searchQuery.trim()}」的记忆节点。`
            : "暂无可展示的记忆。先在聊天里说「记住…」或点击右上角 + 添加几条，再来查看图谱。"}
        </p>
        {searchQuery.trim() && onClearSearch && (
          <button
            type="button"
            onClick={onClearSearch}
            className="inline-flex items-center rounded-full border border-[var(--bt-line-2)] px-3 py-1 text-[11.5px] text-[var(--bt-accent-fg)] transition-colors hover:bg-[var(--bt-accent-soft)]"
          >
            清除搜索条件
          </button>
        )}
      </div>
    );
  }

  return (
    <>
      <div className="space-y-2.5">
        <div className="dsb-detail-card overflow-hidden">
          <div className="flex items-center justify-between gap-2 px-3 py-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--bt-ink)]">
                <span>关系图谱</span>
                {loading && (
                  <span className="inline-flex items-center gap-1 text-[10.5px] font-normal text-[var(--bt-ink-3)]">
                    <Loader2 className="size-3 animate-spin" />
                    <span>同步历史版本…</span>
                  </span>
                )}
              </div>
              <div className="text-[10.5px] text-[var(--bt-ink-3)]">
                {graph.nodes.length} 个节点 · {graph.edges.length} 条关联
                {searchQuery.trim() ? ` · 搜索「${searchQuery.trim()}」` : ""}
                {graph.truncated ? ` · 仅显示前 ${graph.nodes.length} 条` : ""}
              </div>
            </div>
            <button
              type="button"
              title="全屏查看图谱"
              aria-label="全屏查看图谱"
              onClick={() => setExpanded(true)}
              className="dsb-round-btn flex size-7 shrink-0 items-center justify-center rounded-full"
            >
              <Maximize2 className="size-3.5" strokeWidth={1.75} />
            </button>
          </div>

          <div className="border-t border-[var(--bt-line)] px-3 py-1.5">
            <CategoryLegend
              activeCategory={categoryFilter}
              onToggleCategory={handleToggleCategory}
            />
          </div>

          {graph.nodes.length === 0 ? (
            <div className="flex h-[240px] flex-col items-center justify-center gap-2 border-t border-[var(--bt-line)] bg-[var(--bt-main)] px-4 text-center text-[12px] text-[var(--bt-ink-3)]">
              <span>当前分类下没有匹配的记忆节点。</span>
              <button
                type="button"
                onClick={() => setCategoryFilter(null)}
                className="rounded-full border border-[var(--bt-line-2)] px-3 py-1 text-[11.5px] text-[var(--bt-accent-fg)] transition-colors hover:bg-[var(--bt-accent-soft)]"
              >
                显示全部分类
              </button>
            </div>
          ) : (
            <>
              {graph.edges.length === 0 && (
                <div className="border-t border-[var(--bt-line)] px-3 py-2 text-[10.5px] leading-4 text-[var(--bt-ink-3)]">
                  还没有连线：给记忆添加相同标签、关联同一工作区，或内容相近时会自动形成关联。
                </div>
              )}

              <div className="h-[320px] w-full border-t border-[var(--bt-line)]">
                <GraphCanvas
                  graph={graph}
                  selectedId={selectedId}
                  onSelect={setSelectedId}
                  compact
                />
              </div>
            </>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--bt-line)] px-3 py-2">
            <EdgeLegend />
            {graph.truncated && (
              <span className="text-[10px] text-[var(--bt-ink-3)]">
                共 {graph.totalMemories} 条，按重要度显示前 {graph.nodes.length} 条
              </span>
            )}
          </div>
        </div>

        {selectedMemory ? (
          <MemoryDetailCard
            memory={selectedMemory}
            connections={connections}
            onEdit={onEdit ? handleEdit : undefined}
            onRestore={onRestore}
            onSelect={setSelectedId}
          />
        ) : (
          <div className="px-1 text-[10.5px] text-[var(--bt-ink-3)]">
            点击节点查看内容与关联记忆；拖拽节点可调整布局，滚轮或双指缩放。
          </div>
        )}
      </div>

      {expanded && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/45 p-3 backdrop-blur-xs sm:p-6"
          role="dialog"
          aria-modal="true"
          aria-label="记忆关系图谱"
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) setExpanded(false);
          }}
        >
          <div className="flex h-full max-h-[880px] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-[var(--bt-line-2)] bg-[var(--bt-panel)] shadow-2xl">
            <div className="flex h-[var(--workspace-topbar-height,52px)] shrink-0 items-center justify-between gap-2 border-b border-[var(--bt-line)] px-4">
              <div className="min-w-0">
                <div className="text-[14px] font-medium text-[var(--bt-ink)]">
                  记忆关系图谱
                </div>
                <div className="text-[11px] text-[var(--bt-ink-3)]">
                  {graph.nodes.length} 个节点 · {graph.edges.length} 条关联
                  {searchQuery.trim() ? ` · 搜索「${searchQuery.trim()}」` : ""}
                  {graph.truncated ? ` · 仅显示前 ${graph.nodes.length} 条` : ""}
                </div>
              </div>
              <button
                type="button"
                title="关闭图谱"
                aria-label="关闭图谱"
                onClick={() => setExpanded(false)}
                className="dsb-round-btn flex size-8 shrink-0 items-center justify-center rounded-full"
              >
                <X className="size-4" strokeWidth={1.75} />
              </button>
            </div>

            <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
              <div className="min-h-[260px] min-w-0 flex-1">
                {graph.nodes.length > 0 ? (
                  <GraphCanvas
                    graph={graph}
                    selectedId={selectedId}
                    onSelect={setSelectedId}
                  />
                ) : (
                  <div className="flex h-full flex-col items-center justify-center gap-2 bg-[var(--bt-main)] px-4 text-[12.5px] text-[var(--bt-ink-3)]">
                    <span>当前分类下没有匹配的记忆节点。</span>
                    <button
                      type="button"
                      onClick={() => setCategoryFilter(null)}
                      className="rounded-full border border-[var(--bt-line-2)] px-3 py-1 text-[11.5px] text-[var(--bt-accent-fg)] hover:bg-[var(--bt-accent-soft)]"
                    >
                      显示全部分类
                    </button>
                  </div>
                )}
              </div>
              <aside className="max-h-[44%] shrink-0 overflow-y-auto border-t border-[var(--bt-line)] bg-[var(--bt-panel)] p-3 lg:max-h-none lg:w-[296px] lg:border-t-0 lg:border-l">
                {selectedMemory ? (
                  <MemoryDetailCard
                    memory={selectedMemory}
                    connections={connections}
                    onEdit={onEdit ? handleEdit : undefined}
                    onRestore={onRestore}
                    onSelect={setSelectedId}
                  />
                ) : (
                  <div className="space-y-2 text-[12px] leading-5 text-[var(--bt-ink-3)]">
                    <p>点击任意六边形节点查看记忆内容与它连接的其他记忆。</p>
                    <p>拖拽节点、拖动空白处平移，滚轮或双指捏合缩放。</p>
                  </div>
                )}
              </aside>
            </div>

            <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-[var(--bt-line)] px-4 py-2.5">
              <CategoryLegend
                activeCategory={categoryFilter}
                onToggleCategory={handleToggleCategory}
              />
              <EdgeLegend />
            </div>
          </div>
        </div>
      )}
    </>
  );
}
