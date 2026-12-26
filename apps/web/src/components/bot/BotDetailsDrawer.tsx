import { Link } from "react-router-dom";
import {
  BookOpen,
  ChevronRight,
  Clock,
  Loader2,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import type { Workspace } from "@cca/protocol";
import type {
  BotCronJob,
  BotMemoryCategory,
  BotMemoryEpisode,
  BotMemoryItem,
  BotMemoryStats,
  BotModelOption,
  BotPersonaConfig,
} from "../../lib/botClient";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "../../lib/utils";
import { BotAvatar } from "./BotAvatar";
import { BotCronsPanel } from "./BotCronsPanel";
import { BotMemoryPanel } from "./BotMemoryPanel";
import {
  BotPersonaPanel,
  getPersonaPresetName,
  type BotUiPrefs,
} from "./BotPersonaPanel";
import { BOT_NAME, dateTimeFormatter, type BotDetailsView } from "./botUtils";

export interface BotDetailsDrawerProps {
  open: boolean;
  view: BotDetailsView;
  onChangeView: (view: BotDetailsView) => void;
  onClose: () => void;
  isAdmin: boolean;
  loading: boolean;
  refreshing: boolean;
  streaming: boolean;
  onRefreshStream: () => void;
  retentionHours: number;
  models: readonly BotModelOption[];
  selectedModelOption: BotModelOption | null;
  currentModelValue: string;
  onModelChange: (value: string) => void;
  persona: BotPersonaConfig;
  personaSaving: boolean;
  personaError: string;
  onClearPersonaError: () => void;
  onSavePersona: (next: BotPersonaConfig) => Promise<void>;
  uiPrefs: BotUiPrefs;
  onChangeUiPrefs: (next: BotUiPrefs) => void;
  memoryItems: BotMemoryItem[];
  archivedMemories: BotMemoryItem[];
  memoryEpisodes: BotMemoryEpisode[];
  memoryStats: BotMemoryStats;
  legacySummary: string;
  compactedCount: number;
  lastCompactedAt: number | null;
  hasMemory: boolean;
  memoriesLoading: boolean;
  consolidating: boolean;
  consolidateNotice: string;
  memoryError: string;
  projects: Workspace[];
  onConsolidateMemories: () => Promise<void>;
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
  onRestoreMemory: (id: string) => Promise<void>;
  onDeleteEpisode: (id: string) => Promise<void>;
  onRequestClearMemory: () => void;
  crons: readonly BotCronJob[];
  activeCronCount: number;
  cronBusy: boolean;
  runningCronId: string | null;
  cronError: string;
  onCreateCron: (input: { name: string; cronExpr: string; prompt: string }) => Promise<boolean>;
  onToggleCron: (job: BotCronJob) => Promise<void>;
  onDeleteCron: (jobId: string) => Promise<void>;
  onRunCronNow: (jobId: string) => Promise<void>;
  messageCount: number;
  onRequestClearMessages: () => void;
}

export function BotDetailsDrawer({
  open,
  view,
  onChangeView,
  onClose,
  isAdmin,
  loading,
  refreshing,
  streaming,
  onRefreshStream,
  retentionHours,
  models,
  selectedModelOption,
  currentModelValue,
  onModelChange,
  persona,
  personaSaving,
  personaError,
  onClearPersonaError,
  onSavePersona,
  uiPrefs,
  onChangeUiPrefs,
  memoryItems,
  archivedMemories,
  memoryEpisodes,
  memoryStats,
  legacySummary,
  compactedCount,
  lastCompactedAt,
  hasMemory,
  memoriesLoading,
  consolidating,
  consolidateNotice,
  memoryError,
  projects,
  onConsolidateMemories,
  onToggleAutoExtract,
  onCreateMemory,
  onUpdateMemory,
  onDeleteMemory,
  onRestoreMemory,
  onDeleteEpisode,
  onRequestClearMemory,
  crons,
  activeCronCount,
  cronBusy,
  runningCronId,
  cronError,
  onCreateCron,
  onToggleCron,
  onDeleteCron,
  onRunCronNow,
  messageCount,
  onRequestClearMessages,
}: BotDetailsDrawerProps) {
  if (!open) return null;

  return (
    <>
      {/* 移动端点击详情面板时的背景遮罩 */}
      <div
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 z-30 bg-black/30 backdrop-blur-[1px] lg:hidden"
      />

      {/* 右侧详情抽屉（模型、说话风格、记忆、定时任务、状态） */}
      <aside
        aria-label="个人助手详情"
        className="fixed inset-y-0 right-0 z-40 flex w-[min(90vw,336px)] shrink-0 flex-col border-l border-[var(--bt-line)] bg-[var(--bt-panel)] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] lg:static lg:z-auto lg:w-[328px] lg:pt-0 lg:pb-0"
      >
        {view === "overview" ? (
          <>
            <div className="flex h-[var(--workspace-topbar-height,52px)] shrink-0 items-center justify-end gap-1.5 border-b border-[var(--bt-line)] px-3.5">
              <button
                type="button"
                aria-label="刷新并检查 48h 压缩"
                title="刷新并检查 48h 压缩"
                disabled={refreshing || streaming}
                onClick={onRefreshStream}
                className="dsb-round-btn flex size-8 items-center justify-center rounded-full disabled:opacity-40"
              >
                <RefreshCw
                  className={cn("size-3.5", refreshing && "animate-spin")}
                  strokeWidth={1.75}
                />
              </button>
              <button
                type="button"
                aria-label="关闭详情"
                title="关闭详情"
                onClick={onClose}
                className="dsb-round-btn flex size-8 items-center justify-center rounded-full"
              >
                <X className="size-4" strokeWidth={1.75} />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 pb-6">
              {/* 居中 Bot 身份区 */}
              <div className="flex flex-col items-center pt-1 pb-6 text-center">
                <BotAvatar size={56} />
                <h2 className="mt-3 text-[16px] font-semibold text-[var(--bt-ink)]">{BOT_NAME}</h2>
                <p className="mt-0.5 text-[12px] text-[var(--bt-ink-3)]">
                  单一持续对话流 · {retentionHours}h 自动压缩
                </p>
              </div>

              {/* 模型区块 */}
              <section className="mb-5">
                <div className="mb-2 text-[12px] font-medium text-[var(--bt-ink-2)]">模型</div>
                {loading && models.length === 0 ? (
                  <div className="dsb-detail-card flex items-center gap-2 px-3.5 py-3 text-[12.5px] leading-5 text-[var(--bt-ink-3)]">
                    <Loader2 className="size-3.5 animate-spin" />
                    <span>正在加载模型…</span>
                  </div>
                ) : models.length === 0 ? (
                  <div className="dsb-detail-card px-3.5 py-3 text-[12.5px] leading-5 text-[var(--bt-ink-2)]">
                    暂未配置模型。
                    {isAdmin && (
                      <Link
                        to="/settings/providers"
                        className="ml-1 font-medium text-[var(--bt-accent-fg)] underline underline-offset-2"
                      >
                        去配置
                      </Link>
                    )}
                  </div>
                ) : (
                  <Select
                    value={currentModelValue}
                    onValueChange={onModelChange}
                    disabled={streaming}
                  >
                    <SelectTrigger
                      aria-label="选择个人助手模型"
                      className="dsb-detail-card w-full justify-between px-3.5 py-2.5 text-left shadow-none hover:bg-[var(--bt-hover)] data-[size=default]:h-auto"
                    >
                      <span className="sr-only">
                        <SelectValue placeholder="选择模型" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13.5px] leading-5 font-medium text-[var(--bt-ink)]">
                          {selectedModelOption?.modelId ?? "选择模型"}
                        </div>
                        <div className="truncate text-[12px] leading-4 text-[var(--bt-ink-3)]">
                          {selectedModelOption?.providerName ?? "模型服务"}
                        </div>
                      </div>
                    </SelectTrigger>
                    <SelectContent
                      position="popper"
                      sideOffset={6}
                      align="end"
                      className="z-[60] max-h-72 min-w-[var(--radix-select-trigger-width)]"
                    >
                      {models.map((item) => {
                        const value = `${item.providerId}::${item.modelId}`;
                        return (
                          <SelectItem key={value} value={value} className="text-[13px]">
                            {item.label}
                          </SelectItem>
                        );
                      })}
                    </SelectContent>
                  </Select>
                )}
              </section>

              {/* 说话风格区块 */}
              <section className="mb-5">
                <div className="mb-2 text-[12px] font-medium text-[var(--bt-ink-2)]">说话风格</div>
                <button
                  type="button"
                  onClick={() => {
                    onClearPersonaError();
                    onChangeView("persona");
                  }}
                  className="dsb-detail-card flex w-full items-center justify-between gap-2 px-3.5 py-3 text-left transition-colors hover:bg-[var(--bt-hover)]"
                >
                  <span className="inline-flex min-w-0 items-center gap-2 text-[13.5px] text-[var(--bt-ink)]">
                    <SlidersHorizontal
                      className="size-4 shrink-0 text-[var(--bt-ink-2)]"
                      strokeWidth={1.75}
                    />
                    <span className="truncate">
                      {getPersonaPresetName(persona.preset)}
                      {persona.multiBubble ? " · 多气泡" : " · 单气泡"}
                      {persona.customPrompt.trim() ? " · 已补充规则" : ""}
                    </span>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-0.5 text-[12.5px] text-[var(--bt-ink-3)]">
                    <span>调整</span>
                    <ChevronRight className="size-3.5" strokeWidth={1.75} />
                  </span>
                </button>
              </section>

              {/* 记忆区块 */}
              <section className="mb-5">
                <div className="mb-2 text-[12px] font-medium text-[var(--bt-ink-2)]">记忆</div>
                <button
                  type="button"
                  onClick={() => onChangeView("memory")}
                  className="dsb-detail-card flex w-full items-center justify-between gap-2 px-3.5 py-3 text-left transition-colors hover:bg-[var(--bt-hover)]"
                >
                  <span className="inline-flex min-w-0 items-center gap-2 text-[13.5px] text-[var(--bt-ink)]">
                    <BookOpen
                      className="size-4 shrink-0 text-[var(--bt-ink-2)]"
                      strokeWidth={1.75}
                    />
                    <span className="truncate">
                      {memoryStats.activeCount > 0 || memoryStats.episodeCount > 0
                        ? `${memoryStats.activeCount} 条记忆${memoryStats.pinnedCount > 0 ? ` · ${memoryStats.pinnedCount} 置顶` : ""}${memoryStats.episodeCount > 0 ? ` · ${memoryStats.episodeCount} 归档` : ""}`
                        : hasMemory
                          ? `已压缩 ${compactedCount} 条`
                          : "暂无长期记忆"}
                    </span>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-0.5 text-[12.5px] text-[var(--bt-ink-3)]">
                    <span>管理</span>
                    <ChevronRight className="size-3.5" strokeWidth={1.75} />
                  </span>
                </button>
              </section>

              {/* 定时任务区块 */}
              <section className="mb-5">
                <div className="mb-2 text-[12px] font-medium text-[var(--bt-ink-2)]">定时任务</div>
                <button
                  type="button"
                  onClick={() => onChangeView("crons")}
                  className="dsb-detail-card flex w-full items-center justify-between gap-2 px-3.5 py-3 text-left transition-colors hover:bg-[var(--bt-hover)]"
                >
                  <span className="inline-flex min-w-0 items-center gap-2 text-[13.5px] text-[var(--bt-ink)]">
                    <Clock className="size-4 shrink-0 text-[var(--bt-ink-2)]" strokeWidth={1.75} />
                    <span className="truncate">
                      {crons.length > 0
                        ? `${activeCronCount} 个运行中 / 共 ${crons.length} 个`
                        : "还没有定时任务"}
                    </span>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-0.5 text-[12.5px] text-[var(--bt-ink-3)]">
                    <span>{crons.length > 0 ? "管理" : "去添加"}</span>
                    <ChevronRight className="size-3.5" strokeWidth={1.75} />
                  </span>
                </button>
              </section>

              {/* 对话状态区块 */}
              <section className="mb-5">
                <div className="mb-2 text-[12px] font-medium text-[var(--bt-ink-2)]">状态</div>
                <div className="space-y-2.5 text-[13px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--bt-ink-2)]">对话消息</span>
                    <span className="tabular-nums text-[var(--bt-ink)]">{messageCount} 条</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--bt-ink-2)]">上下文窗口</span>
                    <span className="text-[var(--bt-ink)]">{retentionHours} 小时</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--bt-ink-2)]">最近压缩</span>
                    <span className="tabular-nums text-[var(--bt-ink-3)]">
                      {lastCompactedAt
                        ? dateTimeFormatter.format(new Date(lastCompactedAt))
                        : "尚未触发"}
                    </span>
                  </div>
                </div>
              </section>

              {/* 维护操作 */}
              <section className="border-t border-[var(--bt-line)] pt-4">
                <button
                  type="button"
                  disabled={streaming || messageCount === 0}
                  onClick={onRequestClearMessages}
                  className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-[13px] text-[var(--bt-danger)] transition-colors hover:bg-[var(--bt-hover)] disabled:opacity-40"
                >
                  <span>清空对话消息</span>
                  <Trash2 className="size-3.5" strokeWidth={1.75} />
                </button>
              </section>
            </div>
          </>
        ) : view === "persona" ? (
          <BotPersonaPanel
            persona={persona}
            uiPrefs={uiPrefs}
            onChangeUiPrefs={onChangeUiPrefs}
            saving={personaSaving}
            error={personaError}
            onBack={() => onChangeView("overview")}
            onClose={onClose}
            onSave={onSavePersona}
          />
        ) : view === "memory" ? (
          <BotMemoryPanel
            memories={memoryItems}
            archivedMemories={archivedMemories}
            episodes={memoryEpisodes}
            stats={memoryStats}
            legacySummary={legacySummary}
            compactedCount={compactedCount}
            retentionHours={retentionHours}
            loading={memoriesLoading}
            consolidating={consolidating}
            consolidateNotice={consolidateNotice}
            error={memoryError}
            streaming={streaming}
            projects={projects}
            onBack={() => onChangeView("overview")}
            onClose={onClose}
            onConsolidate={onConsolidateMemories}
            onToggleAutoExtract={onToggleAutoExtract}
            onCreateMemory={onCreateMemory}
            onUpdateMemory={onUpdateMemory}
            onDeleteMemory={onDeleteMemory}
            onRestoreMemory={onRestoreMemory}
            onDeleteEpisode={onDeleteEpisode}
            onClearAll={onRequestClearMemory}
          />
        ) : (
          <BotCronsPanel
            crons={crons}
            busy={cronBusy}
            runningCronId={runningCronId}
            error={cronError}
            onBack={() => onChangeView("overview")}
            onClose={onClose}
            onCreateCron={onCreateCron}
            onToggleCron={onToggleCron}
            onDeleteCron={onDeleteCron}
            onRunCronNow={onRunCronNow}
          />
        )}
      </aside>
    </>
  );
}
