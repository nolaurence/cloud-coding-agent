import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import {
  ExternalLink,
  FileDiff,
  FolderTree,
  Gauge,
  Globe2,
  Image as ImageIcon,
  LayoutGrid,
  ListChecks,
  Loader2,
  PanelRightClose,
  Plus,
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
const ImagePreviewPanel = lazy(() =>
  import("./ImagePreviewPanel").then((m) => ({ default: m.ImagePreviewPanel })),
);

type StaticPanelTab = "overview" | "browser" | "terminal" | "files" | "diff" | "context";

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
    }
  };

  return (
    <Tabs
      value={activeTab ?? ""}
      onValueChange={setActiveTab}
      className="flex h-full min-h-0 w-full flex-col gap-0 bg-background"
    >
      <div className="flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-1 border-b border-border pl-2 pr-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          <TabsList variant="line" className="h-full min-w-0 max-w-[calc(100%_-_1.75rem)] flex-none justify-start gap-1 overflow-x-auto overflow-y-hidden rounded-none bg-transparent p-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {visibleTabs.map((item) => {
              const selected = activeTab === item.id;
              return (
                <div
                  key={item.id}
                  data-active-tab={selected}
                  className={`group/tab flex h-6 max-w-36 shrink-0 items-center gap-0.5 rounded-md pl-1.5 pr-2 text-xs transition-colors ${selected ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"}`}
                >
                  <button
                    type="button"
                    className="group/close relative flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                    aria-label={`关闭${item.label}标签`}
                    title={`关闭${item.label}`}
                    onClick={() => closeTab(item.id)}
                  >
                    <span className="relative flex size-3 items-center justify-center group-hover/tab:hidden group-focus-visible/close:hidden">
                      <item.icon className="size-3 shrink-0" />
                    </span>
                    <X className="hidden size-3 group-hover/tab:block group-focus-visible/close:block" />
                  </button>
                  <TabsTrigger
                    value={item.id}
                    aria-label={item.label}
                    title={item.label}
                    className="h-6 min-w-0 flex-none cursor-pointer justify-start rounded-none border-0 bg-transparent px-0.5 text-xs font-normal text-inherit shadow-none after:hidden hover:text-inherit data-active:bg-transparent data-active:text-inherit dark:text-inherit dark:hover:text-inherit dark:data-active:bg-transparent"
                  >
                    <span className="max-w-28 truncate">{item.label}</span>
                  </TabsTrigger>
                </div>
              );
            })}
          </TabsList>
          <PanelPicker openTabs={visibleTabs} options={options} onSelect={openTab} />
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0 text-muted-foreground hover:text-foreground"
          aria-label="关闭面板"
          title="关闭面板"
          onClick={onClose}
        >
          <PanelRightClose className="size-3.5" />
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
          className="z-50 min-w-44 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg outline-none"
        >
          {options.map((item) => (
            <DropdownMenu.Item
              key={item.id}
              className="flex h-7 cursor-default select-none items-center gap-2 rounded-md px-2 text-xs outline-none data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
              onSelect={() => onSelect(item.id)}
            >
              <item.icon className="size-3.5 shrink-0 text-muted-foreground" />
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
    <div className="flex h-full min-h-0 items-center justify-center overflow-y-auto px-6 pb-[var(--workspace-topbar-height)]">
      <div className="w-full max-w-xs py-6">
        <h2 className="mb-3 text-center text-sm font-medium text-foreground">打开面板</h2>
        <div className="flex flex-col gap-0.5">
          {options.map((item) => (
            <button
              key={item.id}
              type="button"
              title={item.description}
              className="group flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[var(--control-radius)] px-2.5 text-left text-sm text-foreground transition-colors hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              onClick={() => onSelect(item.id)}
            >
              <item.icon className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" />
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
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
        <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-xs text-muted-foreground">
          {browser?.error || "浏览器正在启动…"}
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
