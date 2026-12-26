import { NavLink, Outlet } from "react-router-dom";
import { Archive, Blocks, Cable, Cpu, Settings2, Users } from "lucide-react";
import { cn } from "../../lib/utils";
import { useApp } from "../../lib/store";
import { buttonVariants } from "@/components/ui/button";

const adminNav = [
  { to: "providers", label: "模型", icon: Cpu },
  { to: "connectors", label: "连接器", icon: Cable },
  { to: "mcp", label: "MCP 服务器", icon: Blocks },
];

export function SettingsLayout() {
  const user = useApp((state) => state.user);
  const navItems =
    user?.role === "admin"
      ? [
          { to: "general", label: "通用", icon: Settings2 },
          { to: "archived", label: "归档对话", icon: Archive },
          ...adminNav,
          { to: "users", label: "用户管理", icon: Users },
        ]
      : [
          { to: "general", label: "通用", icon: Settings2 },
          { to: "archived", label: "归档对话", icon: Archive },
        ];

  return (
    <div className="flex h-full flex-col bg-background sm:flex-row">
      <nav
        aria-label="设置导航"
        className="flex w-full shrink-0 gap-1 overflow-x-auto border-b border-sidebar-border bg-sidebar p-2 [scrollbar-width:none] sm:w-52 sm:flex-col sm:overflow-x-visible sm:border-r sm:border-b-0 sm:p-3 [&::-webkit-scrollbar]:hidden"
      >
        <div className="mb-2 hidden px-2.5 text-[11px] font-medium tracking-wide text-sidebar-muted-foreground sm:block">
          设置
        </div>
        {navItems.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            className={({ isActive }) =>
              cn(
                buttonVariants({ variant: "ghost", size: "sm" }),
                "h-8 shrink-0 justify-start gap-2 rounded-md px-2.5 text-[13px] font-normal transition-colors sm:w-full",
                isActive
                  ? "bg-sidebar-row-active font-medium text-sidebar-foreground hover:bg-sidebar-row-active"
                  : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
              )
            }
          >
            <item.icon className="size-4 shrink-0" strokeWidth={1.75} />
            {item.label}
          </NavLink>
        ))}
      </nav>
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-background p-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:p-6">
        <div className="mx-auto max-w-2xl">
          <Outlet />
        </div>
      </div>
    </div>
  );
}
