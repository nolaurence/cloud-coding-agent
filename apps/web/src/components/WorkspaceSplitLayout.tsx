import { type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useResizableWidth } from "../hooks/useResizableWidth";
import { RightPanelResizeHandle } from "./RightPanelResizeHandle";

const RIGHT_PANEL_WIDTH_STORAGE_KEY = "cloud-coding-agent:right-panel-width";
const RIGHT_PANEL_DEFAULT_WIDTH = 540;
const RIGHT_PANEL_MIN_WIDTH = 320;
const RIGHT_PANEL_MAX_WIDTH = 1400;
const RIGHT_PANEL_MAX_FRACTION = 0.7;
const CHAT_COLUMN_MIN_WIDTH = 400;
const RESIZE_HANDLE_WIDTH = 8;

export function WorkspaceSplitLayout({
  panelAvailable,
  panelOpen,
  panelPlacement,
  panelKey,
  panel,
  onLayoutMeasure,
  children,
}: {
  panelAvailable: boolean;
  panelOpen: boolean;
  panelPlacement: "left" | "right";
  panelKey: string;
  panel: ReactNode;
  onLayoutMeasure?: (sizes: { layoutWidth: number; conversationWidth: number }) => void;
  children: ReactNode;
}) {
  const [layoutWidth, setLayoutWidth] = useState(0);
  const [mountedKey, setMountedKey] = useState<string | null>(() => (panelOpen ? panelKey : null));
  const layoutRef = useRef<HTMLDivElement>(null);
  const conversationRef = useRef<HTMLDivElement>(null);
  const measureCallbackRef = useRef(onLayoutMeasure);
  measureCallbackRef.current = onLayoutMeasure;

  useEffect(() => {
    if (panelOpen && panelAvailable) {
      setMountedKey(panelKey);
    }
  }, [panelAvailable, panelKey, panelOpen]);

  const panelMaxWidth = useMemo(() => {
    if (layoutWidth === 0) return RIGHT_PANEL_DEFAULT_WIDTH;
    return Math.max(
      RIGHT_PANEL_MIN_WIDTH,
      Math.min(
        RIGHT_PANEL_MAX_WIDTH,
        Math.floor(layoutWidth * RIGHT_PANEL_MAX_FRACTION),
        layoutWidth - CHAT_COLUMN_MIN_WIDTH - RESIZE_HANDLE_WIDTH,
      ),
    );
  }, [layoutWidth]);

  const { width: panelWidth, resizing, handlers: resizeHandlers } = useResizableWidth({
    storageKey: RIGHT_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth: RIGHT_PANEL_DEFAULT_WIDTH,
    minWidth: RIGHT_PANEL_MIN_WIDTH,
    maxWidth: panelMaxWidth,
    edge: panelPlacement === "right" ? "left" : "right",
  });

  useEffect(() => {
    const element = layoutRef.current;
    if (!element) return;
    const measure = () => {
      const nextLayout = Math.floor(element.getBoundingClientRect().width);
      const nextConversation = Math.floor(conversationRef.current?.getBoundingClientRect().width ?? 0);
      setLayoutWidth(nextLayout);
      measureCallbackRef.current?.({ layoutWidth: nextLayout, conversationWidth: nextConversation });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (conversationRef.current) observer.observe(conversationRef.current);
    return () => observer.disconnect();
  }, []);

  const shouldRenderPanel = panelAvailable && (panelOpen || mountedKey === panelKey);

  return (
    <div ref={layoutRef} className="flex h-full min-h-0 min-w-0 overflow-hidden">
      <div
        ref={conversationRef}
        className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${panelAvailable && panelPlacement === "left" ? "lg:order-last" : ""}`}
      >
        {children}
      </div>
      {panelAvailable && (
        <>
          {panelOpen && (
            <RightPanelResizeHandle
              handlers={resizeHandlers}
              width={panelWidth}
              minWidth={RIGHT_PANEL_MIN_WIDTH}
              maxWidth={panelMaxWidth}
              resizing={resizing}
              placement={panelPlacement}
            />
          )}
          <div
            id="thread-workspace-panel"
            aria-hidden={!panelOpen}
            className={panelOpen
              ? `fixed inset-0 z-40 w-full min-w-0 overflow-hidden bg-background lg:static lg:z-auto ${panelPlacement === "right" ? "lg:order-last lg:border-l" : "lg:order-first lg:border-r"} lg:w-[var(--right-panel-width)] lg:shrink-0 lg:border-border ${resizing ? "[&_iframe]:pointer-events-none" : ""}`
              : "hidden"}
            style={{ "--right-panel-width": `${panelWidth}px` } as CSSProperties}
          >
            {shouldRenderPanel ? panel : null}
          </div>
        </>
      )}
    </div>
  );
}
