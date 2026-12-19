import { useCallback, useEffect, useMemo, useState, type DragEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Folder,
  FolderPlus,
  GripVertical,
  Loader2,
  LogOut,
  MessageCircle,
  MessagesSquare,
  Search,
  ShieldCheck,
  SquarePen,
  Trash2,
  User,
  WifiOff,
  X,
} from "lucide-react";
import type { ThreadMeta } from "@cca/protocol";
import { useApp } from "../lib/store";
import { cn } from "../lib/utils";
import {
  SIDEBAR_THREAD_LIMIT,
  sortSidebarThreads,
  visibleSidebarThreads,
} from "../lib/threadGroups";
import { sortSidebarWorkspaces, type WorkspaceDropPlacement } from "../lib/workspaceOrder";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { BrandLogo } from "./BrandLogo";
import { isSessionShortcutTarget, SidebarThreadRow } from "./SidebarThreadRow";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

/** 侧栏时间:与工作区视图一致,只保留跨度,超过一个月显示日期。 */
function relativeTime(at: number): string {
  const diff = Date.now() - at;
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) return "刚刚";
  if (diff < hour) return `${Math.floor(diff / minute)}分钟`;
  if (diff < day) return `${Math.floor(diff / hour)}小时`;
  if (diff < 30 * day) return `${Math.floor(diff / day)}天`;
  const date = new Date(at);
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

function workspaceDropPlacement(event: DragEvent<HTMLElement>): WorkspaceDropPlacement {
  const bounds = event.currentTarget.getBoundingClientRect();
  return event.clientY < bounds.top + bounds.height / 2 ? "before" : "after";
}

