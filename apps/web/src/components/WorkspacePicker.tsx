import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Folder, Search } from "lucide-react";
import { Popover } from "radix-ui";
import type { Workspace } from "@cca/protocol";
import { cn } from "../lib/utils";
import "./composer.css";

const SEARCH_THRESHOLD = 6;

export function WorkspacePicker({
  projects,
  value,
  onChange,
  disabled = false,
}: {
  projects: readonly Workspace[];
  value: string;
  onChange: (projectId: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const current = projects.find((project) => project.id === value) ?? projects[0];
  const showSearch = projects.length >= SEARCH_THRESHOLD;
  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return projects;
    return projects.filter((project) => project.name.toLowerCase().includes(keyword));
  }, [projects, query]);

  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  return (
    <Popover.Root open={open} onOpenChange={(next) => setOpen(next && !disabled)}>
      <Popover.Trigger asChild>
        <button
          type="button"
          aria-label="选择工作区"
          aria-haspopup="listbox"
          title={current ? `切换工作区：${current.name}` : "选择工作区"}
          disabled={disabled || projects.length === 0}
          className="group inline-flex max-w-[260px] items-center gap-1.5 rounded-xl border-[0.5px] border-line-2 bg-panel px-2.5 py-1 align-middle text-[18px] font-medium leading-6 text-label-1 shadow-[0_1px_2px_rgb(17_24_39/5%)] transition-[background-color,border-color,color] duration-150 hover:border-line-3 hover:bg-hover-solid focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:border-line-3 data-[state=open]:bg-hover-solid disabled:opacity-50 dark:bg-card dark:shadow-[0_1px_2px_rgb(0_0_0/20%)] dark:hover:bg-accent dark:data-[state=open]:bg-accent"
        >
          <Folder
            className="size-4 shrink-0 text-label-3 transition-colors group-hover:text-label-2 group-data-[state=open]:text-label-2"
            strokeWidth={1.8}
            aria-hidden="true"
          />
          <span className="min-w-0 truncate">{current?.name ?? "选择工作区"}</span>
          <ChevronDown
            className="size-3.5 shrink-0 text-label-3 transition-transform duration-150 group-data-[state=open]:rotate-180"
            aria-hidden="true"
          />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="composer-popover w-[280px] max-w-[calc(100vw-24px)] p-1.5"
          side="bottom"
          align="center"
          sideOffset={8}
          collisionPadding={12}
          aria-label="工作区列表"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (showSearch) {
              searchRef.current?.focus();
              return;
            }
            const selected =
              listRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]:not(:disabled)') ??
              listRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)");
            selected?.focus({ preventScroll: true });
          }}
        >
          <div className="px-2.5 pb-1.5 pt-1 text-[12px] font-medium text-muted-foreground">
            选择工作区
          </div>
          {showSearch && (
            <div className="relative mb-1.5 px-1">
              <Search
                className="pointer-events-none absolute left-3.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <input
                ref={searchRef}
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索工作区…"
                aria-label="搜索工作区"
                className="h-8 w-full rounded-lg border-[0.5px] border-line-2 bg-background pl-8 pr-2.5 text-[12.5px] text-foreground placeholder:text-muted-foreground focus:border-line-3 focus:outline-none"
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    listRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
                  } else if (event.key === "Enter" && filtered.length === 1) {
                    event.preventDefault();
                    setOpen(false);
                    onChange(filtered[0]!.id);
                  }
                }}
              />
            </div>
          )}
          <div
            ref={listRef}
            role="listbox"
            aria-label="工作区"
            className="max-h-[280px] overflow-y-auto overscroll-contain"
            onKeyDown={(event) => {
              if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const buttons = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
              );
              if (buttons.length === 0) return;
              const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
              const next =
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? buttons.length - 1
                    : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
              buttons[next]?.focus();
            }}
          >
            {filtered.map((project) => {
              const selected = project.id === current?.id;
              return (
                <button
                  key={project.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={disabled}
                  onClick={() => {
                    setOpen(false);
                    onChange(project.id);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] leading-5 transition-colors hover:bg-accent/70 focus-visible:bg-accent/70 focus-visible:outline-none disabled:opacity-50",
                    selected ? "bg-accent/45 font-medium text-foreground" : "text-label-2",
                  )}
                >
                  <Folder
                    className={cn("size-4 shrink-0", selected ? "text-foreground" : "text-muted-foreground")}
                    strokeWidth={1.8}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate">{project.name}</span>
                  {selected && <Check className="size-4 shrink-0 text-foreground" aria-hidden="true" />}
                </button>
              );
            })}
            {filtered.length === 0 && (
              <div className="px-2.5 py-4 text-center text-[12px] text-muted-foreground">
                未找到匹配的工作区
              </div>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
