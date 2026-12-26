import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Calendar,
  ChevronLeft,
  Folder,
  Loader2,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { Workspace } from "@cca/protocol";
import { fetchBotMemories } from "../../lib/botClient";
import type {
  BotMemoryCategory,
  BotMemoryEpisode,
  BotMemoryItem,
  BotMemorySource,
  BotMemoryStats,
} from "../../lib/botClient";
import { Markdown } from "../Markdown";
import { cn } from "../../lib/utils";
import { MemoryGraphView } from "./MemoryGraphView";

const CATEGORY_OPTIONS: Array<{ value: BotMemoryCategory; label: string }> = [
  { value: "preference", label: "偏好" },
  { value: "profile", label: "画像" },
  { value: "project", label: "项目" },
  { value: "task", label: "事项" },
  { value: "fact", label: "事实" },
];

const CATEGORY_LABELS: Record<BotMemoryCategory, string> = {
  profile: "画像",
  preference: "偏好",
  project: "项目",
  task: "事项",
  fact: "事实",
};

const SOURCE_LABELS: Record<BotMemorySource, string> = {
  explicit: "明确记住",
  extracted: "自动提炼",
  compaction: "48h 归档",
  manual: "手动添加",
  mem0: "Mem0",
};

const dateFmt = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const shortDayFmt = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
});

