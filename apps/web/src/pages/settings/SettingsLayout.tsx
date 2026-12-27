import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
} from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import {
  Archive,
  Blocks,
  Cable,
  Cpu,
  Search,
  Settings2,
  Users,
  X,
} from "lucide-react";
import { cn } from "../../lib/utils";
import { useApp } from "../../lib/store";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import {
  getSettingsNavGroups,
  getSettingsSectionLabel,
  searchSettingsItems,
  type SettingsNavPath,
  type SettingsSearchItem,
} from "./settingsNavigation";

const SETTINGS_NAV_ICONS: Readonly<
  Record<SettingsNavPath, ComponentType<{ className?: string; strokeWidth?: number }>>
> = {
  general: Settings2,
  archived: Archive,
  providers: Cpu,
  connectors: Cable,
  mcp: Blocks,
  users: Users,
};

function scrollResultIntoView(node: HTMLLIElement | null) {
  node?.scrollIntoView({ block: "nearest" });
}

export function SettingsLayout() {
  const user = useApp((state) => state.user);
  const location = useLocation();
  const navigate = useNavigate();
  const isAdmin = user?.role === "admin";
  const navGroups = useMemo(() => getSettingsNavGroups(isAdmin), [isAdmin]);
  const allItems = useMemo(() => navGroups.flatMap((group) => group.items), [navGroups]);
  const sectionLabel = getSettingsSectionLabel(location.pathname);

  const [query, setQuery] = useState("");
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [activeResultIndex, setActiveResultIndex] = useState(0);
  const desktopSearchRef = useRef<HTMLInputElement>(null);
  const mobileSearchRef = useRef<HTMLInputElement>(null);

  const results = useMemo(() => searchSettingsItems(query, isAdmin), [query, isAdmin]);
  const isSearching = query.trim().length > 0;
  const clampedResultIndex = Math.min(activeResultIndex, Math.max(results.length - 1, 0));

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const isSlash =
        event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey;
      const isFind =
        event.key.toLowerCase() === "f" &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey;
      if (!isSlash && !isFind) return;

      const target = event.target;
      if (
        target instanceof HTMLElement &&
        ((isSlash &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable)) ||
          target.closest('[role="dialog"], [aria-modal="true"]') !== null)
      ) {
        return;
      }

      event.preventDefault();
      if (window.matchMedia("(min-width: 768px)").matches) {
        desktopSearchRef.current?.focus();
        desktopSearchRef.current?.select();
      } else {
        setMobileSearchOpen(true);
        window.requestAnimationFrame(() => {
          mobileSearchRef.current?.focus();
          mobileSearchRef.current?.select();
        });
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const clearSearch = () => {
    setQuery("");
    setActiveResultIndex(0);
  };

  const openSearchResult = (item: SettingsSearchItem) => {
    clearSearch();
    setMobileSearchOpen(false);
    const destination = item.targetId ? `${item.to}#${item.targetId}` : item.to;
    navigate(destination);
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (isSearching) {
        clearSearch();
      } else {
        setMobileSearchOpen(false);
        event.currentTarget.blur();
      }
      return;
    }
    if (results.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveResultIndex((clampedResultIndex + 1) % results.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveResultIndex((clampedResultIndex - 1 + results.length) % results.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const chosen = results[clampedResultIndex];
      if (chosen) openSearchResult(chosen);
    }
  };

  const renderSearchResults = (listId: string) =>
    results.length === 0 ? (
      <p
        role="status"
        className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground"
      >
        没有找到匹配的设置项
      </p>
    ) : (
      <ul
        id={listId}
        role="listbox"
        aria-label="设置搜索结果"
        className="flex flex-col gap-0.5"
      >
        {results.map((item, index) => {
          const slug = item.to.replace(/^\/settings\//, "") as SettingsNavPath;
          const Icon = SETTINGS_NAV_ICONS[slug] ?? Settings2;
          const isSelected = index === clampedResultIndex;
          return (
            <li
              key={item.id}
              role="presentation"
              ref={isSelected ? scrollResultIntoView : undefined}
            >
              <button
                type="button"
                role="option"
                aria-selected={isSelected}
                onMouseMove={() => setActiveResultIndex(index)}
                onClick={() => openSearchResult(item)}
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors outline-none",
                  isSelected
                    ? "bg-sidebar-row-selected text-sidebar-foreground"
                    : "text-sidebar-foreground hover:bg-sidebar-row-hover",
                )}
              >
                <Icon
                  className="size-4 shrink-0 text-sidebar-muted-foreground"
                  strokeWidth={1.75}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium leading-snug">
                    {item.title}
                  </span>
                  <span className="block truncate text-[11px] text-sidebar-muted-foreground">
                    {item.section}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    );

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-background md:flex-row">
      {/* 移动端：紧凑顶部横向导航 + 可展开设置搜索 */}
      <div className="shrink-0 border-b border-sidebar-border bg-sidebar md:hidden">
        <div className="flex items-center gap-1.5 px-2.5 py-2">
          <nav
            aria-label="设置导航"
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {allItems.map((item) => {
              const Icon = SETTINGS_NAV_ICONS[item.to];
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  onClick={() => {
                    clearSearch();
                    setMobileSearchOpen(false);
                  }}
                  className={({ isActive }) =>
                    cn(
                      "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[13px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      isActive
                        ? "bg-sidebar-row-selected font-medium text-sidebar-foreground"
                        : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                    )
                  }
                >
                  <Icon className="size-3.5 shrink-0" strokeWidth={1.75} />
                  <span>{item.label}</span>
                </NavLink>
              );
            })}
          </nav>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={mobileSearchOpen ? "关闭设置搜索" : "搜索设置"}
            aria-expanded={mobileSearchOpen}
            className={cn(
              "shrink-0 text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
              mobileSearchOpen && "bg-sidebar-row-selected text-sidebar-foreground",
            )}
            onClick={() => {
              setMobileSearchOpen((open) => {
                const next = !open;
                if (!next) {
                  clearSearch();
                } else {
                  window.requestAnimationFrame(() => mobileSearchRef.current?.focus());
                }
                return next;
              });
            }}
          >
            {mobileSearchOpen ? <X className="size-4" /> : <Search className="size-4" />}
          </Button>
        </div>

        {mobileSearchOpen ? (
          <div className="border-t border-sidebar-border px-3 py-2.5">
            <div className="flex h-8 items-center gap-2 rounded-lg border border-border/70 bg-background px-2.5">
              <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <input
                ref={mobileSearchRef}
                type="text"
                value={query}
                onChange={(event) => {
                  setQuery(event.currentTarget.value);
                  setActiveResultIndex(0);
                }}
                onKeyDown={handleSearchKeyDown}
                placeholder="搜索设置项…"
                aria-label="搜索设置"
                className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
              />
              {isSearching ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="清除搜索"
                  onClick={() => {
                    clearSearch();
                    mobileSearchRef.current?.focus();
                  }}
                >
                  <X className="size-3" />
                </Button>
              ) : null}
            </div>
            {isSearching ? (
              <div className="mt-2 max-h-60 overflow-y-auto">
                {renderSearchResults("settings-mobile-search-results")}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* 桌面端：对齐 T3 Code SettingsSidebarNav (w-60 + 搜索框 + 分组标题 + 选中态) */}
      <aside className="hidden w-60 shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground md:flex">
        <nav
          aria-label="设置导航"
          className="sidebar-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-2"
        >
          <div className="flex h-8 items-center gap-2 rounded-lg px-2 text-sm text-sidebar-muted-foreground transition-colors focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground">
            <Search
              className="size-4 shrink-0 text-sidebar-muted-foreground/80"
              aria-hidden="true"
            />
            <input
              ref={desktopSearchRef}
              type="text"
              value={query}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                setActiveResultIndex(0);
              }}
              onKeyDown={handleSearchKeyDown}
              placeholder="搜索设置"
              aria-label="搜索设置"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={isSearching && results.length > 0}
              aria-controls={isSearching && results.length > 0 ? "settings-search-results" : undefined}
              className="min-w-0 flex-1 bg-transparent text-sm font-medium text-sidebar-foreground outline-none placeholder:font-normal placeholder:text-sidebar-muted-foreground"
            />
            {isSearching ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="清除设置搜索"
                className="size-5 shrink-0 text-sidebar-muted-foreground hover:text-sidebar-foreground"
                onClick={() => {
                  clearSearch();
                  desktopSearchRef.current?.focus();
                }}
              >
                <X className="size-3" />
              </Button>
            ) : (
              <Kbd className="bg-sidebar-control-surface text-[11px] text-sidebar-muted-foreground">
                /
              </Kbd>
            )}
          </div>

          {isSearching ? (
            renderSearchResults("settings-search-results")
          ) : (
            <div className="flex flex-col gap-4">
              {navGroups.map((group) => (
                <div key={group.id} className="flex flex-col gap-1">
                  <h3
                    id={`settings-nav-group-${group.id}`}
                    className={cn(
                      "px-2.5 text-xs font-medium text-sidebar-muted-foreground/80",
                      group.headingHidden && "sr-only",
                    )}
                  >
                    {group.heading}
                  </h3>
                  <ul
                    role="group"
                    aria-labelledby={`settings-nav-group-${group.id}`}
                    className="flex flex-col gap-0.5"
                  >
                    {group.items.map((item) => {
                      const Icon = SETTINGS_NAV_ICONS[item.to];
                      return (
                        <li key={item.to}>
                          <NavLink
                            to={item.to}
                            className={({ isActive }) =>
                              cn(
                                "group flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                                isActive
                                  ? "bg-sidebar-row-selected font-medium text-sidebar-foreground"
                                  : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                              )
                            }
                          >
                            {({ isActive }) => (
                              <>
                                <Icon
                                  className={cn(
                                    "size-4 shrink-0 transition-colors",
                                    isActive
                                      ? "text-sidebar-foreground"
                                      : "text-sidebar-muted-foreground/80 group-hover:text-sidebar-foreground",
                                  )}
                                  strokeWidth={1.75}
                                />
                                <span className="truncate">{item.label}</span>
                              </>
                            )}
                          </NavLink>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </nav>
      </aside>

      {/* 右侧主内容区：对齐 T3 Code _chat.settings.tsx 顶部面包屑栏 + 居中可滚动容器 */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <header className="hidden h-12 shrink-0 items-center justify-between gap-3 border-b border-border/70 bg-background/95 pr-3 pl-5 backdrop-blur-xs md:flex">
          <nav aria-label="设置路径" className="min-w-0">
            <ol className="flex min-w-0 list-none items-center gap-2.5 p-0 text-sm">
              <li className="shrink-0 font-medium text-muted-foreground">设置</li>
              <li aria-hidden="true" className="shrink-0 text-icon-muted">
                /
              </li>
              <li aria-current="page" className="min-w-0 truncate font-medium text-foreground">
                {sectionLabel}
              </li>
            </ol>
          </nav>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="返回对话"
            title="返回对话"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => navigate("/")}
          >
            <X className="size-4" />
          </Button>
        </header>

        <div
          data-settings-page-scroll=""
          className="min-h-0 min-w-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]"
        >
          <Outlet />
        </div>
      </div>
    </div>
  );
}
