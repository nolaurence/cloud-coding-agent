import { useEffect, useRef, type KeyboardEvent } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { cn } from "../../lib/utils";
import { formatThreadFindCount, type ThreadFindMatch } from "../../lib/threadFind";

const MATCH_HIGHLIGHT_NAME = "cca-find-match";
const ACTIVE_HIGHLIGHT_NAME = "cca-find-active";

interface CustomHighlightRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): boolean;
}

function getHighlightRegistry(): CustomHighlightRegistry | null {
  if (typeof window === "undefined") return null;
  const cssObj = (window as unknown as { CSS?: { highlights?: CustomHighlightRegistry } }).CSS;
  return cssObj?.highlights ?? null;
}

function createHighlight(ranges: Range[]): unknown | null {
  const HighlightCtor = (window as unknown as { Highlight?: new (...ranges: Range[]) => unknown })
    .Highlight;
  if (!HighlightCtor || ranges.length === 0) return null;
  return new HighlightCtor(...ranges);
}

export function clearThreadFindHighlights() {
  const registry = getHighlightRegistry();
  if (!registry) return;
  registry.delete(MATCH_HIGHLIGHT_NAME);
  registry.delete(ACTIVE_HIGHLIGHT_NAME);
}

/**
 * 使用浏览器原生 CSS Custom Highlight API 对当前已挂载行中的匹配文本着色，
 * 不修改任何 React DOM 节点。返回当前激活匹配对应的 Range（便于精确滚动到居中）。
 */
export function applyThreadFindHighlights(
  container: HTMLElement | null,
  query: string,
  activeMatch: ThreadFindMatch | null,
): Range | null {
  const registry = getHighlightRegistry();
  const normalized = query.trim().toLowerCase();
  if (!container || !normalized) {
    clearThreadFindHighlights();
    return null;
  }

  const allRanges: Range[] = [];
  let activeRange: Range | null = null;
  const rows = container.querySelectorAll<HTMLElement>("[data-timeline-row-id]");

  for (const rowEl of rows) {
    const rowId = rowEl.dataset.timelineRowId;
    if (!rowId) continue;
    let occurrenceInRow = 0;
    const walker = document.createTreeWalker(rowEl, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const parent = node.parentElement;
      if (parent && !parent.closest("[data-thread-find-ignore]")) {
        const text = node.textContent ?? "";
        const lower = text.toLowerCase();
        let offset = 0;
        while (offset <= lower.length - normalized.length) {
          const found = lower.indexOf(normalized, offset);
          if (found < 0) break;
          const range = document.createRange();
          range.setStart(node, found);
          range.setEnd(node, found + normalized.length);
          if (
            activeMatch &&
            activeMatch.rowId === rowId &&
            activeMatch.occurrenceInRow === occurrenceInRow
          ) {
            activeRange = range;
          } else {
            allRanges.push(range);
          }
          occurrenceInRow += 1;
          offset = found + normalized.length;
        }
      }
      node = walker.nextNode();
    }
  }

  if (registry) {
    const allHighlight = createHighlight(allRanges);
    if (allHighlight) registry.set(MATCH_HIGHLIGHT_NAME, allHighlight);
    else registry.delete(MATCH_HIGHLIGHT_NAME);

    const activeHighlight = activeRange ? createHighlight([activeRange]) : null;
    if (activeHighlight) registry.set(ACTIVE_HIGHLIGHT_NAME, activeHighlight);
    else registry.delete(ACTIVE_HIGHLIGHT_NAME);
  }

  return activeRange;
}

/** 对齐 t3code-chinese ThreadFindBar：右上角悬浮查找条，支持 Enter / Shift+Enter / Esc 快捷键。 */
export function ThreadFindBar({
  open,
  query,
  matchCount,
  activeIndex,
  focusRequestId,
  onQueryChange,
  onStep,
  onClose,
}: {
  open: boolean;
  query: string;
  matchCount: number;
  activeIndex: number;
  focusRequestId: number;
  onQueryChange: (query: string) => void;
  onStep: (delta: 1 | -1) => void;
  onClose: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [open, focusRequestId]);

  if (!open) return null;

  const hasQuery = query.trim().length > 0;
  const noResults = hasQuery && matchCount === 0;
  const countLabel = hasQuery ? formatThreadFindCount(activeIndex, matchCount) : "";
  const navigationDisabled = matchCount === 0;

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      onStep(event.shiftKey ? -1 : 1);
    }
  };

  return (
    <div
      data-thread-find-bar=""
      data-thread-find-ignore=""
      className="absolute right-3 top-3 z-40 w-[min(20rem,calc(100%-1.5rem))]"
    >
      <div
        role="search"
        aria-label="在对话中查找"
        className="flex h-9 w-full items-center gap-1 rounded-xl border border-border bg-popover/95 pl-2.5 pr-1 text-popover-foreground shadow-lg backdrop-blur-md focus-within:border-ring/70 focus-within:ring-2 focus-within:ring-ring/25"
      >
        <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          value={query}
          maxLength={200}
          spellCheck={false}
          autoComplete="off"
          aria-label="在对话中查找"
          placeholder="在当前对话中查找…"
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={onKeyDown}
          className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-placeholder focus:outline-none [&::-webkit-search-cancel-button]:hidden"
        />
        {countLabel && (
          <span
            aria-live="polite"
            className={cn(
              "min-w-9 text-center text-[11px] tabular-nums",
              noResults ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {countLabel}
          </span>
        )}
        <button
          type="button"
          aria-label="上一个匹配"
          title="上一个匹配 (Shift+Enter)"
          disabled={navigationDisabled}
          onClick={() => onStep(-1)}
          className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
        >
          <ChevronUp className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label="下一个匹配"
          title="下一个匹配 (Enter)"
          disabled={navigationDisabled}
          onClick={() => onStep(1)}
          className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
        >
          <ChevronDown className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label="关闭查找"
          title="关闭查找 (Esc)"
          onClick={onClose}
          className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
