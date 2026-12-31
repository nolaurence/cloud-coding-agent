import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Archive, ArrowLeft, ArrowLeftRight, FolderGit2, ListChecks, PanelRightOpen, Search, Share2 } from "lucide-react";
import { useNavigate, useParams } from "react-router-dom";
import { resolveThreadModel, resolveThreadModelProviderId } from "@cca/protocol";
import type { AgentMode, ModelRef, PermissionMode } from "@cca/protocol";
import { useApp, useThreadSelector } from "../lib/store";
import { threadComposerDraftKey } from "../lib/composerDrafts";
import { ChatView } from "../components/ChatView";
import { Composer, type ComposerQuoteItem } from "../components/Composer";
import { ComposerModelPicker } from "../components/ComposerModelPicker";
import { ComposerPermissionPicker } from "../components/ComposerPermissionPicker";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { RuntimeStatsBar } from "../components/RuntimeStatsBar";
import { RightPanel, type WorkspaceFileTarget } from "../components/RightPanel";
import { ThreadShareDialog } from "../components/ThreadShareDialog";
import { WorkspaceSplitLayout } from "../components/WorkspaceSplitLayout";
import { Button } from "@/components/ui/button";
import { SessionOverview } from "../components/SessionOverview";
import {
  inlineOverviewWidth,
  INLINE_OVERVIEW_INSET,
  shouldPromoteOverviewToInline,
} from "../lib/sessionOverviewLayout";
import type { ImagePreviewTarget } from "../lib/imagePreview";
import type { HtmlRenderPreviewTarget } from "../components/HtmlRenderFrame";
import { ReadAloudBar } from "../components/chat/ReadAloudBar";
import { ComposerBannerAttachment } from "../components/chat/ComposerPrimitives";
import { ComposerContextStrip } from "../components/chat/ComposerContextStrip";
import { ContextUsageIndicator } from "../components/ContextUsageIndicator";
import { type SideChatLaunchRequest } from "../components/chat/SideChatPane";
import type { AssistantSelectionPayload } from "../components/chat/AssistantSelectionToolbar";
import type { AssistantCitationData } from "../lib/assistantCitations";

const DshTrajectory = lazy(() => import("../components/DshTrajectory"));
type ThreadView = "chat" | "trajectory";

function readThreadView(threadId: string | undefined): ThreadView {
  try { return localStorage.getItem(`cca-thread-view:${threadId}`) === "trajectory" ? "trajectory" : "chat"; }
  catch { return "chat"; }
}

