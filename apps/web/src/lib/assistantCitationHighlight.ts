import type { LegendListRef } from "@legendapp/list/react";
import {
  resolveAssistantCitationRange,
  type AssistantCitationData,
} from "./assistantCitations";

const CITATION_HIGHLIGHT_NAME = "cca-assistant-citation";
const CITATION_HIGHLIGHT_OPACITY = "--assistant-citation-highlight-opacity";
const CITATION_PULSE_DURATION_MS = 650;
const CITATION_HIGHLIGHT_HOLD_MS = 1575;
const CITATION_HIGHLIGHT_FADE_MS = 450;
const CITATION_HIGHLIGHT_TOTAL_MS =
  1.5 * CITATION_PULSE_DURATION_MS + CITATION_HIGHLIGHT_HOLD_MS + CITATION_HIGHLIGHT_FADE_MS;
const CITATION_HIGHLIGHT_PEAK = 1;

interface CustomHighlightRegistry {
  get(name: string): unknown;
  set(name: string, highlight: unknown): void;
  delete(name: string): boolean;
}

function getHighlightRegistry(view: Window | null): CustomHighlightRegistry | null {
  if (!view) return null;
  const cssObj = (view as unknown as { CSS?: { highlights?: CustomHighlightRegistry } }).CSS;
  return cssObj?.highlights ?? null;
}

function createCustomHighlight(view: Window | null, range: Range): unknown | null {
  if (!view) return null;
  const HighlightCtor = (view as unknown as { Highlight?: new (...ranges: Range[]) => unknown })
    .Highlight;
  if (!HighlightCtor) return null;
  return new HighlightCtor(range);
}

export function clearAssistantCitationHighlight(doc: Document = document) {
  const registry = getHighlightRegistry(doc.defaultView);
  registry?.delete(CITATION_HIGHLIGHT_NAME);
  for (const el of doc.querySelectorAll<HTMLElement>("[data-citation-highlighted]")) {
    delete el.dataset.citationHighlighted;
    el.style.removeProperty(CITATION_HIGHLIGHT_OPACITY);
  }
}

function findCitationSourceElement(viewport: HTMLElement, messageId: string): HTMLElement | null {
  for (const el of viewport.querySelectorAll<HTMLElement>("[data-assistant-citation-source]")) {
    if (el.dataset.assistantCitationSource === messageId) return el;
  }
  return null;
}

/**
 * 对齐 t3code-chinese AssistantCitationSource.tsx：
 * 1. 先让虚拟列表滚动并挂载目标助手消息 DOM；
 * 2. 使用 resolveAssistantCitationRange 解析跨行/跨行内代码/跨列表项的精确 DOM Range；
 * 3. 若精确选区不在视口舒适区域内，先精调滚动到视口上 1/3 并等滚动到位；
 * 4. 再通过 CSS Custom Highlight API + Web Animations API 对精确选区执行「双闪 + 停留 + 渐隐」脉冲高亮。
 */