function formatIsoDateInput(ms?: number | null): string {
  if (!ms) return "";
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export interface BotMemoryPanelProps {
  memories: BotMemoryItem[];
  archivedMemories?: BotMemoryItem[];
  episodes: BotMemoryEpisode[];
  stats: BotMemoryStats;
  legacySummary: string;
  compactedCount: number;
  retentionHours: number;
  loading: boolean;
  consolidating: boolean;
  consolidateNotice: string;
  error: string;
  streaming: boolean;
  projects: Workspace[];
  onBack: () => void;
  onClose: () => void;
  onConsolidate: () => Promise<void>;
  onToggleAutoExtract: (next: boolean) => Promise<void>;
  onCreateMemory: (input: {
    content: string;
    category: BotMemoryCategory;
    scopeProjectId?: string | null;
    tags?: string[];
    pinned?: boolean;
    expiresDate?: string | null;
  }) => Promise<void>;
  onUpdateMemory: (
    id: string,
    patch: {
      content?: string;
      category?: BotMemoryCategory;
      scopeProjectId?: string | null;
      clearScopeProject?: boolean;
      tags?: string[];
      pinned?: boolean;
      expiresDate?: string | null;
      clearExpiresAt?: boolean;
    },
  ) => Promise<void>;
  onDeleteMemory: (id: string) => Promise<void>;
  onRestoreMemory?: (id: string) => Promise<void>;
  onDeleteEpisode: (id: string) => Promise<void>;
  onClearAll: () => void;
}

type FilterTab = "all" | BotMemoryCategory | "episodes" | "archived" | "graph";

function isCategoryTab(tab: FilterTab): tab is BotMemoryCategory {
  return (
    tab === "profile" ||
    tab === "preference" ||
    tab === "project" ||
    tab === "fact" ||
    tab === "task"
  );
}

export function BotMemoryPanel({
  memories,
  archivedMemories = [],
  episodes,
  stats,
  legacySummary,
  compactedCount,
  retentionHours,
  loading,
  consolidating,
  consolidateNotice,
  error,
  streaming,
  projects,
  onBack,
  onClose,
  onConsolidate,
  onToggleAutoExtract,
  onCreateMemory,
  onUpdateMemory,
  onDeleteMemory,
  onRestoreMemory,
  onDeleteEpisode,
  onClearAll,
}: BotMemoryPanelProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [tab, setTab] = useState<FilterTab>("all");
  const [search, setSearch] = useState("");
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [category, setCategory] = useState<BotMemoryCategory>("preference");
  const [scopeProjectId, setScopeProjectId] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [pinned, setPinned] = useState(false);
  const [expiresDate, setExpiresDate] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [graphAllMemories, setGraphAllMemories] = useState<BotMemoryItem[] | null>(null);
  const [graphLoading, setGraphLoading] = useState(false);

  const openCreateForm = () => {
    setEditingId(null);
    setContent("");
    setCategory(isCategoryTab(tab) ? tab : "preference");
    setScopeProjectId("");
    setTagsText("");
    setPinned(false);
    setExpiresDate("");
    setEditorOpen(true);
    scrollContainerRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  };

  const openEditForm = (item: BotMemoryItem) => {
    setEditingId(item.id);
    setContent(item.content);
    setCategory(item.category);
    setScopeProjectId(item.scopeProjectId ?? "");
    setTagsText((item.tags ?? []).join(", "));
    setPinned(item.pinned);
    setExpiresDate(formatIsoDateInput(item.expiresAt));
    setEditorOpen(true);
    scrollContainerRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  };

  const closeEditor = () => {
    setEditorOpen(false);
    setEditingId(null);
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!content.trim() || saving) return;
    setSaving(true);
    try {
      const tags = tagsText
        .split(/[,，\s]+/)
        .map((t) => t.trim())
        .filter(Boolean);
      if (editingId) {
        await onUpdateMemory(editingId, {
          content: content.trim(),
          category,
          scopeProjectId: scopeProjectId || null,
          clearScopeProject: !scopeProjectId,
          tags,
          pinned,
          expiresDate: expiresDate || null,
          clearExpiresAt: !expiresDate,
        });
      } else {
        await onCreateMemory({
          content: content.trim(),
          category,
          scopeProjectId: scopeProjectId || null,
          tags,
          pinned,
          expiresDate: expiresDate || null,
        });
      }
      closeEditor();
    } finally {
      setSaving(false);
    }
  };

  const handleTogglePin = async (item: BotMemoryItem) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      await onUpdateMemory(item.id, { pinned: !item.pinned });
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteItem = async (id: string) => {
    if (busyId) return;
    setBusyId(id);
    try {
      await onDeleteMemory(id);
    } finally {
      setBusyId(null);
    }
  };

  const handleRestoreItem = async (id: string) => {
    if (busyId || !onRestoreMemory) return;
    setBusyId(id);
    try {
      await onRestoreMemory(id);
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteEp = async (id: string) => {
    if (busyId) return;
    setBusyId(id);
    try {
      await onDeleteEpisode(id);
    } finally {
      setBusyId(null);
    }
  };

  const normalizedQuery = search.trim().toLowerCase();

  const filteredMemories = useMemo(() => {
    return memories.filter((m) => {
      if (isCategoryTab(tab) && m.category !== tab) {
        return false;
      }
      if (!normalizedQuery) return true;
      const haystack = `${m.content} ${(m.tags ?? []).join(" ")} ${m.scopeProjectName ?? ""}`.toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [memories, tab, normalizedQuery]);

  const filteredArchived = useMemo(() => {
    if (!normalizedQuery) return archivedMemories;
    return archivedMemories.filter((m) => {
      const haystack = `${m.content} ${(m.tags ?? []).join(" ")} ${m.scopeProjectName ?? ""}`.toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [archivedMemories, normalizedQuery]);

  const filteredEpisodes = useMemo(() => {
    if (!normalizedQuery) return episodes;
    return episodes.filter((ep) =>
      `${ep.title} ${ep.summary}`.toLowerCase().includes(normalizedQuery),
    );
  }, [episodes, normalizedQuery]);

  // 图谱额外拉取历史版本，让"更新"关系链也能显示；失败时退回当前活跃记忆。
  useEffect(() => {
    if (tab !== "graph") return;
    let cancelled = false;
    setGraphLoading(true);
    void fetchBotMemories({ status: "all", includeExpired: true })
      .then((snapshot) => {
        if (!cancelled) setGraphAllMemories(snapshot.memories);
      })
      .catch(() => {
        if (!cancelled) setGraphAllMemories(null);
      })
      .finally(() => {
        if (!cancelled) setGraphLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, memories, archivedMemories]);

  const graphMemories = useMemo(() => {
    const source = graphAllMemories ?? [...memories, ...archivedMemories];
    if (!normalizedQuery) return source;
    return source.filter((m) =>
      `${m.content} ${(m.tags ?? []).join(" ")} ${m.scopeProjectName ?? ""}`
        .toLowerCase()
        .includes(normalizedQuery),
    );
  }, [graphAllMemories, memories, archivedMemories, normalizedQuery]);

  const hasAnyMemory =
    memories.length > 0 ||
    archivedMemories.length > 0 ||
    episodes.length > 0 ||
    Boolean(legacySummary.trim());

  return (
    <>
      <div className="flex h-[var(--workspace-topbar-height,52px)] shrink-0 items-center justify-between gap-2 border-b border-[var(--bt-line)] px-3.5">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[13px] font-medium text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
        >
          <ChevronLeft className="size-4" strokeWidth={1.75} />
          <span>长期记忆</span>
        </button>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title="立即整理最近对话并检查 48h 归档"
            disabled={consolidating || streaming}
            onClick={() => void onConsolidate()}
            className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--bt-line-2)] px-2.5 text-[11.5px] text-[var(--bt-ink-2)] transition-colors hover:border-[var(--bt-accent-fg)]/45 hover:text-[var(--bt-accent-fg)] disabled:opacity-40"
          >
            {consolidating ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <Sparkles className="size-3" strokeWidth={1.75} />
            )}
            <span>整理</span>
          </button>
          <button
            type="button"
            title="手动新增记忆"
            aria-label="手动新增记忆"
            onClick={() => (editorOpen && !editingId ? closeEditor() : openCreateForm())}
            className="dsb-round-btn flex size-7 items-center justify-center rounded-full"
          >
            <Plus className="size-3.5" strokeWidth={1.75} />
          </button>
          <button
            type="button"
            aria-label="关闭详情"
            onClick={onClose}
            className="dsb-round-btn flex size-8 items-center justify-center rounded-full"
          >
            <X className="size-4" strokeWidth={1.75} />
          </button>
        </div>
      </div>

      <div ref={scrollContainerRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
        {/* 自动提炼开关 */}
        <div className="dsb-detail-card mb-3 flex items-center justify-between gap-2 px-3 py-2">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-[var(--bt-ink)]">自动提炼长期记忆</div>
            <div className="text-[11px] text-[var(--bt-ink-3)]">
              对话后后台增量更新，{retentionHours}h 后归档情节
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={stats.autoExtract}
            onClick={() => void onToggleAutoExtract(!stats.autoExtract)}
            className={cn(
              "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors",
              stats.autoExtract ? "bg-[var(--bt-accent)]" : "bg-[var(--bt-line-2)]",
            )}
          >
            <span
              className={cn(
                "inline-block size-3.5 rounded-full bg-white shadow-xs transition-transform",
                stats.autoExtract ? "translate-x-[18px]" : "translate-x-[3px]",
              )}
            />
          </button>
        </div>

        {/* Mem0 语义记忆引擎状态 */}
        {stats.mem0?.enabled && (
          <div
            className={cn(
              "mb-3 rounded-xl border px-3 py-2 text-[11.5px]",
              stats.mem0.error
                ? "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                : "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
            )}
          >
            <div className="flex items-center justify-between gap-2 font-medium">
              <span>
                Mem0 语义记忆已启用（{stats.mem0.mode === "self_hosted" ? "自托管" : "Cloud"}
                {stats.mem0.fromEnv ? " · 环境变量" : ""}）
              </span>
              {typeof stats.mem0.memoryCount === "number" && (
                <span className="tabular-nums">{stats.mem0.memoryCount} 条远端</span>
              )}
            </div>
            {stats.mem0.error && (
              <div className="mt-1 text-[11px] opacity-90">
                远端暂不可达，已自动降级为本地记忆：{stats.mem0.error}
              </div>
            )}
          </div>
        )}

        {consolidateNotice && (
          <div className="mb-3 rounded-xl border border-[var(--bt-accent-fg)]/25 bg-[var(--bt-accent-soft)] px-3 py-2 text-[12px] text-[var(--bt-accent-fg)]">
            {consolidateNotice}
          </div>
        )}

        {error && (
          <div className="mb-3 rounded-xl border border-[var(--bt-danger)]/25 bg-red-50 px-3 py-2 text-[12px] text-red-700 dark:bg-red-950/50 dark:text-red-300">
            {error}
          </div>
        )}

        {/* 手动新增 / 编辑表单 */}
        {editorOpen && (
          <form
            onSubmit={(e) => void handleSave(e)}
            className="dsb-detail-card mb-3.5 space-y-2.5 p-3"
          >
            <div className="flex items-center justify-between text-[12px] font-medium text-[var(--bt-ink)]">
              <span>{editingId ? "编辑记忆" : "新增长期记忆"}</span>
              <button
                type="button"
                onClick={closeEditor}
                className="text-[11.5px] text-[var(--bt-ink-3)] hover:text-[var(--bt-ink)]"
              >
                取消
              </button>
            </div>
            <textarea
              rows={3}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="例如：回答优先给结论；当前项目后端以 apps/server-java 为主"
              required
              maxLength={800}
              className="w-full resize-none rounded-lg border border-[var(--bt-line-2)] bg-transparent px-2.5 py-1.5 text-[12.5px] leading-5 text-[var(--bt-ink)] outline-none placeholder:text-[var(--bt-ink-3)] focus:border-[var(--bt-accent-fg)]"
            />
            <div className="flex flex-wrap gap-1">
              {CATEGORY_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setCategory(opt.value)}
                  className={cn(
                    "rounded-full border px-2.5 py-0.5 text-[11px] transition-colors",
                    category === opt.value
                      ? "border-[var(--bt-accent-fg)] bg-[var(--bt-accent-soft)] font-medium text-[var(--bt-accent-fg)]"
                      : "border-[var(--bt-line)] text-[var(--bt-ink-3)] hover:text-[var(--bt-ink)]",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {projects.length > 0 && (
              <select
                value={scopeProjectId}
                onChange={(e) => setScopeProjectId(e.target.value)}
                aria-label="关联工作区"
                className="w-full rounded-lg border border-[var(--bt-line-2)] bg-[var(--bt-card)] px-2.5 py-1.5 text-[12px] text-[var(--bt-ink)] outline-none focus:border-[var(--bt-accent-fg)]"
              >
                <option value="">全局记忆（不限定工作区）</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    工作区：{p.name}
                  </option>
                ))}
              </select>
            )}
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                value={tagsText}
                onChange={(e) => setTagsText(e.target.value)}
                placeholder="标签（逗号分隔）"
                className="w-full rounded-lg border border-[var(--bt-line-2)] bg-transparent px-2.5 py-1 text-[12px] text-[var(--bt-ink)] outline-none placeholder:text-[var(--bt-ink-3)] focus:border-[var(--bt-accent-fg)]"
              />
              <input
                type="date"
                value={expiresDate}
                onChange={(e) => setExpiresDate(e.target.value)}
                title="可选过期日期"
                className="w-full rounded-lg border border-[var(--bt-line-2)] bg-transparent px-2 py-1 text-[11.5px] text-[var(--bt-ink)] outline-none focus:border-[var(--bt-accent-fg)]"
              />
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-[12px] text-[var(--bt-ink-2)]">
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
                className="accent-[var(--bt-accent)]"
              />
              <span>置顶常驻 L1 核心记忆（每次对话必注入）</span>
            </label>
            <button
              type="submit"
              disabled={saving || !content.trim()}
              className="flex h-8 w-full items-center justify-center rounded-lg bg-[var(--bt-accent)] text-[12.5px] font-medium text-white transition-colors hover:bg-[var(--bt-accent-hover)] disabled:opacity-45"
            >
              {saving ? "保存中…" : editingId ? "保存修改" : "添加记忆"}
            </button>
          </form>
        )}

        {/* 搜索框 */}
        <div className="relative mb-2.5">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-[var(--bt-ink-3)]"
            strokeWidth={1.75}
          />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索记忆、标签或归档…"
            className="w-full rounded-lg border border-[var(--bt-line-2)] bg-[var(--bt-card)] py-1.5 pr-7 pl-8 text-[12px] text-[var(--bt-ink)] outline-none placeholder:text-[var(--bt-ink-3)] focus:border-[var(--bt-accent-fg)]"
          />
          {search && (
            <button
              type="button"
              aria-label="清除搜索"
              onClick={() => setSearch("")}
              className="absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 items-center justify-center rounded-md text-[var(--bt-ink-3)] hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink)]"
            >
              <X className="size-3" strokeWidth={1.75} />
            </button>
          )}
        </div>

        {/* 分类过滤胶囊 */}
        <div className="mb-3 flex flex-wrap gap-1">
          <button
            type="button"
            onClick={() => setTab("all")}
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-[11px] transition-colors",
              tab === "all"
                ? "border-[var(--bt-accent-fg)] bg-[var(--bt-accent-soft)] font-medium text-[var(--bt-accent-fg)]"
                : "border-[var(--bt-line)] text-[var(--bt-ink-3)] hover:text-[var(--bt-ink)]",
            )}
          >
            全部 ({memories.length})
          </button>
          {CATEGORY_OPTIONS.map((opt) => {
            const count = memories.filter((m) => m.category === opt.value).length;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => setTab(opt.value)}
                className={cn(
                  "rounded-full border px-2.5 py-0.5 text-[11px] transition-colors",
                  tab === opt.value
                    ? "border-[var(--bt-accent-fg)] bg-[var(--bt-accent-soft)] font-medium text-[var(--bt-accent-fg)]"
                    : "border-[var(--bt-line)] text-[var(--bt-ink-3)] hover:text-[var(--bt-ink)]",
                )}
              >
                {opt.label}
                {count > 0 ? ` (${count})` : ""}
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => setTab("episodes")}
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-[11px] transition-colors",
              tab === "episodes"
                ? "border-[var(--bt-accent-fg)] bg-[var(--bt-accent-soft)] font-medium text-[var(--bt-accent-fg)]"
                : "border-[var(--bt-line)] text-[var(--bt-ink-3)] hover:text-[var(--bt-ink)]",
            )}
          >
            归档 ({episodes.length})
          </button>
          {archivedMemories.length > 0 && (
            <button
              type="button"
              onClick={() => setTab("archived")}
              className={cn(
                "rounded-full border px-2.5 py-0.5 text-[11px] transition-colors",
                tab === "archived"
                  ? "border-[var(--bt-accent-fg)] bg-[var(--bt-accent-soft)] font-medium text-[var(--bt-accent-fg)]"
                  : "border-[var(--bt-line)] text-[var(--bt-ink-3)] hover:text-[var(--bt-ink)]",
              )}
            >
              可恢复 ({archivedMemories.length})
            </button>
          )}
          <button
            type="button"
            onClick={() => setTab("graph")}
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-[11px] transition-colors",
              tab === "graph"
                ? "border-[var(--bt-accent-fg)] bg-[var(--bt-accent-soft)] font-medium text-[var(--bt-accent-fg)]"
                : "border-[var(--bt-line)] text-[var(--bt-ink-3)] hover:text-[var(--bt-ink)]",
            )}
          >
            图谱
          </button>
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-10 text-[12.5px] text-[var(--bt-ink-3)]">
            <Loader2 className="mr-2 size-3.5 animate-spin" />
            <span>正在加载记忆…</span>
          </div>
        ) : tab === "archived" ? (
          filteredArchived.length === 0 ? (
            <div className="dsb-detail-card px-4 py-8 text-center text-[12.5px] text-[var(--bt-ink-3)]">
              没有可恢复的已归档记忆。
            </div>
          ) : (
            <div className="space-y-2">
              {filteredArchived.map((item) => (
                <div key={item.id} className="dsb-detail-card space-y-1.5 p-3 opacity-85">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1">
                      <span className="rounded-full bg-[var(--bt-hover)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--bt-ink-2)]">
                        {CATEGORY_LABELS[item.category] ?? item.category}
                      </span>
                      <span className="rounded-full border border-[var(--bt-line)] px-1.5 py-0.5 text-[10px] text-[var(--bt-ink-3)]">
                        {item.status === "superseded" ? "已被更新替代" : "已软归档"}
                      </span>
                    </div>
                    {onRestoreMemory && (
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => void handleRestoreItem(item.id)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--bt-line-2)] px-2 py-0.5 text-[11px] text-[var(--bt-ink-2)] transition-colors hover:border-[var(--bt-accent-fg)]/50 hover:text-[var(--bt-accent-fg)] disabled:opacity-40"
                      >
                        <RotateCcw className="size-3" strokeWidth={1.75} />
                        <span>恢复</span>
                      </button>
                    )}
                  </div>
                  <p className="text-[12.5px] leading-5 text-[var(--bt-ink-2)]">{item.content}</p>
                  <div className="text-right text-[10.5px] tabular-nums text-[var(--bt-ink-3)]">
                    {dateFmt.format(new Date(item.updatedAt))}
                  </div>
                </div>
              ))}
            </div>
          )
        ) : tab === "graph" ? (
          <MemoryGraphView
            memories={graphMemories}
            loading={graphLoading}
            searchQuery={search}
            onClearSearch={() => setSearch("")}
            onEdit={openEditForm}
            onRestore={onRestoreMemory ? (id) => void handleRestoreItem(id) : undefined}
          />
        ) : tab === "episodes" ? (
          filteredEpisodes.length === 0 ? (
            <div className="dsb-detail-card px-4 py-8 text-center text-[12.5px] text-[var(--bt-ink-3)]">
              暂无 48 小时历史情节归档。
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredEpisodes.map((ep) => (
                <div key={ep.id} className="dsb-detail-card space-y-1.5 p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-medium text-[var(--bt-ink)]">{ep.title}</div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[var(--bt-ink-3)]">
                        <Calendar className="size-3" strokeWidth={1.75} />
                        <span>
                          {shortDayFmt.format(new Date(ep.periodStart))} ~{" "}
                          {shortDayFmt.format(new Date(ep.periodEnd))}
                        </span>
                        <span>· {ep.messageCount} 条对话</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      title="删除归档"
                      disabled={busyId === ep.id}
                      onClick={() => void handleDeleteEp(ep.id)}
                      className="flex size-6 shrink-0 items-center justify-center rounded-md text-[var(--bt-ink-3)] hover:bg-[var(--bt-hover)] hover:text-[var(--bt-danger)]"
                    >
                      <Trash2 className="size-3.5" strokeWidth={1.75} />
                    </button>
                  </div>
                  <div className="text-[12px] leading-5 whitespace-pre-wrap text-[var(--bt-ink-2)]">
                    {ep.summary}
                  </div>
                </div>
              ))}
            </div>
          )
        ) : (
          <>
            {filteredMemories.length === 0 ? (
              <div className="dsb-detail-card px-4 py-7 text-center text-[12.5px] leading-5 text-[var(--bt-ink-3)]">
                {normalizedQuery
                  ? "没有匹配的记忆条目。"
                  : "暂无结构化记忆。你可以在聊天里直接说「记住…」，或点击右上角 + 手动添加。"}
              </div>
            ) : (
              <div className="space-y-2">
                {filteredMemories.map((item) => (
                  <div key={item.id} className="dsb-detail-card space-y-1.5 p-3">
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-1">
                        <span className="rounded-full bg-[var(--bt-accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--bt-accent-fg)]">
                          {CATEGORY_LABELS[item.category] ?? item.category}
                        </span>
                        {item.pinned && (
                          <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-amber-600 dark:text-amber-400">
                            <Pin className="size-2.5" strokeWidth={1.75} />
                            <span>常驻</span>
                          </span>
                        )}
                        {item.scopeProjectName && (
                          <span className="inline-flex max-w-[120px] items-center gap-0.5 truncate rounded-full border border-[var(--bt-line)] px-1.5 py-0.5 text-[10.5px] text-[var(--bt-ink-2)]">
                            <Folder className="size-2.5 shrink-0" strokeWidth={1.75} />
                            <span className="truncate">{item.scopeProjectName}</span>
                          </span>
                        )}
                        {item.source === "mem0" ? (
                          <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                            Mem0
                          </span>
                        ) : (
                          <span className="text-[10.5px] text-[var(--bt-ink-3)]">
                            {SOURCE_LABELS[item.source] ?? item.source}
                          </span>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-0.5">
                        {item.source !== "mem0" && (
                          <button
                            type="button"
                            title={item.pinned ? "取消置顶" : "置顶常驻 L1"}
                            disabled={busyId === item.id}
                            onClick={() => void handleTogglePin(item)}
                            className={cn(
                              "flex size-6 items-center justify-center rounded-md hover:bg-[var(--bt-hover)]",
                              item.pinned
                                ? "text-amber-600 dark:text-amber-400"
                                : "text-[var(--bt-ink-3)] hover:text-[var(--bt-ink)]",
                            )}
                          >
                            {item.pinned ? (
                              <PinOff className="size-3.5" strokeWidth={1.75} />
                            ) : (
                              <Pin className="size-3.5" strokeWidth={1.75} />
                            )}
                          </button>
                        )}
                        <button
                          type="button"
                          title="编辑"
                          disabled={busyId === item.id}
                          onClick={() => openEditForm(item)}
                          className="flex size-6 items-center justify-center rounded-md text-[var(--bt-ink-3)] hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink)]"
                        >
                          <Pencil className="size-3.5" strokeWidth={1.75} />
                        </button>
                        <button
                          type="button"
                          title="删除"
                          disabled={busyId === item.id}
                          onClick={() => void handleDeleteItem(item.id)}
                          className="flex size-6 items-center justify-center rounded-md text-[var(--bt-ink-3)] hover:bg-[var(--bt-hover)] hover:text-[var(--bt-danger)]"
                        >
                          <Trash2 className="size-3.5" strokeWidth={1.75} />
                        </button>
                      </div>
                    </div>

                    <p className="text-[12.5px] leading-5 text-[var(--bt-ink)]">{item.content}</p>

                    <div className="flex flex-wrap items-center justify-between gap-1 text-[10.5px] text-[var(--bt-ink-3)]">
                      <div className="flex flex-wrap gap-1">
                        {(item.tags ?? []).map((tag) => (
                          <span
                            key={tag}
                            className="rounded bg-[var(--bt-hover)] px-1.5 py-0.5 text-[10px] text-[var(--bt-ink-2)]"
                          >
                            #{tag}
                          </span>
                        ))}
                      </div>
                      <span className="tabular-nums">
                        {item.expiresAt
                          ? `有效至 ${shortDayFmt.format(new Date(item.expiresAt))} · `
                          : ""}
                        {dateFmt.format(new Date(item.updatedAt))}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* 兼容早期旧版 summary */}
            {legacySummary.trim() && (
              <div className="mt-4">
                <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--bt-ink-3)]">
                  <BookOpen className="size-3.5" strokeWidth={1.75} />
                  <span>早期历史摘要（累计压缩 {compactedCount} 条）</span>
                </div>
                <div className="dsb-detail-card p-3 text-[12px] leading-5 text-[var(--bt-ink-2)]">
                  <Markdown>{legacySummary}</Markdown>
                </div>
              </div>
            )}
          </>
        )}

        {hasAnyMemory && (
          <div className="mt-4 flex items-center justify-between border-t border-[var(--bt-line)] pt-3 text-[11.5px] text-[var(--bt-ink-3)]">
            <span>
              {stats.activeCount} 条本地记忆
              {stats.mem0?.enabled && typeof stats.mem0.memoryCount === "number"
                ? ` · ${stats.mem0.memoryCount} 条 Mem0`
                : ""}{" "}
              · {stats.pinnedCount} 条置顶 · {stats.episodeCount} 段归档
            </span>
            <button
              type="button"
              disabled={streaming}
              onClick={onClearAll}
              className="text-[var(--bt-danger)] transition-opacity hover:opacity-80 disabled:opacity-40"
            >
              清空全部记忆
            </button>
          </div>
        )}
      </div>
    </>
  );
}
