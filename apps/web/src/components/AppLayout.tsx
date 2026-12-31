import { useEffect, useState } from "react";
import { Menu, PanelRightOpen, Share2, WifiOff } from "lucide-react";
import { Outlet, useLocation } from "react-router-dom";
import { NavRail } from "./NavRail";
import { Sidebar } from "./Sidebar";
import { useApp } from "../lib/store";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { BrandLogo } from "./BrandLogo";
import { IosInstallBanner } from "./IosInstallPrompt";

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
  // 主页（新聊天 / 个人助手 / 会话页）展示会话侧边栏，设置等页面只保留主导航
  const showSidebar =
    location.pathname === "/" ||
    location.pathname === "/bot" ||
    location.pathname.startsWith("/thread");
  const threadPathMatch = location.pathname.match(/^\/thread\/([^/]+)$/);
  const routeThreadId = threadPathMatch?.[1]
    ? decodeURIComponent(threadPathMatch[1])
    : undefined;
  const routeThread = useApp((s) =>
    routeThreadId ? s.threads.find((thread) => thread.id === routeThreadId) : undefined,
  );
  const appName = "Kloud Coding Agent";
  const mobileTitle =
    location.pathname === "/bot"
      ? "个人助手"
      : location.pathname === "/qq" || location.pathname.startsWith("/qq/")
        ? "QQ 会话"
        : location.pathname === "/skills"
          ? "技能"
          : location.pathname === "/plugins"
            ? "插件"
            : location.pathname.startsWith("/settings")
              ? "设置"
              : (routeThread?.title ?? appName);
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

  // iOS Safari 软键盘弹出时通过 visualViewport 同步可视高度，避免底部输入框被键盘遮挡或顶栏滚出视野
  useEffect(() => {
    const vv = window.visualViewport;
    const isCoarse = window.matchMedia?.("(pointer: coarse)").matches;
    if (!vv || !isCoarse) return;
    const syncHeight = () => {
      const keyboardOpen = vv.height < window.innerHeight - 80;
      if (keyboardOpen) {
        document.documentElement.style.setProperty("--app-viewport-height", `${Math.round(vv.height)}px`);
        if (window.scrollY > 0) window.scrollTo(0, 0);
      } else {
        document.documentElement.style.removeProperty("--app-viewport-height");
      }
    };
    vv.addEventListener("resize", syncHeight);
    vv.addEventListener("scroll", syncHeight);
    return () => {
      vv.removeEventListener("resize", syncHeight);
      vv.removeEventListener("scroll", syncHeight);
      document.documentElement.style.removeProperty("--app-viewport-height");
    };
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
    <div className="relative flex h-[var(--app-viewport-height,var(--app-viewport-default-height,100dvh))] overflow-hidden bg-sidebar">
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
          className={`${showSidebar ? "w-[min(92vw,23rem)]" : "w-60"} max-w-none gap-0 bg-sidebar p-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] md:hidden sm:max-w-none`}
        >
          <SheetTitle className="sr-only">导航</SheetTitle>
          <div className="flex h-full min-h-0">
            <NavRail
              expanded={!showSidebar}
              onNavigate={() => setSidebarOpen(false)}
              onClose={() => setSidebarOpen(false)}
            />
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

      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background">
        {showSidebar && !sidebarCollapsed && (
          <div className="hidden h-full min-h-0 shrink-0 md:flex">
            <Sidebar />
          </div>
        )}
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="flex min-h-[calc(48px+env(safe-area-inset-top))] shrink-0 items-center gap-1.5 border-b border-border bg-background/95 pt-[env(safe-area-inset-top)] pl-[max(0.5rem,env(safe-area-inset-left))] pr-[max(0.5rem,env(safe-area-inset-right))] backdrop-blur-sm md:hidden">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="打开侧栏"
              title="打开侧栏"
              className="size-8 shrink-0 text-muted-foreground"
              onClick={() => setSidebarOpen(true)}
            >
              <Menu className="h-4 w-4" />
            </Button>
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <BrandLogo className="h-5 w-5 shrink-0" />
              <span className="truncate text-sm font-medium text-foreground">{mobileTitle}</span>
            </div>
            {routeThreadId && canManageThread && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="分享会话"
                title="分享会话"
                className="size-8 shrink-0 text-muted-foreground"
                onClick={() => setShareDialogOpen(true)}
              >
                <Share2 className="h-4 w-4" />
              </Button>
            )}
            {canOpenWorkspacePanel && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="打开工作区面板"
                title="打开工作区面板"
                aria-controls="thread-workspace-panel"
                aria-expanded={workspacePanelOpen}
                className="size-8 shrink-0 text-muted-foreground"
                onClick={() => setWorkspacePanelOpen(true)}
              >
                <PanelRightOpen className="h-4 w-4" />
              </Button>
            )}
            {!connected && (
              <span
                className="flex shrink-0 items-center gap-1 pr-1 text-xs text-warning-foreground"
                title="正在连接服务器"
              >
                <WifiOff className="h-3.5 w-3.5" />
                连接中
              </span>
            )}
          </header>
          <IosInstallBanner />
          <div className="relative min-h-0 flex-1">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