export function startAssistantCitationReveal({
  viewport,
  list,
  targetIndex,
  messageId,
  citation,
  onComplete,
}: {
  viewport: HTMLElement;
  list: LegendListRef;
  targetIndex: number;
  messageId: string;
  citation: AssistantCitationData;
  onComplete?: () => void;
}): () => void {
  const reducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const scrollNode = list.getScrollableNode();
  const doc = viewport.ownerDocument;
  const view = doc.defaultView;
  const registry = getHighlightRegistry(view);

  let stopped = false;
  let initialScrollIssued = false;
  let scrolledFine = false;
  let scrolling = false;
  let highlighted: unknown | null = null;
  let activeRoot: HTMLElement | null = null;
  let ownedRange: Range | null = null;
  let selectedFallback: { range: Range; snapshot: Range } | null = null;
  let pulseAnimation: Animation | null = null;
  let pulseStartedAt: number | null = null;
  let rafId: number | null = null;
  let fallbackTimerId: number | null = null;
  let giveUpTimerId: number | null = null;

  const ownsSelection = (selection: Selection | null) =>
    selectedFallback !== null &&
    selection?.rangeCount === 1 &&
    selection.getRangeAt(0) === selectedFallback.range &&
    selectedFallback.range.startContainer === selectedFallback.snapshot.startContainer &&
    selectedFallback.range.startOffset === selectedFallback.snapshot.startOffset &&
    selectedFallback.range.endContainer === selectedFallback.snapshot.endContainer &&
    selectedFallback.range.endOffset === selectedFallback.snapshot.endOffset;

  const clearPaint = () => {
    if (highlighted && registry?.get(CITATION_HIGHLIGHT_NAME) === highlighted) {
      registry.delete(CITATION_HIGHLIGHT_NAME);
    }
    highlighted = null;
    ownedRange = null;
    if (selectedFallback) {
      const selection = doc.getSelection();
      if (ownsSelection(selection)) selection?.removeRange(selectedFallback.range);
      selectedFallback = null;
    }
    if (activeRoot) {
      delete activeRoot.dataset.citationHighlighted;
      activeRoot.style.removeProperty(CITATION_HIGHLIGHT_OPACITY);
      activeRoot = null;
    }
  };

  const finish = () => {
    if (stopped) return;
    dispose();
    onComplete?.();
  };

  const startPulse = (root: HTMLElement) => {
    if (pulseAnimation) return;
    pulseStartedAt ??= performance.now();
    const at = (ms: number) => ms / CITATION_HIGHLIGHT_TOTAL_MS;
    const holdEnd = at(CITATION_HIGHLIGHT_TOTAL_MS - CITATION_HIGHLIGHT_FADE_MS);

    if (typeof root.animate === "function") {
      try {
        pulseAnimation = root.animate(
          reducedMotion
            ? [
                { offset: 0, [CITATION_HIGHLIGHT_OPACITY]: CITATION_HIGHLIGHT_PEAK },
                { offset: holdEnd, [CITATION_HIGHLIGHT_OPACITY]: CITATION_HIGHLIGHT_PEAK },
                { offset: 1, [CITATION_HIGHLIGHT_OPACITY]: 0 },
              ]
            : [
                { offset: 0, [CITATION_HIGHLIGHT_OPACITY]: 0 },
                {
                  offset: at(CITATION_PULSE_DURATION_MS * 0.5),
                  [CITATION_HIGHLIGHT_OPACITY]: CITATION_HIGHLIGHT_PEAK,
                },
                { offset: at(CITATION_PULSE_DURATION_MS), [CITATION_HIGHLIGHT_OPACITY]: 0 },
                {
                  offset: at(CITATION_PULSE_DURATION_MS * 1.5),
                  [CITATION_HIGHLIGHT_OPACITY]: CITATION_HIGHLIGHT_PEAK,
                },
                { offset: holdEnd, [CITATION_HIGHLIGHT_OPACITY]: CITATION_HIGHLIGHT_PEAK },
                { offset: 1, [CITATION_HIGHLIGHT_OPACITY]: 0 },
              ],
          { duration: CITATION_HIGHLIGHT_TOTAL_MS, easing: "ease-in-out" },
        );
        pulseAnimation.id = "cca-assistant-citation-pulse";
        pulseAnimation.currentTime = Math.max(0, performance.now() - pulseStartedAt);
        void pulseAnimation.finished.then(finish, () => {});
        return;
      } catch {
        // 某些环境不支持自定义属性 WAAPI 时走定时器兜底
      }
    }

    root.style.setProperty(CITATION_HIGHLIGHT_OPACITY, String(CITATION_HIGHLIGHT_PEAK));
    fallbackTimerId = window.setTimeout(() => {
      root.style.removeProperty(CITATION_HIGHLIGHT_OPACITY);
      finish();
    }, CITATION_HIGHLIGHT_TOTAL_MS);
  };

  const applyHighlight = () => {
    rafId = null;
    if (stopped || scrolling) return;
    if (
      pulseStartedAt !== null &&
      performance.now() - pulseStartedAt >= CITATION_HIGHLIGHT_TOTAL_MS
    ) {
      finish();
      return;
    }

    const root = findCitationSourceElement(viewport, messageId);
    if (!root || !root.isConnected) {
      if (!initialScrollIssued) {
        initialScrollIssued = true;
        scrolling = true;
        void Promise.resolve(
          list.scrollToIndex({
            index: targetIndex,
            animated: !reducedMotion,
            viewPosition: 0.25,
          }),
        ).finally(() => {
          scrolling = false;
          if (!stopped) schedule();
        });
      }
      return;
    }

    const range = resolveAssistantCitationRange(root, citation);
    const targetRect = (range ?? root).getBoundingClientRect();
    if (targetRect.height <= 0) return;

    // 精调滚动：先让被引用片段落入视口上 1/3，等滚动到位再开始闪烁，避免动画在视口外播完
    if (!scrolledFine && scrollNode instanceof HTMLElement && scrollNode.clientHeight > 0) {
      const scrollRect = scrollNode.getBoundingClientRect();
      const desiredTop = scrollRect.top + Math.min(120, scrollNode.clientHeight / 3);
      const outOfComfortableBand =
        targetRect.top < scrollRect.top + 32 || targetRect.bottom > scrollRect.bottom - 32;
      if (outOfComfortableBand) {
        const nextOffset = Math.max(
          0,
          Math.min(
            scrollNode.scrollHeight - scrollNode.clientHeight,
            scrollNode.scrollTop + targetRect.top - desiredTop,
          ),
        );
        if (Math.abs(nextOffset - scrollNode.scrollTop) > 2) {
          scrolledFine = true;
          scrolling = true;
          void Promise.resolve(
            list.scrollToOffset({
              offset: nextOffset,
              animated: !reducedMotion,
            }),
          ).finally(() => {
            scrolling = false;
            if (!stopped) schedule();
          });
          return;
        }
      }
      scrolledFine = true;
    }

    if (!range) {
      finish();
      return;
    }

    if (giveUpTimerId !== null) {
      window.clearTimeout(giveUpTimerId);
      giveUpTimerId = null;
    }

    if (activeRoot && activeRoot !== root) {
      delete activeRoot.dataset.citationHighlighted;
      activeRoot.style.removeProperty(CITATION_HIGHLIGHT_OPACITY);
    }
    activeRoot = root;

    const nextHighlight = createCustomHighlight(view, range);
    if (nextHighlight && registry) {
      highlighted = nextHighlight;
      registry.set(CITATION_HIGHLIGHT_NAME, nextHighlight);
      ownedRange = range;
      root.dataset.citationHighlighted = "true";
    } else {
      const selection = doc.getSelection();
      if (selection && (!selectedFallback || ownsSelection(selection))) {
        selection.removeAllRanges();
        selection.addRange(range);
        selectedFallback = { range: selection.getRangeAt(0), snapshot: range.cloneRange() };
        ownedRange = range;
        root.dataset.citationHighlighted = "true";
      } else {
        finish();
        return;
      }
    }

    startPulse(root);
  };

  const schedule = () => {
    if (stopped || rafId !== null) return;
    rafId = window.requestAnimationFrame(applyHighlight);
  };

  const observer = new MutationObserver(() => {
    if (stopped) return;
    if (
      ownedRange &&
      activeRoot &&
      (ownedRange.collapsed ||
        !activeRoot.contains(ownedRange.startContainer) ||
        !activeRoot.contains(ownedRange.endContainer))
    ) {
      clearPaint();
    }
    schedule();
  });
  observer.observe(viewport, { childList: true, subtree: true, characterData: true });

  // 如果虚拟列表超过 4 秒仍未挂载目标行，自动清理避免泄漏
  giveUpTimerId = window.setTimeout(finish, 4000);
  schedule();

  const dispose = () => {
    if (stopped) return;
    stopped = true;
    observer.disconnect();
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (fallbackTimerId !== null) {
      window.clearTimeout(fallbackTimerId);
      fallbackTimerId = null;
    }
    if (giveUpTimerId !== null) {
      window.clearTimeout(giveUpTimerId);
      giveUpTimerId = null;
    }
    if (pulseAnimation) {
      pulseAnimation.cancel();
      pulseAnimation = null;
    }
    clearPaint();
  };

  return dispose;
}
