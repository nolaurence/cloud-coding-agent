import { House, MessageCircle, Package, PanelLeftClose, PanelLeftOpen, Settings, Sparkles } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useApp } from "../lib/store";
import { cn } from "../lib/utils";

type RailItem = {
  to: string;
  label: string;
  icon: typeof House;
  isActive: (pathname: string) => boolean;
};

function railItemClass(active: boolean) {
  return cn(
    "flex size-8 items-center justify-center rounded-md text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
    active && "bg-sidebar-row-active text-sidebar-foreground",
  );
}

export function NavRail({
  onNavigate,
  sidebarCollapsed,
  onToggleSidebar,
}: {
  onNavigate?: () => void;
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
      isActive: (p) => p === "/" || p === "/bot" || p.startsWith("/thread"),
    },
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

  return (
    <nav
      className="flex h-full w-11 shrink-0 flex-col items-center gap-1 border-r border-sidebar-border bg-sidebar px-1 py-2.5 md:w-12 md:px-2"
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
