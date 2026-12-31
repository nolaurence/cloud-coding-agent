import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  Copy,
  ExternalLink,
  FileDiff,
  FolderTree,
  Gauge,
  Globe2,
  Image as ImageIcon,
  LayoutGrid,
  ListChecks,
  Loader2,
  MessagesSquare,
  PanelRightClose,
  Plus,
  RefreshCw,
  SquareTerminal,
  X,
} from "lucide-react";
import { DropdownMenu } from "radix-ui";
import type { ProjectFileContent } from "@cca/protocol";
import { fetchBrowserStatus, issueBrowserTicket, request } from "../lib/client";
import { useApp, useThreadSelector } from "../lib/store";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import "./workspace/workspace.css";
import type { ImagePreviewTarget } from "../lib/imagePreview";
import { HtmlRenderPanel, type HtmlRenderPreviewTarget } from "./HtmlRenderFrame";
import { ErrorBoundary } from "./ErrorBoundary";
import { SessionOverview } from "./SessionOverview";
import { SideChatPane, type SideChatLaunchRequest } from "./chat/SideChatPane";

const FilesPanel = lazy(() =>
  import("./workspace/FilesPanel").then((m) => ({ default: m.FilesPanel })),
);
const GitPanel = lazy(() =>
  import("./workspace/GitPanel").then((m) => ({ default: m.GitPanel })),
);
const TerminalPanel = lazy(() =>
  import("./workspace/TerminalPanel").then((m) => ({ default: m.TerminalPanel })),
);
const ImagePreviewPanel = lazy(() =>
  import("./ImagePreviewPanel").then((m) => ({ default: m.ImagePreviewPanel })),
);

type StaticPanelTab = "overview" | "browser" | "terminal" | "files" | "diff" | "context";

type PanelTab =
  | { id: StaticPanelTab; kind: "static"; label: string; icon: typeof Globe2 }
  | { id: string; kind: "image"; label: string; icon: typeof Globe2; image: ImagePreviewTarget }
  | { id: string; kind: "html-render"; label: string; icon: typeof Globe2; target: HtmlRenderPreviewTarget }
  | { id: string; kind: "side-chat"; label: string; icon: typeof Globe2; request: SideChatLaunchRequest };

const panelOptions: {
  id: StaticPanelTab;
  label: string;
  description: string;
  icon: typeof Globe2;
}[] = [
  { id: "overview", label: "会话概览", description: "查看当前目标、结论、任务进度与资源用量。", icon: ListChecks },
  { id: "browser", label: "浏览器", description: "查看 Agent 操作的浏览器。", icon: Globe2 },
  { id: "terminal", label: "终端", description: "在此工作区运行 Shell。", icon: SquareTerminal },
  { id: "files", label: "文件", description: "浏览和编辑工作区文件，支持图片与 Office 文档预览。", icon: FolderTree },
  { id: "diff", label: "差异", description: "检查并提交代码更改。", icon: FileDiff },
  { id: "context", label: "上下文", description: "查看会话消息与工具统计。", icon: Gauge },
];

function PanelLoading() {
  return (
    <div role="status" className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" />
      正在加载面板…
    </div>
  );
}

export interface WorkspaceFileTarget {
  path: string;
  line?: number;
  requestId: number;
}

function candidateWorkspacePaths(rawPath: string): string[] {
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
  const candidates: string[] = [];
  const push = (value: string) => {
    const clean = value.replace(/^\/+/, "").trim();
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  };
  if (normalized) {
    push(normalized);
    // 剥离常见的容器/工作区前缀，例如 /workspace/<project>/src/a.ts 或 /app/...
    const workspaceMatch = /^\/?(?:workspace|workspaces|repo|app)\/[^/]+\/(.+)$/i.exec(normalized);
    if (workspaceMatch?.[1]) push(workspaceMatch[1]);
    const singlePrefix = /^\/?(?:workspace|workspaces|repo|app)\/(.+)$/i.exec(normalized);
    if (singlePrefix?.[1]) push(singlePrefix[1]);
  }
  return candidates;
}

