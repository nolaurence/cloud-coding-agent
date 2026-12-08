import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Search } from "lucide-react";
import { Popover } from "radix-ui";
import type { Workspace } from "@cca/protocol";
import { cn } from "../lib/utils";
import "./composer.css";

const BADGE_PALETTE = [
  "bg-sky-100 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300",
  "bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300",
  "bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300",
  "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300",
  "bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300",
  "bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300",
  "bg-teal-100 text-teal-700 dark:bg-teal-500/20 dark:text-teal-300",
  "bg-slate-200/80 text-slate-700 dark:bg-slate-500/25 dark:text-slate-300",
] as const;

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

function workspaceBadgeText(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "W";
  const segments = trimmed.split(/[\s\-_./]+/).filter(Boolean);
  if (segments.length >= 2) {
    const first = Array.from(segments[0]!)[0] ?? "";
    const last = Array.from(segments[segments.length - 1]!)[0] ?? "";
    return `${first}${last}`.toUpperCase();
  }
  const chars = Array.from(trimmed);
  if (CJK_RE.test(chars[0] ?? "")) {
    return chars[0]!;
  }
  return chars.slice(0, 2).join("").toUpperCase();
}

function workspaceBadgeClass(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) | 0;
  }
  return BADGE_PALETTE[Math.abs(hash) % BADGE_PALETTE.length]!;
}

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
          className="inline-block max-w-full cursor-pointer truncate border-0 bg-transparent p-0 text-inherit decoration-current decoration-[1.75px] underline-offset-[5px] hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:underline disabled:cursor-default disabled:opacity-50 disabled:no-underline sm:max-w-[360px]"
        >
          {current?.name ?? "选择工作区"}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="composer-popover w-[272px] max-w-[calc(100vw-24px)] rounded-xl p-1.5"
          side="bottom"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          aria-label="工作区列表"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            searchRef.current?.focus({ preventScroll: true });
          }}
        >
          <div className="mx-1 mb-1 flex items-center gap-2 border-b border-border px-1.5 py-2 transition-colors focus-within:border-ring">
            <Search
              className="size-4 shrink-0 text-muted-foreground"
              strokeWidth={1.8}
              aria-hidden="true"
            />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索工作区…"
              aria-label="搜索工作区"
              className="w-full min-w-0 bg-transparent text-[13.5px] leading-5 text-foreground placeholder:text-muted-foreground focus:outline-none"
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  listRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
                } else if (event.key === "Enter" && filtered.length > 0) {
                  event.preventDefault();
                  const target = query.trim()
                    ? filtered[0]!
                    : (filtered.find((project) => project.id === current?.id) ?? filtered[0]!);
                  setOpen(false);
                  onChange(target.id);
                }
              }}
            />
          </div>
          <div
            ref={listRef}
            role="listbox"
            aria-label="工作区"
            className="max-h-[280px] space-y-0.5 overflow-y-auto overscroll-contain pt-0.5"
            onKeyDown={(event) => {
              if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const buttons = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
              );
              if (buttons.length === 0) return;
              const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
              if (event.key === "ArrowUp" && index === 0) {
                searchRef.current?.focus();
                return;
              }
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
                    "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-2 text-left text-[13.5px] leading-5 transition-colors hover:bg-accent/70 focus-visible:bg-accent/70 focus-visible:outline-none disabled:cursor-default disabled:opacity-50",
                    selected ? "bg-accent/70 font-medium text-foreground" : "text-foreground/90",
                  )}
                >
                  <span
                    className={cn(
                      "inline-flex size-5 shrink-0 select-none items-center justify-center rounded-[5px] text-[10px] font-semibold leading-none tracking-tight",
                      workspaceBadgeClass(project.name),
                    )}
                    aria-hidden="true"
                  >
                    {workspaceBadgeText(project.name)}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{project.name}</span>
                  {selected && (
                    <Check className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  )}
                </button>
              );
            })}
            {filtered.length === 0 && (
              <div className="px-2.5 py-4 text-center text-[12.5px] text-muted-foreground">
                未找到匹配的工作区
              </div>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