export function Sidebar({
  onNavigate,
  onClose,
}: {
  onNavigate?: () => void;
  onClose?: () => void;
}) {
  const projects = useApp((s) => s.projects);
  const workspaceOrder = useApp((s) => s.workspaceOrder);
  const reorderWorkspaces = useApp((s) => s.reorderWorkspaces);
  const threads = useApp((s) => s.threads);
  const runningIds = useApp((s) => s.runningThreadIds);
  const createWorkspace = useApp((s) => s.createWorkspace);
  const removeWorkspace = useApp((s) => s.removeWorkspace);
  const forkThread = useApp((s) => s.forkThread);
  const user = useApp((s) => s.user);
  const logout = useApp((s) => s.logout);
  const connected = useApp((s) => s.connected);
  const appName = "Kloud Coding Agent";
  const location = useLocation();
  const navigate = useNavigate();
  const [addOpen, setAddOpen] = useState(false);
  const [workspaceName, setWorkspaceName] = useState("");
  const [workspaceError, setWorkspaceError] = useState("");
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [collapsedProjects, setCollapsedProjects] = useState<ReadonlySet<string>>(new Set());
  const [expandedProjects, setExpandedProjects] = useState<ReadonlySet<string>>(new Set());
  const [actionError, setActionError] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draggedProjectId, setDraggedProjectId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    id: string;
    placement: WorkspaceDropPlacement;
  } | null>(null);
  // 每 minute 刷新一次,让「14分钟 / 23小时」这类相对时间保持新鲜
  const [, setClock] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setClock((value) => value + 1), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const [confirmTarget, setConfirmTarget] = useState<
    { kind: "project"; id: string; name: string } | null
  >(null);

  const keyword = query.trim().toLowerCase();
  const orderedProjects = useMemo(
    () => sortSidebarWorkspaces(projects, workspaceOrder),
    [projects, workspaceOrder],
  );
  const runningIdSet = useMemo(() => new Set(runningIds), [runningIds]);
  const { projectThreadMap, sharedThreads } = useMemo(() => {
    const ownedIds = new Set(projects.map((project) => project.id));
    const grouped = new Map<string, ThreadMeta[]>();
    const shared: ThreadMeta[] = [];
    for (const thread of threads) {
      if (thread.archived) continue;
      if (keyword && !thread.title.toLowerCase().includes(keyword)) continue;
      if (ownedIds.has(thread.projectId)) {
        const list = grouped.get(thread.projectId);
        if (list) list.push(thread);
        else grouped.set(thread.projectId, [thread]);
      } else {
        shared.push(thread);
      }
    }
    for (const [projectId, list] of grouped) {
      grouped.set(projectId, sortSidebarThreads(list));
    }
    shared.sort((a, b) => b.updatedAt - a.updatedAt);
    return { projectThreadMap: grouped, sharedThreads: shared };
  }, [keyword, projects, threads]);
  const visibleProjects = useMemo(
    () => (keyword ? orderedProjects.filter((project) => (projectThreadMap.get(project.id)?.length ?? 0) > 0) : orderedProjects),
    [keyword, orderedProjects, projectThreadMap],
  );
  const visibleProjectCount = visibleProjects.length;

  const handleRenameStart = useCallback((threadId: string) => {
    setRenamingId(threadId);
  }, []);

  const handleRenameEnd = useCallback((threadId: string) => {
    setRenamingId((current) => (current === threadId ? null : current));
  }, []);

  const toggleProject = (projectId: string) => {
    setCollapsedProjects((current) => {
      const next = new Set(current);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const toggleExpanded = (projectId: string) => {
    setExpandedProjects((current) => {
      const next = new Set(current);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || !event.altKey || event.metaKey || event.repeat) return;
      if (isSessionShortcutTarget(event.target)) return;
      const match = location.pathname.match(/^\/thread\/([^/]+)$/);
      const threadId = match?.[1] ? decodeURIComponent(match[1]) : undefined;
      const thread = threads.find((item) => item.id === threadId);
      if (!thread || thread.archived || thread.access !== "owner") return;
      const key = event.key.toLowerCase();
      if (key === "g") {
        event.preventDefault();
        setRenamingId(thread.id);
      } else if (key === "f") {
        event.preventDefault();
        setActionError("");
        void forkThread(thread.id)
          .then((created) => {
            navigate(`/thread/${created.id}`);
            onNavigate?.();
          })
          .catch((error) => {
            setActionError(error instanceof Error ? error.message : "分叉会话失败");
          });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [forkThread, location.pathname, navigate, onNavigate, threads]);

  const createNamedWorkspace = async () => {
    const name = workspaceName.trim();
    if (creatingWorkspace || !name) return;
    setCreatingWorkspace(true);
    setWorkspaceError("");
    try {
      await createWorkspace(name);
      setWorkspaceName("");
      setAddOpen(false);
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : "创建工作区失败");
    } finally {
      setCreatingWorkspace(false);
    }
  };

  const renderThread = (thread: ThreadMeta, options: { manage: boolean }) => (
    <SidebarThreadRow
      key={thread.id}
      thread={thread}
      manage={options.manage}
      active={location.pathname === `/thread/${thread.id}`}
      running={runningIdSet.has(thread.id)}
      renaming={renamingId === thread.id}
      onRenameStart={handleRenameStart}
      onRenameEnd={handleRenameEnd}
      onNavigate={onNavigate}
      updatedLabel={relativeTime(thread.updatedAt)}
    />
  );

  return (
    <aside className="flex h-full w-full min-w-0 shrink-0 flex-col border-r border-sidebar-border bg-sidebar px-2.5 text-sidebar-foreground md:w-[272px]">
      <div className="window-drag-region flex h-[var(--workspace-topbar-height)] shrink-0 items-center gap-2 px-1">
        <BrandLogo className="size-5 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium tracking-tight text-sidebar-foreground">{appName}</span>
        {!connected && (
          <WifiOff className="size-3.5 shrink-0 text-sidebar-muted-foreground" aria-label="正在连接服务器" />
        )}
        {onClose && (
          <button
            type="button"
            aria-label="关闭侧栏"
            className="window-no-drag flex size-7 shrink-0 items-center justify-center rounded-md text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            onClick={onClose}
          >
            <X className="size-4" strokeWidth={1.75} />
          </button>
        )}
      </div>

      <div className="shrink-0 space-y-1.5 pb-2">
        <button
          type="button"
          className="flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-border bg-background/80 px-2.5 text-[13px] font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-row-hover dark:bg-sidebar-control-surface/70 dark:hover:bg-sidebar-row-active"
          onClick={() => {
            navigate("/");
            onNavigate?.();
          }}
        >
          <SquarePen className="size-3.5 shrink-0 text-sidebar-muted-foreground" strokeWidth={1.75} />
          <span className="truncate">新聊天</span>
        </button>
        <button
          type="button"
          aria-current={location.pathname === "/bot" ? "page" : undefined}
          className={cn(
            "flex h-8 w-full items-center justify-start gap-1.5 rounded-md border px-2 text-left text-[13px] font-medium transition-colors",
            location.pathname === "/bot"
              ? "border-border bg-sidebar-row-active text-sidebar-foreground"
              : "border-transparent bg-transparent text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
          )}
          onClick={() => {
            navigate("/bot");
            onNavigate?.();
          }}
        >
          <Bot className="size-3.5 shrink-0" strokeWidth={1.75} />
          <span className="truncate">个人助手</span>
        </button>
        <button
          type="button"
          aria-current={location.pathname === "/qq" || location.pathname.startsWith("/qq/") ? "page" : undefined}
          className={cn(
            "flex h-8 w-full items-center justify-start gap-1.5 rounded-md border px-2 text-left text-[13px] font-medium transition-colors",
            location.pathname === "/qq" || location.pathname.startsWith("/qq/")
              ? "border-border bg-sidebar-row-active text-sidebar-foreground"
              : "border-transparent bg-transparent text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
          )}
          onClick={() => {
            navigate("/qq");
            onNavigate?.();
          }}
        >
          <MessageCircle className="size-3.5 shrink-0" strokeWidth={1.75} />
          <span className="truncate">QQ 会话</span>
        </button>
      </div>

      <div className="flex h-8 shrink-0 items-center gap-0.5 pl-2 pr-0.5">
        <span className="min-w-0 flex-1 text-xs font-medium text-sidebar-muted-foreground">工作区</span>
        <button
          type="button"
          aria-label="搜索会话"
          title="搜索会话"
          aria-pressed={searchOpen}
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
            searchOpen ? "bg-sidebar-row-active text-sidebar-foreground" : "text-sidebar-muted-foreground",
          )}
          onClick={() => {
            setSearchOpen((open) => !open);
            if (searchOpen) setQuery("");
          }}
        >
          <Search className="size-3.5" strokeWidth={1.75} />
        </button>
        <button
          type="button"
          aria-label="创建工作区"
          title="创建工作区"
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
          onClick={() => setAddOpen(true)}
        >
          <FolderPlus className="size-3.5" strokeWidth={1.75} />
        </button>
      </div>

      {searchOpen && (
        <div className="mb-1.5 flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border bg-background/60 px-2 focus-within:border-ring/70 focus-within:ring-1 focus-within:ring-ring/40">
          <Search className="size-3.5 shrink-0 text-sidebar-muted-foreground" strokeWidth={1.75} />
          <input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索会话"
            aria-label="搜索会话"
            className="min-w-0 flex-1 bg-transparent text-xs leading-5 text-sidebar-foreground outline-none placeholder:text-sidebar-muted-foreground/80"
          />
          {query && (
            <button
              type="button"
              aria-label="清空搜索"
              className="flex size-4 shrink-0 items-center justify-center rounded-sm text-sidebar-muted-foreground hover:text-sidebar-foreground"
              onClick={() => setQuery("")}
            >
              <X className="size-3" strokeWidth={1.75} />
            </button>
          )}
        </div>
      )}

      {actionError && (
        <div role="alert" className="mx-1 mb-1.5 rounded-md border border-destructive/20 bg-destructive/10 px-2 py-1.5 text-xs leading-4 text-destructive">
          {actionError}
        </div>
      )}

      <div className="sidebar-scroll -mx-2.5 min-h-0 flex-1 overflow-y-auto pl-2.5 pr-1.5 pb-3 [scrollbar-gutter:stable]">
        {visibleProjects.map((project) => {
            const matchedThreads = projectThreadMap.get(project.id) ?? [];
            const collapsed = !keyword && collapsedProjects.has(project.id);
            const expanded = keyword !== "" || expandedProjects.has(project.id);
            const { visible: projectThreads, hiddenCount } = visibleSidebarThreads(
              matchedThreads,
              expanded,
            );
            return (
              <section
                key={project.id}
                className={cn("relative pb-1", draggedProjectId === project.id && "opacity-40")}
                onDragOver={(event) => {
                  if (!draggedProjectId || draggedProjectId === project.id) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  const placement = workspaceDropPlacement(event);
                  setDropTarget((current) => current?.id === project.id && current.placement === placement
                    ? current
                    : { id: project.id, placement });
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setDropTarget((current) => current?.id === project.id ? null : current);
                  }
                }}
                onDrop={(event) => {
                  if (!draggedProjectId) return;
                  event.preventDefault();
                  reorderWorkspaces(draggedProjectId, project.id, workspaceDropPlacement(event));
                  setDraggedProjectId(null);
                  setDropTarget(null);
                }}
              >
                {dropTarget?.id === project.id && (
                  <div
                    aria-hidden="true"
                    className={cn(
                      "pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-[var(--ds-link)]",
                      dropTarget.placement === "before" ? "top-0" : "bottom-0",
                    )}
                  />
                )}
                <div className="group/workspace relative">
                  <button
                    type="button"
                    aria-expanded={!collapsed}
                    aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                    title={`${project.name}（拖动排序，或按 Alt + ↑ / ↓ 移动）`}
                    draggable={projects.length > 1}
                    className="flex h-8 w-full cursor-grab items-center gap-2 rounded-md py-0 pl-2 pr-8 text-left text-[13px] font-medium leading-5 text-sidebar-foreground/90 transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground active:cursor-grabbing"
                    onClick={() => toggleProject(project.id)}
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = "move";
                      event.dataTransfer.setData("application/x-cca-workspace", project.id);
                      setDraggedProjectId(project.id);
                      setDropTarget(null);
                    }}
                    onDragEnd={() => {
                      setDraggedProjectId(null);
                      setDropTarget(null);
                    }}
                    onKeyDown={(event) => {
                      if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
                      event.preventDefault();
                      const index = orderedProjects.findIndex((workspace) => workspace.id === project.id);
                      const movingUp = event.key === "ArrowUp";
                      const target = orderedProjects[index + (movingUp ? -1 : 1)];
                      if (target) reorderWorkspaces(project.id, target.id, movingUp ? "before" : "after");
                    }}
                  >
                    <span className="relative flex size-4 shrink-0 items-center justify-center text-sidebar-muted-foreground">
                      <Folder
                        className="size-3.5 transition-opacity group-hover/workspace:opacity-0"
                        strokeWidth={1.75}
                      />
                      {collapsed ? (
                        <ChevronRight className="absolute size-3.5 opacity-0 transition-opacity group-hover/workspace:opacity-100" />
                      ) : (
                        <ChevronDown className="absolute size-3.5 opacity-0 transition-opacity group-hover/workspace:opacity-100" />
                      )}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{project.name}</span>
                    {projects.length > 1 && (
                      <GripVertical
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-sidebar-muted-foreground opacity-0 transition-opacity group-hover/workspace:opacity-100 group-focus-within/workspace:opacity-100"
                        strokeWidth={1.75}
                      />
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label={`移除工作区 ${project.name}`}
                    title="移除工作区"
                    className="absolute right-1 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-sidebar-muted-foreground opacity-0 transition-colors hover:bg-sidebar-row-active hover:text-sidebar-foreground group-hover/workspace:opacity-100"
                    onClick={() => setConfirmTarget({ kind: "project", id: project.id, name: project.name })}
                  >
                    <Trash2 className="size-3.5" strokeWidth={1.75} />
                  </button>
                </div>
                {!collapsed && projectThreads.map((thread) => renderThread(thread, { manage: thread.access === "owner" }))}
                {!collapsed && !keyword && matchedThreads.length > SIDEBAR_THREAD_LIMIT && (
                  <button
                    type="button"
                    aria-expanded={expanded}
                    className="flex h-7 w-full items-center gap-1 rounded-md py-1 pl-[28px] pr-2 text-left text-xs leading-5 text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                    onClick={() => toggleExpanded(project.id)}
                  >
                    {expanded
                      ? <><ChevronUp className="size-3.5" strokeWidth={1.75} />收起</>
                      : <><ChevronDown className="size-3.5" strokeWidth={1.75} />显示更多（{hiddenCount}）</>}
                  </button>
                )}
                {!collapsed && matchedThreads.length === 0 && !keyword && (
                  <div className="px-2 py-1 pl-[28px] text-xs leading-5 text-sidebar-muted-foreground/75">还没有会话</div>
                )}
              </section>
            );
          })}

        {sharedThreads.length > 0 && (
          <section className="mt-1 border-t border-sidebar-border pt-2">
            <div className="flex h-8 items-center gap-1.5 px-2 text-xs font-medium leading-5 text-sidebar-muted-foreground">
              <MessagesSquare className="size-3.5" strokeWidth={1.75} />
              共享会话
            </div>
            {sharedThreads.map((thread) => renderThread(thread, { manage: false }))}
          </section>
        )}

        {projects.length === 0 && sharedThreads.length === 0 && (
          <div className="flex flex-col items-center gap-2 px-4 pt-16 text-center">
            <FolderPlus className="size-5 text-sidebar-muted-foreground/70" strokeWidth={1.6} />
            <p className="text-xs leading-5 text-sidebar-muted-foreground">还没有工作区</p>
            <button
              type="button"
              className="text-xs font-medium leading-5 text-info-foreground hover:underline"
              onClick={() => setAddOpen(true)}
            >
              创建工作区
            </button>
          </div>
        )}

        {keyword && visibleProjectCount === 0 && sharedThreads.length === 0 && (
          <div className="px-2 py-6 text-center text-xs leading-5 text-sidebar-muted-foreground">
            没有匹配的会话
          </div>
        )}
      </div>

      <div className="shrink-0 border-t border-sidebar-border py-1.5">
        <div className="flex h-8 items-center gap-2 rounded-md px-2 text-[13px] leading-5 text-sidebar-foreground transition-colors hover:bg-sidebar-row-hover">
          <User className="size-3.5 shrink-0 text-sidebar-muted-foreground" strokeWidth={1.75} />
          <span className="min-w-0 flex-1 truncate">{user?.username}</span>
          {user?.role === "admin" && (
            <span title="管理员" className="flex size-4 shrink-0 items-center justify-center">
              <ShieldCheck className="size-3.5 text-info-foreground" strokeWidth={1.75} />
            </span>
          )}
          <button
            type="button"
            aria-label="退出登录"
            title="退出登录"
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-active hover:text-sidebar-foreground"
            onClick={() => {
              logout();
              navigate("/");
              onNavigate?.();
            }}
          >
            <LogOut className="size-3.5" strokeWidth={1.75} />
          </button>
        </div>
      </div>

      <Dialog
        open={addOpen}
        onOpenChange={(open) => {
          if (creatingWorkspace) return;
          setAddOpen(open);
          if (!open) {
            setWorkspaceName("");
            setWorkspaceError("");
          }
        }}
      >
        <DialogContent>
          <form
            className="contents"
            onSubmit={(event) => {
              event.preventDefault();
              void createNamedWorkspace();
            }}
          >
            <DialogHeader>
              <DialogTitle>创建工作区</DialogTitle>
              <DialogDescription>输入显示名称，服务器会创建独立且不透明的工作区目录。</DialogDescription>
            </DialogHeader>
            <Input
              value={workspaceName}
              onChange={(event) => setWorkspaceName(event.target.value)}
              placeholder="工作区名称"
              aria-label="工作区名称"
              maxLength={80}
              autoFocus
              disabled={creatingWorkspace}
            />
            {workspaceError && <p className="text-xs text-red-600 dark:text-red-400">{workspaceError}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={creatingWorkspace} onClick={() => setAddOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={creatingWorkspace || !workspaceName.trim()}>
                {creatingWorkspace && <Loader2 className="animate-spin" />}
                创建
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmTarget !== null}
        onOpenChange={(open) => !open && setConfirmTarget(null)}
        title="移除工作区？"
        description={confirmTarget ? `将移除“${confirmTarget.name}”，其中的归档会话也会被删除；磁盘文件不会删除。` : ""}
        confirmLabel="移除"
        destructive
        onConfirm={() => {
          if (confirmTarget) void removeWorkspace(confirmTarget.id);
          setConfirmTarget(null);
        }}
      />
    </aside>
  );
}
