import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessagesSquare, Quote, Volume2 } from "lucide-react";
import {
  extractSelectionContext,
  type AssistantCitationData,
} from "../../lib/assistantCitations";

export interface AssistantSelectionPayload extends AssistantCitationData {
  readonly messageId: string;
}

const MAX_CITATION_LENGTH = 2400;

interface CapturedSelection {
  readonly messageId: string;
  readonly text: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly rect: DOMRect;
  readonly bounds: DOMRect;
}

function captureAssistantSelection(viewport: HTMLElement): CapturedSelection | null {
  const native = window.getSelection();
  if (!native || native.isCollapsed || native.rangeCount === 0) return null;
  const text = native.toString().trim();
  if (!text) return null;

  const range = native.getRangeAt(0);
  const startEl =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as HTMLElement)
      : range.startContainer.parentElement;
  const endEl =
    range.endContainer.nodeType === Node.ELEMENT_NODE
      ? (range.endContainer as HTMLElement)
      : range.endContainer.parentElement;
  if (!startEl || !endEl) return null;

  const startSource = startEl.closest<HTMLElement>("[data-assistant-citation-source]");
  const endSource = endEl.closest<HTMLElement>("[data-assistant-citation-source]");
  if (!startSource || startSource !== endSource || !viewport.contains(startSource)) return null;

  const messageId = startSource.dataset.assistantCitationSource;
  if (!messageId) return null;

  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;

  const bounds = viewport.getBoundingClientRect();
  const visible =
    rect.bottom > bounds.top + 4 &&
    rect.top < bounds.bottom - 4 &&
    rect.right > bounds.left + 4 &&
    rect.left < bounds.right - 4;
  if (!visible) return null;

  const context = extractSelectionContext(startSource, range);
  if (!context) return null;

  return {
    messageId,
    text: context.text,
    prefix: context.prefix,
    suffix: context.suffix,
    rect,
    bounds,
  };
}

/**
 * 对齐 t3code-chinese AssistantSelectionToolbar + AssistantSelectionMenu：
 * 在助手回复内划选文字后，于选区旁浮现「引用」「侧边对话追问」「从此处朗读」操作栏。
 */
export function AssistantSelectionToolbar({
  viewport,
  onCite,
  onAskInSideChat,
  onReadFromHere,
}: {
  viewport: HTMLElement | null;
  onCite?: (selection: AssistantSelectionPayload) => void;
  onAskInSideChat?: (selection: AssistantSelectionPayload) => void;
  onReadFromHere?: (selection: AssistantSelectionPayload) => void;
}) {
  const [captured, setCaptured] = useState<CapturedSelection | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const pointerDownRef = useRef(false);

  const hasAnyAction = Boolean(onCite || onAskInSideChat || onReadFromHere);

  useEffect(() => {
    if (!viewport || !hasAnyAction) {
      setCaptured(null);
      return;
    }

    let raf = 0;
    const sync = () => {
      if (pointerDownRef.current) return;
      setCaptured(captureAssistantSelection(viewport));
    };
    const scheduleSync = () => {
      window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(sync);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (toolbarRef.current?.contains(event.target as Node)) return;
      pointerDownRef.current = true;
      setCaptured(null);
    };
    const onPointerUp = () => {
      if (!pointerDownRef.current) return;
      pointerDownRef.current = false;
      scheduleSync();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setCaptured(null);
      }
    };
    const onScroll = () => setCaptured(null);

    document.addEventListener("selectionchange", scheduleSync);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("keydown", onKeyDown);
    viewport.addEventListener("scroll", onScroll, true);

    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener("selectionchange", scheduleSync);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerUp, true);
      document.removeEventListener("keydown", onKeyDown);
      viewport.removeEventListener("scroll", onScroll, true);
    };
  }, [hasAnyAction, viewport]);

  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !captured) return;
    const margin = 8;
    const toolbarWidth = toolbar.offsetWidth;
    const toolbarHeight = toolbar.offsetHeight;
    const centerX = captured.rect.left + captured.rect.width / 2;
    const clampedX = Math.max(
      margin,
      Math.min(window.innerWidth - toolbarWidth - margin, centerX - toolbarWidth / 2),
    );
    const preferredTop = captured.rect.top - toolbarHeight - 8;
    const fallbackTop = captured.rect.bottom + 8;
    const clampedY =
      preferredTop >= Math.max(margin, captured.bounds.top + 4)
        ? preferredTop
        : Math.min(window.innerHeight - toolbarHeight - margin, fallbackTop);

    toolbar.style.left = `${Math.round(clampedX)}px`;
    toolbar.style.top = `${Math.round(clampedY)}px`;
  });

  if (!captured || !hasAnyAction) return null;

  const tooLong = captured.text.length > MAX_CITATION_LENGTH;
  const clearAndDismiss = () => {
    window.getSelection()?.removeAllRanges();
    setCaptured(null);
  };

  const payload: AssistantSelectionPayload = {
    messageId: captured.messageId,
    text: captured.text,
    prefix: captured.prefix,
    suffix: captured.suffix,
  };

  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label="选中文本操作"
      data-thread-find-ignore=""
      onPointerDown={(event) => event.preventDefault()}
      className="fixed z-50 flex flex-wrap items-center gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
    >
      {onCite && (
        <button
          type="button"
          disabled={tooLong}
          onClick={() => {
            onCite(payload);
            clearAndDismiss();
          }}
          className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-45"
        >
          <Quote className="size-3.5 text-muted-foreground" aria-hidden="true" />
          <span>{tooLong ? "选区过长" : "引用"}</span>
        </button>
      )}
      {onAskInSideChat && (
        <button
          type="button"
          disabled={tooLong}
          onClick={() => {
            onAskInSideChat(payload);
            clearAndDismiss();
          }}
          className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-45"
        >
          <MessagesSquare className="size-3.5 text-muted-foreground" aria-hidden="true" />
          <span>侧边对话追问</span>
        </button>
      )}
      {onReadFromHere && (
        <button
          type="button"
          onClick={() => {
            onReadFromHere(payload);
            clearAndDismiss();
          }}
          className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent"
        >
          <Volume2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
          <span>从此处朗读</span>
        </button>
      )}
    </div>,
    document.body,
  );
}
