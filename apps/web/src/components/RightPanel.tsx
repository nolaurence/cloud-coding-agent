import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import {
  ExternalLink,
  FileDiff,
  FileSpreadsheet,
  FileText,
  FolderTree,
  Gauge,
  Globe2,
  Image as ImageIcon,
  LayoutGrid,
  ListChecks,
  Loader2,
  PanelRightClose,
  Plus,
  Presentation,
  RefreshCw,
  SquareTerminal,
  X,
} from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { fetchBrowserStatus, issueBrowserTicket } from "../lib/client";
import { useApp, useThreadSelector } from "../lib/store";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import "./workspace/workspace.css";
import type { ImagePreviewTarget } from "../lib/imagePreview";
import { HtmlRenderPanel, type HtmlRenderPreviewTarget } from "./HtmlRenderFrame";
import { ErrorBoundary } from "./ErrorBoundary";
import { SessionOverview } from "./SessionOverview";

const FilesPanel = lazy(() =>
  import("./workspace/FilesPanel").then((m) => ({ default: m.FilesPanel })),
);
const GitPanel = lazy(() =>
  import("./workspace/GitPanel").then((m) => ({ default: m.GitPanel })),
);
const TerminalPanel = lazy(() =>
  import("./workspace/TerminalPanel").then((m) => ({ default: m.TerminalPanel })),
);
const DocumentPanel = lazy(() =>
  import("./workspace/DocumentPanel").then((m) => ({ default: m.DocumentPanel })),
);
const ImagePreviewPanel = lazy(() =>
  import("./ImagePreviewPanel").then((m) => ({ default: m.ImagePreviewPanel })),
);

type StaticPanelTab = "overview" | "browser" | "terminal" | "files" | "diff" | "context" | "word" | "excel" | "powerpoint";

type PanelTab =
  | { id: StaticPanelTab; kind: "static"; label: string; icon: typeof Globe2 }
  | { id: string; kind: "image"; label: string; icon: typeof Globe2; image: ImagePreviewTarget }
  | { id: string; kind: "html-render"; label: string; icon: typeof Globe2; target: HtmlRenderPreviewTarget };

const panelOptions: {
  id: StaticPanelTab;
  label: string;
  description: string;
  icon: typeof Globe2;
}[] = [
  { id: "overview", label: "会话概览", description: "查看当前目标、结论、任务进度与资源用量。", icon: ListChecks },
  { id: "browser", label: "浏览器", description: "查看 Agent 操作的浏览器。", icon: Globe2 },
  { id: "terminal", label: "终端", description: "在此工作区运行 Shell。", icon: SquareTerminal },
  { id: "files", label: "文件", description: "浏览和编辑工作区文件。", icon: FolderTree },
  { id: "diff", label: "差异", description: "检查并提交代码更改。", icon: FileDiff },
  { id: "context", label: "上下文", description: "查看会话消息与工具统计。", icon: Gauge },
  { id: "word", label: "Word", description: "预览 DOCX 文档。", icon: FileText },
  { id: "excel", label: "Excel", description: "预览 XLSX 工作簿。", icon: FileSpreadsheet },
  { id: "powerpoint", label: "PowerPoint", description: "预览 PPTX 演示文稿。", icon: Presentation },
];

function PanelLoading() {
  return (
    <div role="status" className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" />
      正在加载面板…
    </div>
  );
}