export function ThreadPage() {
  const { threadId } = useParams<{ threadId: string }>();
  const navigate = useNavigate();
  const thread = useApp((s) => (threadId ? s.threads.find((t) => t.id === threadId) : undefined));
  const project = useApp((s) =>
    thread?.projectId ? s.projects.find((candidate) => candidate.id === thread.projectId) : undefined,
  );
  const defaultModel = useApp((s) => s.settings?.defaultModel);
  const sendMessage = useApp((s) => s.sendMessage);
  const steerMessage = useApp((s) => s.steerMessage);
  const removeQueuedMessage = useApp((s) => s.removeQueuedMessage);
  const interrupt = useApp((s) => s.interrupt);
  const compactContext = useApp((s) => s.compactContext);
  const setThreadModel = useApp((s) => s.setThreadModel);
  const setThreadAgentMode = useApp((s) => s.setThreadAgentMode);
  const setThreadPermissionMode = useApp((s) => s.setThreadPermissionMode);
  const respondPermission = useApp((s) => s.respondPermission);
  const panelOpen = useApp((s) => s.workspacePanelOpen);
  const setPanelOpen = useApp((s) => s.setWorkspacePanelOpen);
  const panelPlacement = useApp((s) => s.panelPlacement);
  const setPanelPlacement = useApp((s) => s.setPanelPlacement);
  const shareDialogOpen = useApp((s) => s.shareDialogOpen);
  const setShareDialogOpen = useApp((s) => s.setShareDialogOpen);

  const running = useThreadSelector(threadId, (s) => s.running);
  const queuedMessages = useThreadSelector(threadId, (s) => s.queuedMessages);
  const contextUsage = useThreadSelector(threadId, (s) => s.contextUsage);
  const runtimeStats = useThreadSelector(threadId, (s) => s.runtimeStats);
  const pendingPermission = useThreadSelector(threadId, (s) => s.pendingPermission);

  const trajectoryRuntime = thread?.runtime === "dsh" || thread?.runtime === "codex";
  const [viewState, setViewState] = useState(() => ({ threadId, view: readThreadView(threadId) }));
  const view: ThreadView = trajectoryRuntime
    ? viewState.threadId === threadId ? viewState.view : readThreadView(threadId)
    : "chat";
  const selectView = useCallback((next: ThreadView) => {
    setViewState({ threadId, view: next });
    setViewingSubagentId(null);
    try { localStorage.setItem(`cca-thread-view:${threadId}`, next); }
    catch { /* Keep the selection for this visit if browser storage is unavailable. */ }
  }, [threadId]);

  const canManageThread = thread?.access === "owner";
  const archived = Boolean(thread?.archived);
  const legacySession = Boolean(thread && thread.runtime !== "codex" && thread.runtime !== "dsh");
  const canInteract = !legacySession && !archived && (canManageThread || thread?.access === "collaborate");
  const [switchingModel, setSwitchingModel] = useState(false);
  const [switchingMode, setSwitchingMode] = useState(false);
  const [switchingPermission, setSwitchingPermission] = useState(false);
  const [modelError, setModelError] = useState("");
  const [viewingSubagentId, setViewingSubagentId] = useState<string | null>(null);
  const [imageToOpen, setImageToOpen] = useState<ImagePreviewTarget | null>(null);
  const [htmlRenderToOpen, setHtmlRenderToOpen] = useState<HtmlRenderPreviewTarget | null>(null);
  const [sideChatToOpen, setSideChatToOpen] = useState<SideChatLaunchRequest | null>(null);
  const [fileToOpen, setFileToOpen] = useState<WorkspaceFileTarget | null>(null);
  const [findTrigger, setFindTrigger] = useState(0);
  const [composerQuotes, setComposerQuotes] = useState<ComposerQuoteItem[]>([]);
  const [overviewOpen, setOverviewOpen] = useState(() => {
    try { return localStorage.getItem("cca:session-overview") !== "0"; } catch { return true; }
  });
  const [activePanelTab, setActivePanelTab] = useState<string | null>(null);
  const [panelTabCount, setPanelTabCount] = useState(0);
  const [revealTurn, setRevealTurn] = useState<{ turnId: string; requestId: number } | null>(null);
  const [tabToOpen, setTabToOpen] = useState<{ id: "diff" | "overview" | "files"; requestId: number } | null>(null);
  const [composerHeight, setComposerHeight] = useState(0);
  const [layoutSizes, setLayoutSizes] = useState({ layoutWidth: 0, conversationWidth: 0 });
  const composerOverlayRef = useRef<HTMLDivElement>(null);
  const modelRequestRef = useRef(0);
  const modelProviderId = resolveThreadModelProviderId(thread, defaultModel);
  const effectiveModel = resolveThreadModel(thread, defaultModel);
  const agentMode = thread?.agentMode ?? "standard";
  const permissionMode = thread?.permissionMode ?? "full";
  const showRuntimeStats = Boolean(
    thread?.runtime === "dsh" && (runtimeStats || contextUsage),
  );

  const overviewWidth = view === "chat" ? inlineOverviewWidth(
    panelOpen && (activePanelTab !== "overview" || panelTabCount > 1) ? layoutSizes.conversationWidth : layoutSizes.layoutWidth,
  ) : null;
  const inlineOverviewAvailable = overviewWidth !== null;
  const overviewVisible = inlineOverviewAvailable ? overviewOpen : panelOpen && activePanelTab === "overview";

  const onModelChange = async (ref: ModelRef) => {
    if (!threadId || switchingModel || switchingMode || running) return;
    if (ref.providerId !== modelProviderId) {
      setModelError("会话创建后不能切换模型提供方,请新建会话使用该模型");
      return;
    }
    const requestId = ++modelRequestRef.current;
    setSwitchingModel(true);
    setModelError("");
    try {
      await setThreadModel(threadId, ref);
    } catch (error) {
      if (requestId === modelRequestRef.current) {
        setModelError(error instanceof Error ? error.message : "切换模型失败");
      }
    } finally {
      if (requestId === modelRequestRef.current) setSwitchingModel(false);
    }
  };

  const closeOverview = useCallback(() => {
    setOverviewOpen(false);
    try { localStorage.setItem("cca:session-overview", "0"); } catch {}
  }, []);

  const toggleOverview = () => {
    if (inlineOverviewAvailable) {
      const next = !overviewOpen;
      setOverviewOpen(next);
      try { localStorage.setItem("cca:session-overview", next ? "1" : "0"); } catch {}
    } else if (panelOpen && activePanelTab === "overview") setPanelOpen(false);
    else {
      setTabToOpen((previous) => ({ id: "overview", requestId: (previous?.requestId ?? 0) + 1 }));
      setPanelOpen(true);
    }
  };

  const jumpToTurn = useCallback((turnId: string) => {
    selectView("chat");
    setViewingSubagentId(null);
    if (activePanelTab === "overview") setPanelOpen(false);
    setRevealTurn((previous) => ({ turnId, requestId: (previous?.requestId ?? 0) + 1 }));
  }, [activePanelTab, selectView, setPanelOpen]);

  const openOverviewChanges = useCallback(() => {
    setTabToOpen((previous) => ({ id: "diff", requestId: (previous?.requestId ?? 0) + 1 }));
    setPanelOpen(true);
  }, [setPanelOpen]);

  const handleOpenImage = useCallback((image: ImagePreviewTarget) => {
    setImageToOpen({ ...image });
    setPanelOpen(true);
  }, [setPanelOpen]);

  const handleOpenHtmlRender = useCallback((target: HtmlRenderPreviewTarget) => {
    setHtmlRenderToOpen({ ...target });
    setPanelOpen(true);
  }, [setPanelOpen]);

  const handleOpenWorkspaceFile = useCallback((filePath: string, line?: number) => {
    setFileToOpen((previous) => ({
      path: filePath,
      ...(line !== undefined ? { line } : {}),
      requestId: (previous?.requestId ?? 0) + 1,
    }));
    setPanelOpen(true);
  }, [setPanelOpen]);

  const handleChatSendMessage = useCallback(
    (text: string) => (threadId ? sendMessage(threadId, text) : Promise.resolve()),
    [sendMessage, threadId],
  );

  const handleCiteSelection = useCallback(
    (citation: AssistantCitationData) => {
      if (!threadId || !canInteract) return;
      const cleaned = citation.text.trim();
      if (!cleaned) return;
      setComposerQuotes((current) => [
        ...current,
        {
          id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          messageId: citation.messageId,
          text: cleaned,
          prefix: citation.prefix,
          suffix: citation.suffix,
        },
      ]);
      window.requestAnimationFrame(() => {
        composerOverlayRef.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
      });
    },
    [canInteract, threadId],
  );

  const handleAskInSideChat = useCallback(
    (selection: AssistantSelectionPayload) => {
      if (!threadId || !canManageThread) return;
      setSideChatToOpen({
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        quoteText: selection.text,
        quotePrefix: selection.prefix,
        quoteSuffix: selection.suffix,
        sourceMessageId: selection.messageId,
        sourceThreadId: threadId,
        projectId: thread?.projectId,
        model: effectiveModel,
        agentMode,
        permissionMode,
        runtime: thread?.runtime === "dsh" ? "dsh" : "codex",
      });
      setPanelOpen(true);
    },
    [
      agentMode,
      canManageThread,
      effectiveModel,
      permissionMode,
      setPanelOpen,
      thread?.projectId,
      thread?.runtime,
      threadId,
    ],
  );

  const overviewCallbacks = useMemo(
    () => ({ onJump: jumpToTurn, onOpenChanges: openOverviewChanges }),
    [jumpToTurn, openOverviewChanges],
  );

  const onPermissionModeChange = async (mode: PermissionMode) => {
    if (!threadId || switchingPermission || switchingMode || switchingModel || running || mode === permissionMode) {
      return;
    }
    setSwitchingPermission(true);
    setModelError("");
    try {
      await setThreadPermissionMode(threadId, mode);
    } catch (error) {
      setModelError(error instanceof Error ? error.message : "切换权限模式失败");
    } finally {
      setSwitchingPermission(false);
    }
  };

  const onPermissionDecision = async (decision: "accept" | "decline") => {
    const request = pendingPermission;
    if (!threadId || !request) return;
    setModelError("");
    try {
      await respondPermission(threadId, request.requestId, decision);
    } catch (error) {
      setModelError(error instanceof Error ? error.message : "响应权限请求失败");
    }
  };

  const onAgentModeChange = async (mode: AgentMode) => {
    if (!threadId || switchingMode || switchingModel || running || mode === agentMode) {
      return false;
    }
    setSwitchingMode(true);
    setModelError("");
    try {
      await setThreadAgentMode(threadId, mode);
      return true;
    } catch (error) {
      setModelError(error instanceof Error ? error.message : "切换会话模式失败");
      return false;
    } finally {
      setSwitchingMode(false);
    }
  };

  useEffect(() => {
    modelRequestRef.current += 1;
    setSwitchingModel(false);
    setSwitchingMode(false);
    setSwitchingPermission(false);
    setModelError("");
    setViewingSubagentId(null);
    setImageToOpen(null);
    setHtmlRenderToOpen(null);
    setSideChatToOpen(null);
    setFileToOpen(null);
    setComposerQuotes([]);
    setRevealTurn(null);
    setTabToOpen(null);
    setActivePanelTab(null);
    setPanelTabCount(0);
  }, [threadId]);

  useEffect(() => {
    if (
      !shouldPromoteOverviewToInline({
        inlineOverviewAvailable,
        panelOpen,
        activePanelTab,
        panelTabCount,
      })
    ) {
      return;
    }
    setOverviewOpen(true);
    try { localStorage.setItem("cca:session-overview", "1"); } catch {}
    setPanelOpen(false);
  }, [inlineOverviewAvailable, panelOpen, activePanelTab, panelTabCount, setPanelOpen]);

  useEffect(() => {
    if (!canManageThread && panelOpen) setPanelOpen(false);
  }, [canManageThread, panelOpen, setPanelOpen]);

  useEffect(() => {
    if (!canManageThread && shareDialogOpen) setShareDialogOpen(false);
  }, [canManageThread, setShareDialogOpen, shareDialogOpen]);

  useEffect(() => {
    const element = composerOverlayRef.current;
    if (!canInteract || !element) {
      setComposerHeight(0);
      return;
    }
    const measure = () => setComposerHeight(Math.ceil(element.getBoundingClientRect().height));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [canInteract, threadId, viewingSubagentId]);

  if (!threadId) return null;

  return (
    <>
      <WorkspaceSplitLayout
        panelAvailable={canManageThread}
        panelOpen={panelOpen}
        panelPlacement={panelPlacement}
        panelKey={threadId}
        onLayoutMeasure={setLayoutSizes}
        panel={
          <RightPanel
            key={threadId}
            threadId={threadId}
            projectId={thread?.projectId}
            panelVisible={panelOpen}
            tabToOpen={tabToOpen}
            overview={overviewCallbacks}
            overviewInline={inlineOverviewAvailable}
            onActiveTabChange={(tabId, tabCount) => {
              setActivePanelTab(tabId);
              setPanelTabCount(tabCount);
            }}
            imageToOpen={imageToOpen?.threadId === threadId ? imageToOpen : null}
            htmlRenderToOpen={htmlRenderToOpen?.threadId === threadId ? htmlRenderToOpen : null}
            sideChatToOpen={sideChatToOpen?.sourceThreadId === threadId ? sideChatToOpen : null}
            fileToOpen={fileToOpen}
            onClose={() => setPanelOpen(false)}
          />
        }
      >
        <header
          className={`flex shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-3 md:h-[var(--workspace-topbar-height)] md:px-5 ${
            trajectoryRuntime || canManageThread ? "h-10" : "hidden md:flex"
          }`}
        >
          <div className="hidden min-w-0 flex-1 items-center gap-2 md:flex">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[14px] font-medium leading-5 text-foreground">{thread?.title ?? "会话"}</div>
              {project && (
                <div className="mt-0.5 flex items-center gap-1 text-[11.5px] leading-4 text-muted-foreground">
                  <FolderGit2 className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                  <span className="truncate">{project.name}</span>
                </div>
              )}
            </div>
          </div>

          {trajectoryRuntime && (
            <div
              role="tablist"
              aria-label="会话视图"
              className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-border/80 bg-muted p-0.5"
            >
              {([["chat", "对话"], ["trajectory", "轨迹"]] as const).map(([id, label]) => (
                <button
                  key={id}
                  id={`thread-${id}-tab`}
                  type="button"
                  role="tab"
                  aria-selected={view === id}
                  aria-controls="thread-view-panel"
                  className={`rounded-md px-2.5 py-1 text-xs font-medium leading-4 transition-colors ${
                    view === id
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                  onClick={() => selectView(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          {canManageThread && (
            <div className="ml-auto flex shrink-0 items-center gap-0.5 md:ml-2">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-label="打开会话概览"
                aria-expanded={overviewVisible}
                className="text-muted-foreground hover:text-foreground md:hidden"
                onClick={toggleOverview}
              >
                <ListChecks className="size-3.5" />
                概览
              </Button>
              <div className="hidden items-center gap-0.5 md:flex">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="在对话中查找"
                  title="在对话中查找 (⌘F)"
                  className="text-muted-foreground"
                  onClick={() => {
                    selectView("chat");
                    setFindTrigger((value) => value + 1);
                  }}
                >
                  <Search className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="切换会话概览"
                  title="会话概览"
                  aria-expanded={overviewVisible}
                  className={overviewVisible ? "bg-accent text-foreground" : "text-muted-foreground"}
                  onClick={toggleOverview}
                >
                  <ListChecks className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="分享会话"
                  title="分享会话"
                  className="text-muted-foreground"
                  onClick={() => setShareDialogOpen(true)}
                >
                  <Share2 className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={panelOpen ? "收起工作区面板" : "打开工作区面板"}
                  title={panelOpen ? "收起工作区面板" : "打开工作区面板"}
                  aria-controls="thread-workspace-panel"
                  aria-expanded={panelOpen}
                  className={panelOpen ? "bg-accent text-foreground" : "text-muted-foreground"}
                  onClick={() => setPanelOpen(!panelOpen)}
                >
                  <PanelRightOpen className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="互换对话区与工作区位置"
                  title={panelPlacement === "right" ? "将工作区移到左侧" : "将工作区移到右侧"}
                  className="text-muted-foreground"
                  onClick={() => setPanelPlacement(panelPlacement === "right" ? "left" : "right")}
                >
                  <ArrowLeftRight className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}
        </header>
        {archived && (
          <p className="flex items-center gap-2 border-b border-warning/30 bg-warning-surface px-4 py-2 text-xs text-foreground">
            <Archive className="h-3.5 w-3.5 shrink-0 text-warning-foreground" strokeWidth={1.75} />
            该会话已归档，仅可查看。可在「设置 → 归档对话」中恢复后继续。
          </p>
        )}
        {legacySession && (
          <p className="border-b border-border bg-muted/50 px-4 py-2 text-xs text-muted-foreground">
            旧 Copilot 会话仅保留历史浏览，请新建 Codex 或 DSH 会话继续工作。
          </p>
        )}
        <div
          id="thread-view-panel"
          role={trajectoryRuntime ? "tabpanel" : undefined}
          aria-labelledby={trajectoryRuntime ? `thread-${view}-tab` : undefined}
          className="relative min-h-0 flex-1 overflow-hidden"
        >
          <ErrorBoundary resetKey={`${threadId}:${view}`} title="会话内容渲染出错">
            {view === "trajectory" ? (
              <Suspense fallback={<div role="status" className="flex h-full items-center justify-center text-sm text-muted-foreground">正在加载轨迹…</div>}>
                <DshTrajectory key={threadId} threadId={threadId} composerHeight={canInteract ? composerHeight : 0} />
              </Suspense>
            ) : (
              <ChatView
                threadId={threadId}
                revealTurn={revealTurn}
                findTrigger={findTrigger}
                bottomInset={canInteract ? composerHeight : 0}
                selectedSubagentId={viewingSubagentId}
                onSubagentViewChange={setViewingSubagentId}
                onOpenImage={canManageThread ? handleOpenImage : undefined}
                onOpenHtmlRender={canManageThread ? handleOpenHtmlRender : undefined}
                onOpenWorkspaceFile={canManageThread ? handleOpenWorkspaceFile : undefined}
                onSendMessage={canInteract ? handleChatSendMessage : undefined}
                onCiteSelection={canInteract ? handleCiteSelection : undefined}
                onAskInSideChat={canManageThread ? handleAskInSideChat : undefined}
              />
            )}
          </ErrorBoundary>
          {canManageThread && inlineOverviewAvailable && overviewOpen && (
            <div
              data-slot="inline-session-overview"
              className="pointer-events-none absolute z-30"
              style={{ top: INLINE_OVERVIEW_INSET, bottom: INLINE_OVERVIEW_INSET, right: INLINE_OVERVIEW_INSET, width: overviewWidth ?? undefined }}
            >
              <div className="pointer-events-auto flex max-h-full min-h-0 flex-col">
                <ErrorBoundary compact resetKey={threadId} title="会话概览渲染出错">
                  <SessionOverview
                    key={threadId}
                    inline
                    threadId={threadId}
                    onClose={closeOverview}
                    onJump={jumpToTurn}
                    onOpenChanges={openOverviewChanges}
                  />
                </ErrorBoundary>
              </div>
            </div>
          )}
          {canInteract && (
            <div
              ref={composerOverlayRef}
              className="pointer-events-none absolute bottom-0 left-0 right-0 z-20 pt-2 md:right-[var(--app-scrollbar-width)]"
            >
              <div
                aria-hidden="true"
                className="absolute inset-0 bg-background [mask-image:linear-gradient(to_bottom,transparent_0,black_36px)]"
              />
              <div className="relative mx-auto w-full max-w-[var(--chat-content-max-width)] px-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-4">
                <div className="pointer-events-auto">
                  <div className={viewingSubagentId ? "hidden" : undefined}>
                    <Composer
                      key={threadId}
                      draftKey={threadComposerDraftKey(threadId)}
                      threadId={threadId}
                      projectId={thread?.projectId}
                      contextUsage={contextUsage}
                      contextBreakdownEnabled={thread?.runtime === "dsh"}
                      running={running}
                      queuedMessages={queuedMessages}
                      quotes={composerQuotes}
                      onRemoveQuote={(id) =>
                        setComposerQuotes((current) => current.filter((item) => item.id !== id))
                      }
                      onClearQuotes={() => setComposerQuotes([])}
                      attachedBanners={
                        <>
                          <ReadAloudBar />
                          {pendingPermission && (
                            <ComposerBannerAttachment variant="warning">
                              <div className="flex items-start gap-2 text-foreground">
                                <AlertCircle className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="min-w-0">
                                      <span className="text-[13px] font-medium">
                                        {thread?.runtime === "dsh" ? "DSH" : "Codex"} 请求权限
                                      </span>
                                      <span className="ms-2 text-[11px] text-warning-foreground">
                                        {pendingPermission.kind === "command"
                                          ? "执行命令"
                                          : pendingPermission.kind === "file"
                                            ? "修改工作区外的文件"
                                            : "访问额外权限"}
                                      </span>
                                    </div>
                                    <div className="flex shrink-0 items-center gap-1.5">
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="xs"
                                        onClick={() => void onPermissionDecision("decline")}
                                      >
                                        拒绝
                                      </Button>
                                      <Button
                                        type="button"
                                        size="xs"
                                        onClick={() => void onPermissionDecision("accept")}
                                      >
                                        允许
                                      </Button>
                                    </div>
                                  </div>
                                  {pendingPermission.command && (
                                    <pre className="mt-1.5 max-h-24 overflow-auto rounded-md border border-border/60 bg-background/70 px-2 py-1 font-mono text-[11px] leading-4 whitespace-pre-wrap break-all text-foreground">
                                      {pendingPermission.command}
                                    </pre>
                                  )}
                                  {pendingPermission.reason && (
                                    <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
                                      {pendingPermission.reason}
                                    </p>
                                  )}
                                </div>
                              </div>
                            </ComposerBannerAttachment>
                          )}
                        </>
                      }
                      onSend={(text, attachments, _draftAttachments, mode) =>
                        sendMessage(threadId, text, attachments, mode)
                      }
                      onSteer={(text, attachments, queueItemId) =>
                        steerMessage(threadId, { text, attachments, queueItemId })
                      }
                      onRemoveQueued={(itemId) => removeQueuedMessage(threadId, itemId)}
                      onInterrupt={() => interrupt(threadId)}
                      onCompact={() => compactContext(threadId)}
                      footerError={canManageThread ? modelError : undefined}
                      statusBar={
                        showRuntimeStats ? (
                          <RuntimeStatsBar
                            stats={runtimeStats}
                            contextUsage={contextUsage}
                          />
                        ) : undefined
                      }
                      leadingControls={canManageThread && permissionMode !== "full" ? (
                        <ComposerPermissionPicker
                          value={permissionMode}
                          onChange={onPermissionModeChange}
                          runtime={thread?.runtime}
                          disabled={running || switchingMode || switchingModel}
                          updating={switchingPermission}
                        />
                      ) : undefined}
                      footerControls={canManageThread ? (
                        <ComposerModelPicker
                          value={effectiveModel}
                          onChange={(ref) => void onModelChange(ref)}
                          runtime={thread?.runtime === "dsh" ? "dsh" : "codex"}
                          runtimeLocked
                          showRuntimeRail
                          onSwitchRuntimeNewChat={(nextRuntime) => navigate(`/?runtime=${nextRuntime}`)}
                          disabled={running || switchingMode || switchingPermission}
                          updating={switchingModel}
                          lockedProviderId={modelProviderId}
                          agentMode={agentMode}
                          onAgentModeChange={onAgentModeChange}
                          permissionMode={permissionMode}
                          onPermissionModeChange={onPermissionModeChange}
                        />
                      ) : undefined}
                      contextStrip={
                        <ComposerContextStrip
                          projectId={thread?.projectId}
                          projectName={project?.name}
                          runtime={thread?.runtime === "dsh" ? "dsh" : "codex"}
                          onOpenFiles={
                            canManageThread
                              ? () => {
                                  setTabToOpen((previous) => ({
                                    id: "files",
                                    requestId: (previous?.requestId ?? 0) + 1,
                                  }));
                                  setPanelOpen(true);
                                }
                              : undefined
                          }
                          onOpenDiff={canManageThread ? openOverviewChanges : undefined}
                          trailing={
                            <ContextUsageIndicator
                              usage={contextUsage ?? null}
                              interactive={thread?.runtime === "dsh"}
                            />
                          }
                        />
                      }
                    />
                  </div>
                  {viewingSubagentId && (
                    <div className="flex min-h-12 items-center justify-between gap-3 rounded-[16px] border-[0.5px] border-line-3 bg-elevated px-4 py-2 text-[13px] leading-5 text-label-2">
                      <span className="min-w-0">子代理详情为只读</span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="shrink-0"
                        onClick={() => setViewingSubagentId(null)}
                      >
                        <ArrowLeft className="h-3.5 w-3.5" />
                        返回主会话
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </WorkspaceSplitLayout>

      {thread && canManageThread && (
        <ThreadShareDialog
          threadId={thread.id}
          threadTitle={thread.title}
          open={shareDialogOpen}
          onOpenChange={setShareDialogOpen}
        />
      )}
    </>
  );
}
