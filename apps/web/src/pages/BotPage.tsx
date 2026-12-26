import { useCallback, useState } from "react";
import { ArrowLeft, ArrowRight, SlidersHorizontal, Sparkles } from "lucide-react";
import { useApp } from "../lib/store";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { cn } from "../lib/utils";
import { BotAvatar } from "../components/bot/BotAvatar";
import { BotComposer } from "../components/bot/BotComposer";
import { BotDetailsDrawer } from "../components/bot/BotDetailsDrawer";
import { BotMessageList } from "../components/bot/BotMessageList";
import {
  loadBotUiPrefs,
  saveBotUiPrefs,
  type BotUiPrefs,
} from "../components/bot/BotPersonaPanel";
import { useBotStream } from "../components/bot/useBotStream";
import { BOT_NAME, type BotDetailsView } from "../components/bot/botUtils";
import "./bot.css";

export function BotPage() {
  const user = useApp((s) => s.user);
  const projects = useApp((s) => s.projects);

  const [uiPrefs, setUiPrefs] = useState<BotUiPrefs>(() => loadBotUiPrefs());
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailsView, setDetailsView] = useState<BotDetailsView>("overview");
  const [clearDialog, setClearDialog] = useState<"messages" | "memory" | null>(null);
  const [scrollSignal, setScrollSignal] = useState(0);
  const [clearReadingSignal, setClearReadingSignal] = useState(0);
  const [focusComposerSignal, setFocusComposerSignal] = useState(0);

  const handleChangeUiPrefs = useCallback((next: BotUiPrefs) => {
    setUiPrefs(next);
    saveBotUiPrefs(next);
  }, []);

  const openDrawerSection = useCallback((view: BotDetailsView) => {
    setDetailsOpen(true);
    setDetailsView(view);
  }, []);

  const handleNeedModelConfig = useCallback(() => {
    setDetailsOpen(true);
    setDetailsView("overview");
  }, []);

  const handleMemoryCleared = useCallback(() => {
    setDetailsView("overview");
  }, []);

  const handleMessagesCleared = useCallback(() => {
    setClearReadingSignal((n) => n + 1);
  }, []);

  const handleSendStarted = useCallback(() => {
    setScrollSignal((n) => n + 1);
  }, []);

  const handleStreamSettled = useCallback(() => {
    setFocusComposerSignal((n) => n + 1);
  }, []);

  const bot = useBotStream({
    username: user?.username ?? "",
    detailsOpen,
    detailsView,
    onNeedModelConfig: handleNeedModelConfig,
    onMemoryCleared: handleMemoryCleared,
    onMessagesCleared: handleMessagesCleared,
    onSendStarted: handleSendStarted,
    onStreamSettled: handleStreamSettled,
  });

  const handleToggleDetails = () => {
    setDetailsOpen((open) => {
      if (!open) setDetailsView("overview");
      return !open;
    });
  };

  const handleConfirmClear = async () => {
    if (!clearDialog) return;
    const ok = await bot.handleClear(clearDialog);
    if (ok) setClearDialog(null);
  };

  return (
    <div className="dsb-root relative flex h-full min-h-0 w-full overflow-hidden">
      {/* 左侧主对话区 */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {/* 移动端次顶栏（非悬浮，不与 AppLayout 顶栏重复「个人助手」，不遮挡顶部消息气泡） */}
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--bt-line)] bg-[var(--bt-main)] px-3 md:hidden">
          <div className="flex min-w-0 items-center gap-2 text-[12px] text-[var(--bt-ink-2)]">
            <BotAvatar size={18} />
            {bot.memoryFlash ? (
              <span className="inline-flex items-center gap-1 font-medium text-[var(--bt-accent-fg)]">
                <Sparkles className="size-3.5 shrink-0" strokeWidth={1.75} />
                <span className="truncate">记忆已更新</span>
              </span>
            ) : (
              <span className="truncate">
                {bot.selectedModelOption?.modelId ??
                  (bot.loading ? "加载中…" : "未配置模型")}
              </span>
            )}
          </div>
          <button
            type="button"
            aria-expanded={detailsOpen}
            aria-label={detailsOpen ? "收起助手详情" : "打开助手详情"}
            onClick={handleToggleDetails}
            className="dsb-round-btn inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-medium text-[var(--bt-ink)]"
          >
            <SlidersHorizontal className="size-3.5 text-[var(--bt-ink-2)]" strokeWidth={1.75} />
            <span>详情</span>
          </button>
        </div>

        {/* 主对话滚动与悬浮控件区域 */}
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {/* 桌面端顶部居中悬浮玻璃胶囊（移动端隐藏，避免与 AppLayout 顶栏重复及遮挡消息） */}
          <div className="dsb-fade-top pointer-events-none absolute inset-x-0 top-0 z-20 hidden h-[60px] items-center justify-center px-4 md:flex">
            <button
              type="button"
              aria-expanded={detailsOpen}
              aria-label={detailsOpen ? "收起助手详情" : "打开助手详情"}
              onClick={handleToggleDetails}
              className="dsb-pill group pointer-events-auto inline-flex h-[38px] max-w-[78%] items-center gap-2 rounded-full pr-3.5 pl-2.5 text-[14px] font-medium"
            >
              <BotAvatar size={22} />
              <span className="truncate">{BOT_NAME}</span>
              {bot.memoryFlash ? (
                <span className="inline-flex items-center gap-1 border-l border-[var(--bt-line-2)] pl-2 text-[12px] font-medium text-[var(--bt-accent-fg)]">
                  <Sparkles className="size-3.5" strokeWidth={1.75} />
                  <span>记忆已更新</span>
                </span>
              ) : (
                <span
                  className={cn(
                    "inline-flex items-center text-[var(--bt-ink-3)] transition-all duration-150",
                    detailsOpen
                      ? "w-4 opacity-100"
                      : "w-0 overflow-hidden opacity-0 group-hover:w-4 group-hover:opacity-100",
                  )}
                >
                  {detailsOpen ? (
                    <ArrowLeft className="size-3.5" strokeWidth={1.75} />
                  ) : (
                    <ArrowRight className="size-3.5" strokeWidth={1.75} />
                  )}
                </span>
              )}
            </button>
          </div>

          <BotMessageList
            loading={bot.loading}
            isAdmin={user?.role === "admin"}
            models={bot.models}
            messageRows={bot.messageRows}
            hasStructuredMemory={bot.hasStructuredMemory}
            memoryStats={bot.memoryStats}
            showTopCompactedDivider={bot.showTopCompactedDivider}
            uiPrefs={uiPrefs}
            dispatchedCardThreadIds={bot.dispatchedCardThreadIds}
            latestTaskStatusByThreadId={bot.latestTaskStatusByThreadId}
            lastMessageIsNormalAssistant={bot.lastMessageIsNormalAssistant}
            streaming={bot.streaming}
            streamingContent={bot.streamingContent}
            streamingReasoning={bot.streamingReasoning}
            liveTools={bot.liveTools}
            pendingLiveTasks={bot.pendingLiveTasks}
            scrollSignal={scrollSignal}
            clearReadingSignal={clearReadingSignal}
            onOpenMemory={() => openDrawerSection("memory")}
            onSendQuickText={(text) => void bot.handleSend(text)}
          />

          <BotComposer
            input={bot.input}
            onChangeInput={bot.setInput}
            loading={bot.loading}
            streaming={bot.streaming}
            hasModels={bot.models.length > 0}
            hasMessages={bot.messages.length > 0}
            error={bot.error}
            onClearError={() => bot.setError("")}
            queuedMessages={bot.queuedMessages}
            onSteerQueued={bot.handleSteerQueued}
            onRemoveQueued={bot.handleRemoveQueued}
            onSend={(rawText, opts) => void bot.handleSend(rawText, opts)}
            onStop={bot.handleStop}
            onOpenDrawerSection={openDrawerSection}
            onRefreshStream={() => void bot.loadStream({ silent: true })}
            onRequestClearMessages={() => setClearDialog("messages")}
            focusSignal={focusComposerSignal}
          />
        </div>
      </div>

      <BotDetailsDrawer
        open={detailsOpen}
        view={detailsView}
        onChangeView={setDetailsView}
        onClose={() => setDetailsOpen(false)}
        isAdmin={user?.role === "admin"}
        loading={bot.loading}
        refreshing={bot.refreshing}
        streaming={bot.streaming}
        onRefreshStream={() => void bot.loadStream({ silent: true })}
        retentionHours={bot.retentionHours}
        models={bot.models}
        selectedModelOption={bot.selectedModelOption}
        currentModelValue={bot.currentModelValue}
        onModelChange={(value) => void bot.handleModelChange(value)}
        persona={bot.persona}
        personaSaving={bot.personaSaving}
        personaError={bot.personaError}
        onClearPersonaError={() => bot.setPersonaError("")}
        onSavePersona={bot.handleSavePersona}
        uiPrefs={uiPrefs}
        onChangeUiPrefs={handleChangeUiPrefs}
        memoryItems={bot.memoryItems}
        archivedMemories={bot.archivedMemories}
        memoryEpisodes={bot.memoryEpisodes}
        memoryStats={bot.memoryStats}
        legacySummary={bot.summary}
        compactedCount={bot.compactedCount}
        lastCompactedAt={bot.lastCompactedAt}
        hasMemory={bot.hasMemory}
        memoriesLoading={bot.memoriesLoading}
        consolidating={bot.consolidating}
        consolidateNotice={bot.consolidateNotice}
        memoryError={bot.memoryError}
        projects={projects}
        onConsolidateMemories={bot.handleConsolidateMemories}
        onToggleAutoExtract={bot.handleToggleAutoExtract}
        onCreateMemory={bot.handleCreateMemoryItem}
        onUpdateMemory={bot.handleUpdateMemoryItem}
        onDeleteMemory={bot.handleDeleteMemoryItem}
        onRestoreMemory={bot.handleRestoreMemoryItem}
        onDeleteEpisode={bot.handleDeleteMemoryEpisode}
        onRequestClearMemory={() => setClearDialog("memory")}
        crons={bot.crons}
        activeCronCount={bot.activeCronCount}
        cronBusy={bot.cronBusy}
        runningCronId={bot.runningCronId}
        cronError={bot.cronError}
        onCreateCron={bot.handleCreateCron}
        onToggleCron={bot.handleToggleCron}
        onDeleteCron={bot.handleDeleteCron}
        onRunCronNow={bot.handleRunCronNow}
        messageCount={bot.messages.length}
        onRequestClearMessages={() => setClearDialog("messages")}
      />

      <ConfirmDialog
        open={clearDialog !== null}
        onOpenChange={(open) => {
          if (!open && !bot.clearing) setClearDialog(null);
        }}
        title={clearDialog === "memory" ? "清除长期记忆？" : "清空当前对话消息？"}
        description={
          clearDialog === "memory"
            ? "将清空所有结构化长期记忆、历史情节归档及早期摘要，对话流中的历史消息会保留。"
            : bot.hasMemory
              ? "将清空当前个人对话流中的所有消息，已沉淀的长期记忆与历史归档会保留。"
              : "将清空当前个人对话流中的所有消息，此操作不可恢复。"
        }
        confirmLabel={bot.clearing ? "处理中…" : "确认清空"}
        destructive
        onConfirm={() => void handleConfirmClear()}
      />
    </div>
  );
}