export function RightPanel({
  threadId,
  projectId,
  onClose,
  panelVisible,
  imageToOpen,
  htmlRenderToOpen,
  tabToOpen,
  overview,
  overviewInline = false,
  onActiveTabChange,
}: {
  threadId: string;
  projectId?: string;
  onClose: () => void;
  panelVisible: boolean;
  imageToOpen?: ImagePreviewTarget | null;
  htmlRenderToOpen?: HtmlRenderPreviewTarget | null;
  tabToOpen?: { id: "diff" | "overview"; requestId: number } | null;
  overview?: { onJump: (turnId: string) => void; onOpenChanges: () => void };
  overviewInline?: boolean;
  onActiveTabChange?: (tabId: string | null) => void;
}) {
  const [openTabs, setOpenTabs] = useState<PanelTab[]>([]);
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const thread = useApp((state) => state.threads.find((candidate) => candidate.id === threadId));
  const ownsProject = useApp((state) => Boolean(projectId && state.projects.some((candidate) => candidate.id === projectId)));
  const draftOwner = useApp((state) => state.user?.username ?? "anonymous");
  const canManageWorkspace = thread ? thread.access === "owner" : ownsProject;
  const overviewInTab = Boolean(overview) && !overviewInline;
  const options = panelOptions.filter((option) => option.id !== "overview" || overviewInTab);
  const visibleTabs = openTabs.filter((tab) => tab.id !== "overview" || overviewInTab);

  const openTab = useCallback((tabId: StaticPanelTab) => {
    const option = panelOptions.find((candidate) => candidate.id === tabId);
    if (!option) return;
    setOpenTabs((current) => current.some((tab) => tab.id === tabId)
      ? current
      : [...current, { id: option.id, kind: "static", label: option.label, icon: option.icon }]);
    setActiveTab(tabId);
  }, []);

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

  const closeTab = (tabId: string) => {
    const index = visibleTabs.findIndex((tab) => tab.id === tabId);
    if (index < 0) return;
    const next = openTabs.filter((tab) => tab.id !== tabId);
    setOpenTabs(next);
    const remaining = next.filter((tab) => tab.id !== "overview" || overviewInTab);
    if (activeTab === tabId) setActiveTab(remaining[index]?.id ?? remaining[index - 1]?.id ?? null);
  };

  useEffect(() => {
    if (tabToOpen) openTab(tabToOpen.id);
  }, [openTab, tabToOpen]);

  useEffect(() => {
    if (!overviewInTab) return;
    const option = panelOptions.find((candidate) => candidate.id === "overview")!;
    setOpenTabs((current) => current.some((tab) => tab.id === "overview")
      ? current
      : [{ id: option.id, kind: "static", label: option.label, icon: option.icon }, ...current]);
  }, [overviewInTab]);

  useEffect(() => {
    if (!panelVisible && !overviewInTab && activeTab === "overview") {
      setActiveTab(openTabs.find((tab) => tab.id !== "overview")?.id ?? null);
    }
  }, [panelVisible, overviewInTab, activeTab, openTabs]);

  useEffect(() => {
    onActiveTabChange?.(activeTab);
  }, [activeTab, onActiveTabChange]);

  const renderPanel = (tab: PanelTab) => {
    if (tab.kind === "image") return <ImagePreviewPanel image={tab.image} />;
    if (tab.kind === "html-render") return <HtmlRenderPanel target={tab.target} />;
    switch (tab.id) {
      case "overview":
        return panelVisible && activeTab === "overview" && overview
          ? <SessionOverview threadId={threadId} onJump={overview.onJump} onOpenChanges={overview.onOpenChanges} />
          : null;
      case "browser":
        return <BrowserPanel threadId={threadId} />;
      case "terminal":
        return <TerminalPanel threadId={threadId} projectId={projectId} />;
      case "files":
        return projectId ? (
          <FilesPanel
            projectId={projectId}
            threadId={threadId}
            draftOwner={draftOwner}
            editable={canManageWorkspace}
          />
        ) : <Empty text="项目不存在" />;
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
      case "word":
        return projectId ? <DocumentPanel projectId={projectId} kind="word" /> : <Empty text="项目不存在" />;
      case "excel":
        return projectId ? <DocumentPanel projectId={projectId} kind="excel" /> : <Empty text="项目不存在" />;
      case "powerpoint":
        return projectId ? <DocumentPanel projectId={projectId} kind="powerpoint" /> : <Empty text="项目不存在" />;
    }
  };

  return (
    <Tabs
      value={activeTab ?? ""}
      onValueChange={setActiveTab}
      className="flex h-full min-h-0 w-full flex-col gap-0 bg-background"
    >
      <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border px-2">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          <TabsList variant="line" className="h-10 min-w-0 max-w-[calc(100%_-_2rem)] flex-none justify-start gap-1 overflow-x-auto overflow-y-hidden rounded-none p-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {visibleTabs.map((item) => {
              const selected = activeTab === item.id;
              return (
                <div
                  key={item.id}
                  className={`group flex h-8 shrink-0 items-center rounded-md transition-colors ${selected ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-hover hover:text-foreground"}`}
                >
                  <TabsTrigger
                    value={item.id}
                    aria-label={item.label}
                    title={item.label}
                    className="h-8 flex-none rounded-r-none px-2 text-xs after:hidden data-active:bg-transparent dark:data-active:bg-transparent"
                  >
                    <item.icon className="h-3.5 w-3.5" />
                    <span className="max-w-32 truncate">{item.label}</span>
                  </TabsTrigger>
                  <button
                    type="button"
                    className="mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover-solid hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={`关闭${item.label}标签`}
                    title={`关闭${item.label}`}
                    onClick={() => closeTab(item.id)}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </TabsList>
          <PanelPicker openTabs={visibleTabs} options={options} onSelect={openTab} />
        </div>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="关闭面板" title="关闭面板" onClick={onClose}>
          <PanelRightClose className="h-4 w-4" />
        </Button>
      </div>
      <div className="min-h-0 flex-1">
        {!visibleTabs.some((tab) => tab.id === activeTab) ? (
          <PanelEmptyState options={options} onSelect={openTab} />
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
  onSelect,
}: {
  openTabs: PanelTab[];
  options: typeof panelOptions;
  onSelect: (tab: StaticPanelTab) => void;
}) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="添加面板" title="添加面板">
          <Plus className="h-4 w-4" />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          sideOffset={6}
          align="start"
          className="z-50 min-w-44 rounded-lg border border-border bg-popover p-1.5 text-popover-foreground shadow-lg outline-none"
        >
          {options.map((item) => (
            <DropdownMenu.Item
              key={item.id}
              className="flex h-9 cursor-default select-none items-center gap-2 rounded-md px-2 text-sm outline-none data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
              onSelect={() => onSelect(item.id)}
            >
              <item.icon className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="flex-1">{item.label}</span>
              {openTabs.some((tab) => tab.id === item.id) && <span className="text-[10px] text-muted-foreground">已打开</span>}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function PanelEmptyState({ options, onSelect }: { options: typeof panelOptions; onSelect: (tab: StaticPanelTab) => void }) {
  return (
    <div className="flex h-full min-h-0 items-center justify-center overflow-y-auto p-5 sm:p-8">
      <div className="w-full max-w-2xl">
        <div className="mb-6 text-center">
          <h2 className="text-base text-foreground">打开面板</h2>
          <p className="mt-1 text-xs text-muted-foreground">选择要在右侧显示的内容</p>
        </div>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(13rem,100%),1fr))] gap-2.5">
          {options.map((item) => (
            <button
              key={item.id}
              type="button"
              className="group min-h-28 rounded-lg border border-border p-4 text-left transition-colors hover:border-line-3 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => onSelect(item.id)}
            >
              <item.icon className="mb-3 h-5 w-5 text-muted-foreground transition-colors group-hover:text-foreground" />
              <div className="text-sm text-foreground">{item.label}</div>
              <div className="mt-1 text-xs leading-5 text-muted-foreground">{item.description}</div>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">{text}</div>;
}

function BrowserPanel({ threadId }: { threadId: string }) {
  const connected = useApp((s) => s.connected);
  const [reloadKey, setReloadKey] = useState(0);
  const [browser, setBrowser] = useState<{ ready: boolean; ticket?: string; error?: string } | null>(null);
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const data = await fetchBrowserStatus(threadId, controller.signal);
        if (data.ready) {
          const access = await issueBrowserTicket(threadId, controller.signal);
          setBrowser({ ready: true, ...access });
        } else {
          setBrowser({ ready: false, error: data.error });
          timer = setTimeout(() => void load(), 1_000);
        }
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
  }, [connected, reloadKey, threadId]);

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
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1 border-b border-border p-2">
        <div className="min-w-0 flex-1 truncate px-2 text-xs text-muted-foreground">Agent 浏览器</div>
        <Button type="button" variant="ghost" size="icon" onClick={() => setReloadKey((value) => value + 1)} aria-label="重新连接" title="重新连接">
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
        <Button type="button" variant="ghost" size="icon" disabled={!browser?.ready} onClick={openInNewWindow} aria-label="在新窗口打开" title="在新窗口打开">
          <ExternalLink className="h-3.5 w-3.5" />
        </Button>
      </div>
      {browser?.ready && url ? (
        <iframe key={reloadKey} src={url} title="Agent 浏览器" className="min-h-0 flex-1 bg-black" allow="clipboard-read; clipboard-write" />
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
          {browser?.error || "浏览器正在启动…"}
        </div>
      )}
      <div className="border-t border-border px-2 py-1 text-[10px] text-muted-foreground">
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
    <div className="space-y-3 overflow-auto p-4 text-sm">
      <h3>会话上下文</h3>
      <div className="grid grid-cols-2 gap-2">
        {[
          ["消息", messages.length],
          ["工具调用", activitiesCount],
          ["字符数", characters],
          ["状态", running ? "运行中" : "空闲"],
        ].map(([label, value]) => (
          <div key={label} className="rounded-lg border border-border p-3">
            <div className="text-xs text-muted-foreground">{label}</div>
            <div className="mt-1 font-medium">{value}</div>
          </div>
        ))}
      </div>
      <div className="text-xs leading-5 text-muted-foreground">
        字符数是当前可见历史的近似统计，不代表模型精确 token 用量。
      </div>
    </div>
  );
}