function LinkedFileViewer({
  projectId,
  target,
  onDismiss,
  children,
}: {
  projectId: string;
  target: WorkspaceFileTarget;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const [content, setContent] = useState<ProjectFileContent | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const activeLineRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    setContent(null);
    const candidates = candidateWorkspacePaths(target.path);
    void (async () => {
      for (const candidate of candidates) {
        try {
          const loaded = await request<ProjectFileContent>({
            type: "project.file.read",
            projectId,
            path: candidate,
          });
          if (!cancelled) {
            setContent(loaded);
            setLoading(false);
          }
          return;
        } catch {
          // try next candidate
        }
      }
      if (!cancelled) {
        setError(`未在当前工作区找到「${target.path}」，可在文件树中搜索查看。`);
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, target.path, target.requestId]);

  useEffect(() => {
    if (!loading && content && target.line && activeLineRef.current) {
      activeLineRef.current.scrollIntoView({ block: "center" });
    }
  }, [content, loading, target.line]);

  const copyPath = () => {
    const label = target.line ? `${target.path}:${target.line}` : target.path;
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(label).then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      }).catch(() => {});
    }
  };

  if (loading) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-background">
        <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-2">
          <Button type="button" variant="ghost" size="icon-xs" aria-label="返回文件树" title="返回文件树" onClick={onDismiss}>
            <ArrowLeft className="size-3.5" />
          </Button>
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{target.path}</span>
        </div>
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          正在打开文件…
        </div>
      </div>
    );
  }

  if (error || !content) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-background">
        <div className="flex shrink-0 items-start gap-2 border-b border-border bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-warning-foreground" />
          <span className="min-w-0 flex-1 break-all">{error || `无法打开 ${target.path}`}</span>
          <button
            type="button"
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-foreground hover:bg-accent"
            onClick={copyPath}
          >
            {copied ? <Check className="size-3 text-success-foreground" /> : <Copy className="size-3" />}
            {copied ? "已复制" : "复制路径"}
          </button>
          <button
            type="button"
            aria-label="关闭提示"
            className="shrink-0 rounded p-0.5 hover:bg-accent hover:text-foreground"
            onClick={onDismiss}
          >
            <X className="size-3.5" />
          </button>
        </div>
        <div className="min-h-0 flex-1">{children}</div>
      </div>
    );
  }

  const lines = content.content.split("\n");
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border px-2">
        <Button type="button" variant="ghost" size="icon-xs" aria-label="返回文件树" title="返回文件树" onClick={onDismiss}>
          <ArrowLeft className="size-3.5" />
        </Button>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground" title={content.path}>
          {content.path}
          {target.line ? `:${target.line}` : ""}
        </span>
        <Button type="button" variant="ghost" size="icon-xs" aria-label="复制文件路径" title="复制路径" onClick={copyPath}>
          {copied ? <Check className="size-3.5 text-success-foreground" /> : <Copy className="size-3.5" />}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto bg-code px-3 py-2 font-mono text-xs leading-5">
        {lines.map((lineText, idx) => {
          const lineNo = idx + 1;
          const highlighted = target.line === lineNo;
          return (
            <div
              key={lineNo}
              ref={highlighted ? activeLineRef : undefined}
              className={`flex min-w-0 rounded-sm px-1 ${highlighted ? "bg-update-surface text-foreground" : ""}`}
            >
              <span className="w-10 shrink-0 select-none pr-3 text-right text-[11px] tabular-nums text-muted-foreground/70">
                {lineNo}
              </span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-foreground">
                {lineText || " "}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function RightPanel({
  threadId,
  projectId,
  hasSession = true,
  onClose,
  panelVisible,
  imageToOpen,
  htmlRenderToOpen,
  sideChatToOpen,
  fileToOpen,
  tabToOpen,
  overview,
  overviewInline = false,
  canInlineOverview = false,
  onActiveTabChange,
}: {
  threadId: string;
  projectId?: string;
  hasSession?: boolean;
  onClose: () => void;
  panelVisible: boolean;
  imageToOpen?: ImagePreviewTarget | null;
  htmlRenderToOpen?: HtmlRenderPreviewTarget | null;
  sideChatToOpen?: SideChatLaunchRequest | null;
  fileToOpen?: WorkspaceFileTarget | null;
  tabToOpen?: { id: "diff" | "overview" | "files"; requestId: number } | null;
  overview?: { onJump: (turnId: string) => void; onOpenChanges: () => void };
  overviewInline?: boolean;
  canInlineOverview?: boolean;
  onActiveTabChange?: (tabId: string | null, openTabCount: number) => void;
}) {
  const [openTabs, setOpenTabs] = useState<PanelTab[]>([]);
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const [linkedFile, setLinkedFile] = useState<WorkspaceFileTarget | null>(null);
  const [sideChatThreadIds, setSideChatThreadIds] = useState<Record<string, string>>({});
  const thread = useApp((state) => state.threads.find((candidate) => candidate.id === threadId));
  const ownsProject = useApp((state) => Boolean(projectId && state.projects.some((candidate) => candidate.id === projectId)));
  const draftOwner = useApp((state) => state.user?.username ?? "anonymous");
  const canManageWorkspace = thread ? thread.access === "owner" : ownsProject;
  const overviewInTab = Boolean(overview) && !overviewInline;
  const options = panelOptions.filter((option) => option.id !== "overview" || overviewInTab);
  const visibleTabs = openTabs.filter((tab) => (tab.id !== "overview" || overviewInTab) && (hasSession || tab.id !== "browser"));
  const hasNonOverviewTab = openTabs.some((tab) => tab.id !== "overview");
  const resolvedActiveTab = visibleTabs.some((tab) => tab.id === activeTab)
    ? activeTab
    : (visibleTabs[0]?.id ?? null);

  const openTab = useCallback((tabId: StaticPanelTab) => {
    if (!hasSession && tabId === "browser") return;
    const option = panelOptions.find((candidate) => candidate.id === tabId);
    if (!option) return;
    setOpenTabs((current) => current.some((tab) => tab.id === tabId)
      ? current
      : [...current, { id: option.id, kind: "static", label: option.label, icon: option.icon }]);
    setActiveTab(tabId);
  }, [hasSession]);

  useEffect(() => {
    if (!imageToOpen) return;
    const tabId = `image:${imageToOpen.threadId}:${imageToOpen.id}`;
    setOpenTabs((current) => {
      const existing = current.find((tab) => tab.id === tabId);
      if (existing?.kind === "image") {
        if (existing.label === imageToOpen.displayName) return current;
        return current.map((tab) => tab.id === tabId
          ? { ...tab, label: imageToOpen.displayName, image: imageToOpen }
          : tab);
      }
      return [...current, {
        id: tabId,
        kind: "image",
        label: imageToOpen.displayName,
        icon: ImageIcon,
        image: imageToOpen,
      }];
    });
    setActiveTab(tabId);
  }, [imageToOpen]);

  useEffect(() => {
    if (!htmlRenderToOpen) return;
    const tabId = `html-render:${htmlRenderToOpen.threadId}:${htmlRenderToOpen.htmlRender.id}`;
    setOpenTabs((current) => {
      const existing = current.find((tab) => tab.id === tabId);
      if (existing?.kind === "html-render") {
        if (existing.label === htmlRenderToOpen.htmlRender.title) return current;
        return current.map((tab) => tab.id === tabId
          ? { ...tab, label: htmlRenderToOpen.htmlRender.title, target: htmlRenderToOpen }
          : tab);
      }
      return [...current, {
        id: tabId,
        kind: "html-render",
        label: htmlRenderToOpen.htmlRender.title,
        icon: LayoutGrid,
        target: htmlRenderToOpen,
      }];
    });
    setActiveTab(tabId);
  }, [htmlRenderToOpen]);

  useEffect(() => {
    if (!sideChatToOpen) return;
    const tabId = `side-chat:${sideChatToOpen.id}`;
    const snippet = sideChatToOpen.quoteText.trim().replace(/\s+/g, " ").slice(0, 14);
    const label = snippet ? `侧边 · ${snippet}${sideChatToOpen.quoteText.trim().length > 14 ? "…" : ""}` : "侧边对话";
    setOpenTabs((current) =>
      current.some((tab) => tab.id === tabId)
        ? current
        : [
            ...current,
            {
              id: tabId,
              kind: "side-chat",
              label,
              icon: MessagesSquare,
              request: sideChatToOpen,
            },
          ],
    );
    setActiveTab(tabId);
  }, [sideChatToOpen]);

  const closeTab = (tabId: string) => {
    const index = visibleTabs.findIndex((tab) => tab.id === tabId);
    if (index < 0) return;
    const next = openTabs.filter((tab) => tab.id !== tabId);
    setOpenTabs(next);
    const remaining = next.filter((tab) => tab.id !== "overview" || overviewInTab);
    if (resolvedActiveTab === tabId) setActiveTab(remaining[index]?.id ?? remaining[index - 1]?.id ?? null);
  };

  useEffect(() => {
    if (tabToOpen) openTab(tabToOpen.id);
  }, [openTab, tabToOpen]);

  useEffect(() => {
    if (!fileToOpen) return;
    setLinkedFile(fileToOpen);
    openTab("files");
  }, [fileToOpen, openTab]);

  useEffect(() => {
    if (!overviewInTab) return;
    if (canInlineOverview && !hasNonOverviewTab) return;
    const option = panelOptions.find((candidate) => candidate.id === "overview")!;
    setOpenTabs((current) => current.some((tab) => tab.id === "overview")
      ? current
      : [{ id: option.id, kind: "static", label: option.label, icon: option.icon }, ...current]);
    setActiveTab((current) => current ?? "overview");
  }, [overviewInTab, canInlineOverview, hasNonOverviewTab]);

  useEffect(() => {
    if (!panelVisible && !overviewInTab && activeTab === "overview") {
      setActiveTab(openTabs.find((tab) => tab.id !== "overview")?.id ?? null);
    }
  }, [panelVisible, overviewInTab, activeTab, openTabs]);

  useEffect(() => {
    onActiveTabChange?.(resolvedActiveTab, visibleTabs.length);
  }, [resolvedActiveTab, visibleTabs.length, onActiveTabChange]);

  const renderPanel = (tab: PanelTab) => {
    if (tab.kind === "image") return <ImagePreviewPanel image={tab.image} />;
    if (tab.kind === "html-render") return <HtmlRenderPanel target={tab.target} />;
    if (tab.kind === "side-chat") {
      return (
        <SideChatPane
          request={tab.request}
          threadId={sideChatThreadIds[tab.request.id] ?? null}
          onThreadCreated={(createdThreadId) =>
            setSideChatThreadIds((current) => ({ ...current, [tab.request.id]: createdThreadId }))
          }
        />
      );
    }
    switch (tab.id) {
      case "overview":
        return panelVisible && resolvedActiveTab === "overview" && overview
          ? <SessionOverview threadId={threadId} onJump={overview.onJump} onOpenChanges={overview.onOpenChanges} />
          : null;
      case "browser":
        return <BrowserPanel threadId={threadId} hasSession={hasSession} />;
      case "terminal":
        return <TerminalPanel threadId={threadId} projectId={projectId} />;
      case "files":
        if (!projectId) return <Empty text="项目不存在" />;
        {
          const filesTree = (
            <FilesPanel
              projectId={projectId}
              threadId={threadId}
              draftOwner={draftOwner}
              editable={canManageWorkspace}
            />
          );
          return linkedFile ? (
            <LinkedFileViewer
              projectId={projectId}
              target={linkedFile}
              onDismiss={() => setLinkedFile(null)}
            >
              {filesTree}
            </LinkedFileViewer>
          ) : filesTree;
        }
      case "diff":
        return projectId ? (
          <GitPanel
            projectId={projectId}
            threadId={threadId}
            editable={canManageWorkspace}
          />
        ) : <Empty text="项目不存在" />;
      case "context":
        return <ContextPanel threadId={threadId} />;
    }
  };

  return (
    <Tabs
      value={resolvedActiveTab ?? ""}
      onValueChange={setActiveTab}
      className="flex h-full min-h-0 w-full flex-col gap-0 bg-background pb-[env(safe-area-inset-bottom)] lg:pb-0"
    >
      <div className="flex min-h-[calc(var(--workspace-topbar-height)+env(safe-area-inset-top))] shrink-0 items-center gap-1 border-b border-border pt-[env(safe-area-inset-top)] pl-[max(0.5rem,env(safe-area-inset-left))] pr-[max(0.625rem,env(safe-area-inset-right))] lg:h-[var(--workspace-topbar-height)] lg:min-h-[var(--workspace-topbar-height)] lg:pt-0 lg:pl-2 lg:pr-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          <TabsList variant="line" className="h-full min-w-0 max-w-[calc(100%_-_1.75rem)] flex-none justify-start gap-1 overflow-x-auto overflow-y-hidden rounded-none bg-transparent p-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {visibleTabs.map((item) => {
              const selected = resolvedActiveTab === item.id;
              return (
                <div
                  key={item.id}
                  data-active-tab={selected}
                  className={`group/tab flex h-7 max-w-36 shrink-0 items-center gap-0.5 rounded-md pl-1.5 pr-2 text-xs transition-colors lg:h-6 ${selected ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"}`}
                >
                  <button
                    type="button"
                    className="group/close relative flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 lg:size-4"
                    aria-label={`关闭${item.label}标签`}
                    title={`关闭${item.label}`}
                    onClick={() => closeTab(item.id)}
                  >
                    <span className={`relative flex size-3 items-center justify-center group-hover/tab:hidden group-focus-visible/close:hidden ${selected ? "[@media(pointer:coarse)]:hidden" : ""}`}>
                      <item.icon className="size-3 shrink-0" />
                    </span>
                    <X className={`hidden size-3 group-hover/tab:block group-focus-visible/close:block ${selected ? "[@media(pointer:coarse)]:block" : ""}`} />
                  </button>
                  <TabsTrigger
                    value={item.id}
                    aria-label={item.label}
                    title={item.label}
                    className="h-7 min-w-0 flex-none cursor-pointer justify-start rounded-none border-0 bg-transparent px-0.5 text-xs font-normal text-inherit shadow-none after:hidden hover:text-inherit data-active:bg-transparent data-active:text-inherit lg:h-6 dark:text-inherit dark:hover:text-inherit dark:data-active:bg-transparent"
                  >
                    <span className="max-w-28 truncate">{item.label}</span>
                  </TabsTrigger>
                </div>
              );
            })}
          </TabsList>
          <PanelPicker openTabs={visibleTabs} options={options} hasSession={hasSession} onSelect={openTab} />
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="size-8 shrink-0 text-muted-foreground hover:text-foreground lg:size-6"
          aria-label="关闭面板"
          title="关闭面板"
          onClick={onClose}
        >
          <PanelRightClose className="size-4 lg:size-3.5" />
        </Button>
      </div>
      <div className="min-h-0 flex-1">
        {visibleTabs.length === 0 ? (
          <PanelEmptyState options={options} hasSession={hasSession} onSelect={openTab} />
        ) : visibleTabs.map((tab) => (
          <TabsContent
            key={tab.id}
            value={tab.id}
            forceMount
            className="h-full data-[state=inactive]:hidden"
          >
            <ErrorBoundary
              compact
              resetKey={`${threadId}:${tab.id}`}
              title={`「${tab.label}」面板渲染失败`}
            >
              <Suspense fallback={<PanelLoading />}>
                {renderPanel(tab)}
              </Suspense>
            </ErrorBoundary>
          </TabsContent>
        ))}
      </div>
    </Tabs>
  );
}

function PanelPicker({
  openTabs,
  options,
  hasSession,
  onSelect,
}: {
  openTabs: PanelTab[];
  options: typeof panelOptions;
  hasSession: boolean;
  onSelect: (tab: StaticPanelTab) => void;
}) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0 text-muted-foreground hover:text-foreground"
          aria-label="添加面板"
          title="添加面板"
        >
          <Plus className="size-3.5" />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          sideOffset={6}
          align="start"
          className="z-50 min-w-48 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg outline-none"
        >
          {options.map((item) => {
            const disabled = !hasSession && item.id === "browser";
            return (
              <DropdownMenu.Item
                key={item.id}
                disabled={disabled}
                title={disabled ? "发送首条消息启动会话后可用" : item.description}
                className="flex h-7 cursor-default select-none items-center gap-2 rounded-md px-2 text-xs outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
                onSelect={() => { if (!disabled) onSelect(item.id); }}
              >
                <item.icon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="flex-1">{item.label}</span>
                {disabled ? (
                  <span className="text-[10px] text-muted-foreground">启动会话后可用</span>
                ) : openTabs.some((tab) => tab.id === item.id) ? (
                  <span className="text-[10px] text-muted-foreground">已打开</span>
                ) : null}
              </DropdownMenu.Item>
            );
          })}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function PanelEmptyState({
  options,
  hasSession,
  onSelect,
}: {
  options: typeof panelOptions;
  hasSession: boolean;
  onSelect: (tab: StaticPanelTab) => void;
}) {
  return (
    <div className="flex h-full min-h-0 items-center justify-center overflow-y-auto px-6 pb-[var(--workspace-topbar-height)]">
      <div className="w-full max-w-xs py-6">
        <h2 className="mb-3 text-center text-sm font-medium text-foreground">打开面板</h2>
        <div className="flex flex-col gap-0.5">
          {options.map((item) => {
            const disabled = !hasSession && item.id === "browser";
            return (
              <button
                key={item.id}
                type="button"
                disabled={disabled}
                title={disabled ? "发送首条消息启动会话后可用" : item.description}
                className="group flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[var(--control-radius)] px-2.5 text-left text-sm text-foreground transition-colors hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent"
                onClick={() => { if (!disabled) onSelect(item.id); }}
              >
                <item.icon className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:group-enabled:text-foreground" />
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {disabled && (
                  <span className="shrink-0 text-[11px] text-muted-foreground">发送首条消息启动会话后可用</span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">{text}</div>;
}

const BROWSER_START_TIMEOUT_MS = 20_000;

function BrowserPanel({ threadId, hasSession = true }: { threadId: string; hasSession?: boolean }) {
  const connected = useApp((s) => s.connected);
  const [reloadKey, setReloadKey] = useState(0);
  const [browser, setBrowser] = useState<{ ready: boolean; ticket?: string; error?: string } | null>(null);
  useEffect(() => {
    if (!hasSession || !connected) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = Date.now();
    let forceRetry = reloadKey > 0;
    const load = async () => {
      try {
        const shouldRetry = forceRetry;
        forceRetry = false;
        const data = await fetchBrowserStatus(threadId, controller.signal, shouldRetry);
        if (data.enabled === false) {
          setBrowser({ ready: false, error: "当前环境未启用 Agent 浏览器" });
          return;
        }
        if (data.ready) {
          const access = await issueBrowserTicket(threadId, controller.signal);
          setBrowser({ ready: true, ...access });
          return;
        }
        if (data.error) {
          setBrowser({ ready: false, error: data.error });
          return;
        }
        if (Date.now() - startedAt >= BROWSER_START_TIMEOUT_MS) {
          setBrowser({ ready: false, error: "浏览器启动超时，请点击重新连接或检查运行环境依赖" });
          return;
        }
        setBrowser({ ready: false });
        timer = setTimeout(() => void load(), 1_000);
      } catch (error) {
        if (!controller.signal.aborted) {
          setBrowser({ ready: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
    };
    setBrowser(null);
    void load();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [connected, hasSession, reloadKey, threadId]);

  if (!hasSession) {
    return <Empty text="发送首条消息启动会话后可用" />;
  }

  const openInNewWindow = () => {
    const popup = window.open("about:blank", "_blank", "noopener,noreferrer");
    if (!popup) {
      setBrowser((current) => ({ ready: false, error: current?.error || "浏览器阻止了新窗口" }));
      return;
    }
    void issueBrowserTicket(threadId).then((access) => {
      popup.location.href = browserUrl(access.ticket);
    }).catch((error) => {
      popup.close();
      setBrowser({ ready: false, error: error instanceof Error ? error.message : String(error) });
    });
  };
  const url = browser?.ticket ? browserUrl(browser.ticket) : "";
  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-2">
        <div className="min-w-0 flex-1 truncate px-1 text-xs text-muted-foreground">Agent 浏览器</div>
        <Button type="button" variant="ghost" size="icon-xs" onClick={() => setReloadKey((value) => value + 1)} aria-label="重新连接" title="重新连接">
          <RefreshCw className="size-3.5" />
        </Button>
        <Button type="button" variant="ghost" size="icon-xs" disabled={!browser?.ready} onClick={openInNewWindow} aria-label="在新窗口打开" title="在新窗口打开">
          <ExternalLink className="size-3.5" />
        </Button>
      </div>
      {browser?.ready && url ? (
        <iframe key={reloadKey} src={url} title="Agent 浏览器" className="min-h-0 flex-1 bg-black" allow="clipboard-read; clipboard-write" />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-xs text-muted-foreground">
          {!browser?.error && <Loader2 className="size-4 animate-spin text-muted-foreground" />}
          <span className="max-w-xs break-words">{browser?.error || "浏览器正在启动…"}</span>
          {browser?.error && (
            <Button type="button" variant="outline" size="sm" onClick={() => setReloadKey((value) => value + 1)}>
              <RefreshCw className="size-3.5" />
              重新连接
            </Button>
          )}
        </div>
      )}
      <div className="border-t border-border px-3 py-1.5 text-[11px] text-muted-foreground">
        这里显示 Agent 通过 browser_use 操作的同一个 Chromium 会话。
      </div>
    </div>
  );
}

function browserUrl(ticket: string) {
  return `/novnc/vnc.html?${new URLSearchParams({
    autoconnect: "true",
    resize: "scale",
    reconnect: "false",
    path: `browser-vnc?ticket=${encodeURIComponent(ticket)}`,
  }).toString()}`;
}

function ContextPanel({ threadId }: { threadId: string }) {
  const messages = useThreadSelector(threadId, (s) => s.messages);
  const activitiesCount = useThreadSelector(threadId, (s) => s.activities.length);
  const running = useThreadSelector(threadId, (s) => s.running);
  const characters = useMemo(
    () => messages.reduce((sum, message) => sum + message.text.length + (message.reasoning?.length ?? 0), 0),
    [messages],
  );
  return (
    <div className="space-y-3 overflow-auto p-3 text-sm">
      <h3 className="text-xs font-medium text-foreground">会话上下文</h3>
      <div className="grid grid-cols-2 gap-2">
        {[
          ["消息", messages.length],
          ["工具调用", activitiesCount],
          ["字符数", characters],
          ["状态", running ? "运行中" : "空闲"],
        ].map(([label, value]) => (
          <div key={label} className="rounded-lg border border-border bg-card/50 p-3">
            <div className="text-[11px] text-muted-foreground">{label}</div>
            <div className="mt-1 text-sm font-medium tabular-nums text-foreground">{value}</div>
          </div>
        ))}
      </div>
      <div className="text-xs leading-5 text-muted-foreground">
        字符数是当前可见历史的近似统计，不代表模型精确 token 用量。
      </div>
    </div>
  );
}
