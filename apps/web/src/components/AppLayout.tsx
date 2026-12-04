import { useEffect, useState } from "react";
import { ArrowLeftRight, Menu, PanelRightOpen, Share2, WifiOff } from "lucide-react";
import { Outlet, useLocation } from "react-router-dom";
import { NavRail } from "./NavRail";
import { Sidebar } from "./Sidebar";
import { useApp } from "../lib/store";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { BrandLogo } from "./BrandLogo";

const SIDEBAR_COLLAPSED_STORAGE_KEY = "cloud-coding-agent:sidebar-collapsed";

function readSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function AppLayout() {
  const connected = useApp((s) => s.connected);
  const hasProjects = useApp((s) => s.projects.length > 0);
  const workspacePanelOpen = useApp((s) => s.workspacePanelOpen);
  const setWorkspacePanelOpen = useApp((s) => s.setWorkspacePanelOpen);
  const setShareDialogOpen = useApp((s) => s.setShareDialogOpen);
  const panelPlacement = useApp((s) => s.panelPlacement);
  const setPanelPlacement = useApp((s) => s.setPanelPlacement);
  const location = useLocation();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readSidebarCollapsed);
  const toggleSidebarCollapsed = () =>
    setSidebarCollapsed((collapsed) => {
      const next = !collapsed;
      try {
        window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // localStorage 不可用时仅保留会话内状态
      }
      return next;
    });
  // 只有主页（新聊天 / 会话页）展示会话侧边栏，设置等页面只保留主导航
  const showSidebar = location.pathname === "/" || location.pathname.startsWith("/thread");
  const threadPathMatch = location.pathname.match(/^\/thread\/([^/]+)$/);
  const routeThreadId = threadPathMatch?.[1]
    ? decodeURIComponent(threadPathMatch[1])
    : undefined;
  const routeThread = useApp((s) =>
    routeThreadId ? s.threads.find((thread) => thread.id === routeThreadId) : undefined,
  );
  const appName = "Kloud Coding Agent";
  const mobileTitle = routeThread?.title ?? appName;
  const canManageThread = routeThread?.access === "owner";
  const onNewChat = location.pathname === "/";
  const canOpenWorkspacePanel = Boolean(routeThreadId && canManageThread) || (onNewChat && hasProjects);

  useEffect(() => {
    setSidebarOpen(false);
    setShareDialogOpen(false);
    if (!routeThreadId || !canManageThread) setWorkspacePanelOpen(false);
  }, [canManageThread, location.pathname, routeThreadId, setShareDialogOpen, setWorkspacePanelOpen]);

  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 768px)");
    const closeDesktopSheet = (event: MediaQueryListEvent | MediaQueryList) => {
      if (event.matches) setSidebarOpen(false);
    };
    closeDesktopSheet(desktop);
    desktop.addEventListener("change", closeDesktopSheet);
    return () => desktop.removeEventListener("change", closeDesktopSheet);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "b") {
        event.preventDefault();
        toggleSidebarCollapsed();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="relative flex h-dvh overflow-hidden bg-panel">
      <div className="hidden h-full min-h-0 shrink-0 md:flex">
        <NavRail
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebar={showSidebar ? toggleSidebarCollapsed : undefined}
        />
      </div>

      <Sheet open={sidebarOpen} onOpenChange={setSidebarOpen}>
        <SheetContent
          side="left"
          showCloseButton={false}
          className={`${showSidebar ? "w-[min(92vw,23rem)]" : "w-auto"} max-w-none gap-0 p-0 md:hidden sm:max-w-none`}
        >
          <SheetTitle className="sr-only">导航</SheetTitle>
          <div className="flex h-full min-h-0">
            <NavRail onNavigate={() => setSidebarOpen(false)} />
            {showSidebar && (
              <div className="min-w-0 flex-1">
                <Sidebar
                  onNavigate={() => setSidebarOpen(false)}
                  onClose={() => setSidebarOpen(false)}
                />
              </div>
            )}
          </div>
        </SheetContent>
      </Sheet>

      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background md:my-0 md:mr-0 md:rounded-[12px] md:border md:border-line-2 md:shadow-[0_2px_12px_rgba(15,23,42,0.08)] md:dark:shadow-[0_2px_12px_rgba(0,0,0,0.32)]">
        {showSidebar && !sidebarCollapsed && (
          <div className="hidden h-full min-h-0 shrink-0 md:flex">
            <Sidebar />
          </div>
        )}
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="flex h-12 shrink-0 items-center gap-3 border-b-[0.5px] border-line-3 bg-background px-3 md:hidden">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="打开侧栏"
              title="打开侧栏"
              className="text-muted-foreground"
              onClick={() => setSidebarOpen(true)}
            >
              <Menu className="h-5 w-5" />
            </Button>
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <BrandLogo className="h-5 w-5" />
              <span className="truncate text-sm font-medium">{mobileTitle}</span>
            </div>
            {routeThreadId && canManageThread && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="分享会话"
                title="分享会话"
                className="text-muted-foreground"
                onClick={() => setShareDialogOpen(true)}
              >
                <Share2 className="h-4 w-4" />
              </Button>
            )}
            {canOpenWorkspacePanel && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="打开工作区面板"
                  title="打开工作区面板"
                  aria-controls="thread-workspace-panel"
                  aria-expanded={workspacePanelOpen}
                  className="text-muted-foreground"
                  onClick={() => setWorkspacePanelOpen(true)}
                >
                  <PanelRightOpen className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="互换对话区与工作区位置"
                  title={panelPlacement === "right" ? "将工作区移到左侧" : "将工作区移到右侧"}
                  className="text-muted-foreground"
                  onClick={() => setPanelPlacement(panelPlacement === "right" ? "left" : "right")}
                >
                  <ArrowLeftRight className="h-4 w-4" />
                </Button>
              </>
            )}
            {!connected && (
              <span
                className="flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400"
                title="正在连接服务器"
              >
                <WifiOff className="h-3.5 w-3.5" />
                连接中
              </span>
            )}
          </header>
          <div className="relative min-h-0 flex-1">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
