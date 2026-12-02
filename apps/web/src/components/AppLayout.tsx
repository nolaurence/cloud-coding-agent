import { useEffect, useState } from "react";
import { Menu, PanelRightOpen, Share2, WifiOff } from "lucide-react";
import { Outlet, useLocation } from "react-router-dom";
import { NavRail } from "./NavRail";
import { Sidebar } from "./Sidebar";
import { useApp } from "../lib/store";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { BrandLogo } from "./BrandLogo";

export function AppLayout() {
  const connected = useApp((s) => s.connected);
  const threads = useApp((s) => s.threads);
  const projects = useApp((s) => s.projects);
  const workspacePanelOpen = useApp((s) => s.workspacePanelOpen);
  const setWorkspacePanelOpen = useApp((s) => s.setWorkspacePanelOpen);
  const setShareDialogOpen = useApp((s) => s.setShareDialogOpen);
  const location = useLocation();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // 只有主页（新聊天 / 会话页）展示会话侧边栏，设置等页面只保留主导航
  const showSidebar = location.pathname === "/" || location.pathname.startsWith("/thread");
  const threadPathMatch = location.pathname.match(/^\/thread\/([^/]+)$/);
  const routeThreadId = threadPathMatch?.[1]
    ? decodeURIComponent(threadPathMatch[1])
    : undefined;
  const routeThread = threads.find((thread) => thread.id === routeThreadId);
  const appName = "Kloud Coding Agent";
  const headerTitle = routeThread?.title ?? appName;
  const canManageThread = routeThread?.access === "owner";
  const onNewChat = location.pathname === "/";
  const canOpenWorkspacePanel = Boolean(routeThreadId && canManageThread) || (onNewChat && projects.length > 0);

  useEffect(() => {
    setSidebarOpen(false);
    setShareDialogOpen(false);
    if (!routeThreadId || !canManageThread) setWorkspacePanelOpen(false);
  }, [canManageThread, location.pathname, routeThreadId, setShareDialogOpen, setWorkspacePanelOpen]);

  return (
    <div className="relative flex h-dvh overflow-hidden bg-panel">
      <Sheet open={sidebarOpen} onOpenChange={setSidebarOpen}>
        <SheetContent
          side="left"
          showCloseButton={false}
          className={`${showSidebar ? "w-[min(92vw,23rem)]" : "w-auto"} max-w-none gap-0 p-0`}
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

      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background">
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="flex h-12 shrink-0 items-center gap-3 border-b-[0.5px] border-line-3 bg-background px-3">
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
              <span className="truncate text-sm font-medium">{headerTitle}</span>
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
