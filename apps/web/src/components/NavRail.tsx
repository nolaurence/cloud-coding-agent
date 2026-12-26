import { Bot, House, MessageCircle, Package, PanelLeftClose, PanelLeftOpen, Settings, Sparkles, X } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useApp } from "../lib/store";
import { cn } from "../lib/utils";
import { BrandLogo } from "./BrandLogo";

type RailItem = {
  to: string;
  label: string;
  icon: typeof House;
  isActive: (pathname: string) => boolean;
};

function railItemClass(active: boolean) {
  return cn(
    "flex size-9 items-center justify-center rounded-md text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 md:size-8",
    active && "bg-sidebar-row-active text-sidebar-foreground",
  );
}

function expandedItemClass(active: boolean) {
  return cn(
    "flex h-9 w-full items-center gap-2.5 rounded-md px-2.5 text-[13px] text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
    active && "bg-sidebar-row-active font-medium text-sidebar-foreground",
  );
}

export function NavRail({
  onNavigate,
  onClose,
  expanded = false,
  sidebarCollapsed,
  onToggleSidebar,
}: {
  onNavigate?: () => void;
  onClose?: () => void;
  expanded?: boolean;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
}) {
  const user = useApp((s) => s.user);
  const navigate = useNavigate();
  const { pathname } = useLocation();

  const items: RailItem[] = [
    {
      to: "/",
      label: "首页",
      icon: House,
      isActive: (p) => expanded ? (p === "/" || p.startsWith("/thread")) : (p === "/" || p === "/bot" || p.startsWith("/thread")),
    },
    ...(expanded
      ? [
          {
            to: "/bot",
            label: "个人助手",
            icon: Bot,
            isActive: (p: string) => p === "/bot",
          },
        ]
      : []),
    {
      to: "/qq",
      label: "QQ 会话",
      icon: MessageCircle,
      isActive: (p) => p === "/qq" || p.startsWith("/qq/"),
    },
    ...(user?.role === "admin"
      ? [
          {
            to: "/skills",
            label: "技能",
            icon: Sparkles,
            isActive: (p: string) => p === "/skills",
          },
          {
            to: "/plugins",
            label: "插件",
            icon: Package,
            isActive: (p: string) => p === "/plugins",
          },
        ]
      : []),
  ];

  const go = (to: string) => {
    navigate(to);
    onNavigate?.();
  };
  const SidebarIcon = sidebarCollapsed ? PanelLeftOpen : PanelLeftClose;
  const sidebarToggleLabel = sidebarCollapsed ? "显示会话侧边栏" : "隐藏会话侧边栏";

  if (expanded) {
    return (
      <nav
        className="flex h-full w-60 shrink-0 flex-col border-r border-sidebar-border bg-sidebar p-3"
        aria-label="主导航"
      >
        <div className="mb-3 flex items-center justify-between gap-2 px-1">
          <div className="flex min-w-0 items-center gap-2">
            <BrandLogo className="size-6 shrink-0" />
            <span className="truncate text-sm font-medium text-sidebar-foreground">Kloud Agent</span>
          </div>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭导航"
              className="flex size-8 items-center justify-center rounded-md text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            >
              <X className="size-4" />
            </button>
          )}
        </div>
        <div className="flex flex-1 flex-col gap-1 overflow-y-auto">
          {items.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              onClick={onNavigate}
              className={expandedItemClass(item.isActive(pathname))}
            >
              <item.icon className="size-4 shrink-0" strokeWidth={1.75} />
              <span>{item.label}</span>
            </Link>
          ))}
        </div>
        <div className="border-t border-sidebar-border pt-2">
          <button
            type="button"
            className={expandedItemClass(pathname.startsWith("/settings"))}
            onClick={() => go("/settings/general")}
          >
            <Settings className="size-4 shrink-0" strokeWidth={1.75} />
            <span>设置</span>
          </button>
        </div>
      </nav>
    );
  }

  return (
    <nav
      className="flex h-full w-12 shrink-0 flex-col items-center gap-1 border-r border-sidebar-border bg-sidebar px-1.5 py-2.5 md:px-2"
      aria-label="主导航"
    >
      {onToggleSidebar && (
        <button
          type="button"
          className={railItemClass(false)}
          aria-label={sidebarToggleLabel}
          aria-expanded={!sidebarCollapsed}
          title={`${sidebarToggleLabel} (⌘B)`}
          onClick={onToggleSidebar}
        >
          <SidebarIcon className="size-4" strokeWidth={1.75} />
        </button>
      )}
      {items.map((item) => (
        <Link
          key={item.to}
          to={item.to}
          onClick={onNavigate}
          className={railItemClass(item.isActive(pathname))}
          aria-label={item.label}
          title={item.label}
        >
          <item.icon className="size-4" strokeWidth={1.75} />
        </Link>
      ))}
      <div className="min-h-0 flex-1" />
      <button
        type="button"
        className={railItemClass(pathname.startsWith("/settings"))}
        aria-label="设置"
        title="设置"
        onClick={() => go("/settings/general")}
      >
        <Settings className="size-4" strokeWidth={1.75} />
      </button>
    </nav>
  );
}
