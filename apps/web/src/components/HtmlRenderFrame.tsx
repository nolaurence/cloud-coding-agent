import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Maximize2, PanelRight, RefreshCw, X } from "lucide-react";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_CONTAIN_SCROLL_FRAGMENT,
  htmlRenderFrameHeight,
  htmlRenderResult,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  readHtmlRenderContentHeight,
  readHtmlRenderImageRequest,
  readHtmlRenderLinkRequest,
  type HtmlRenderImage,
  type HtmlRenderReference,
} from "@cca/protocol";
import { Button } from "@/components/ui/button";
import { useHtmlRenderTheme } from "../hooks/useHtmlRenderTheme";
import { issueHtmlRenderTicket } from "../lib/client";
import { cn } from "../lib/utils";

export interface HtmlRenderPreviewTarget {
  readonly threadId: string;
  readonly htmlRender: HtmlRenderReference;
  readonly shareToken?: string;
}

const MIN_TICKET_LIFE_MS = 2 * 60_000;
const MAX_MEASURED_CONTENT_HEIGHTS = 200;
const measuredContentHeights = new Map<string, number>();

function rememberContentHeight(id: string, height: number) {
  measuredContentHeights.delete(id);
  measuredContentHeights.set(id, height);
  if (measuredContentHeights.size > MAX_MEASURED_CONTENT_HEIGHTS) {
    const oldest = measuredContentHeights.keys().next().value;
    if (oldest !== undefined) measuredContentHeights.delete(oldest);
  }
}

function ImageLightbox({
  images,
  index,
  onClose,
}: {
  images: ReadonlyArray<HtmlRenderImage>;
  index: number;
  onClose: () => void;
}) {
  const [current, setCurrent] = useState(index);
  const active = images[current] ?? images[0];

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      else if (event.key === "ArrowLeft" && images.length > 1) {
        setCurrent((value) => (value - 1 + images.length) % images.length);
      } else if (event.key === "ArrowRight" && images.length > 1) {
        setCurrent((value) => (value + 1) % images.length);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [images.length, onClose]);

  if (!active) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-black/80 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={active.name}
      onClick={onClose}
    >
      <div
        className="mb-2 flex items-center justify-between text-sm text-white/90"
        onClick={(event) => event.stopPropagation()}
      >
        <span className="truncate">{active.name}</span>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="text-white hover:bg-white/15 hover:text-white"
          aria-label="关闭图片预览"
          onClick={onClose}
        >
          <X className="size-4" />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <img
          src={active.src}
          alt={active.name}
          className="max-h-full max-w-full rounded-lg object-contain"
          onClick={(event) => event.stopPropagation()}
        />
      </div>
    </div>
  );
}

export function HtmlRenderDocument({
  src,
  title,
  className,
  containScroll,
  onContentHeight,
}: {
  src: string;
  title: string;
  className?: string;
  containScroll?: boolean;
  onContentHeight?: (height: number) => void;
}) {
  const theme = useHtmlRenderTheme();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [lightbox, setLightbox] = useState<{
    images: ReadonlyArray<HtmlRenderImage>;
    index: number;
  } | null>(null);
  const onContentHeightRef = useRef(onContentHeight);
  onContentHeightRef.current = onContentHeight;

  const [initialSrc] = useState(
    () =>
      `${src.split("#", 1)[0]}${htmlRenderThemeFragment(theme)}${containScroll ? HTML_RENDER_CONTAIN_SCROLL_FRAGMENT : ""}`,
  );

  const postTheme = () => {
    frameRef.current?.contentWindow?.postMessage(htmlRenderThemeMessage(theme), "*");
  };

  useEffect(() => {
    postTheme();
  }, [theme]);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow) return;
      const height = readHtmlRenderContentHeight(event.data);
      if (height !== undefined) {
        onContentHeightRef.current?.(height);
        return;
      }
      if (document.activeElement !== frame && navigator.userActivation?.isActive === false) {
        return;
      }
      const linkRequest = readHtmlRenderLinkRequest(event.data);
      if (linkRequest) {
        window.open(linkRequest.url, "_blank", "noopener,noreferrer");
        frame.contentWindow?.postMessage(htmlRenderResult(linkRequest.id), "*");
        return;
      }
      const imageRequest = readHtmlRenderImageRequest(event.data);
      if (imageRequest) {
        setLightbox(imageRequest);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  return (
    <>
      <iframe
        ref={frameRef}
        src={initialSrc}
        title={title}
        // 严禁 allow-same-origin：确保渲染页面在 opaque origin 中隔离运行，无法接触主站令牌。
        sandbox="allow-scripts allow-forms"
        allow="fullscreen"
        loading="lazy"
        onLoad={() => {
          setLoaded(true);
          postTheme();
        }}
        className={cn("border-0", className)}
        style={{ colorScheme: loaded ? theme.appearance : "light" }}
      />
      {lightbox && (
        <ImageLightbox
          images={lightbox.images}
          index={lightbox.index}
          onClose={() => setLightbox(null)}
        />
      )}
    </>
  );
}

function HtmlRenderDialog({
  src,
  title,
  onClose,
}: {
  src: string;
  title: string;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-background/95 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <header className="flex h-11 shrink-0 items-center justify-between border-b border-border px-4">
        <span className="min-w-0 truncate text-sm font-medium text-foreground">{title}</span>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label="退出全屏"
          title="退出全屏"
          onClick={onClose}
        >
          <X className="size-4" />
        </Button>
      </header>
      <div className="min-h-0 flex-1">
        <HtmlRenderDocument src={src} title={title} className="block size-full" />
      </div>
    </div>
  );
}

export function HtmlRenderFrame({
  threadId,
  htmlRender,
  shareToken,
  onOpenInPanel,
}: {
  threadId: string;
  htmlRender: HtmlRenderReference;
  shareToken?: string;
  onOpenInPanel?: (target: HtmlRenderPreviewTarget) => void;
}) {
  const { id, title } = htmlRender;
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const [contentHeight, setContentHeight] = useState<number | undefined>(() =>
    measuredContentHeights.get(id),
  );
  const [loaded, setLoaded] = useState<{ url: string; expiresAt: number } | null>(null);
  const [error, setError] = useState("");
  const [expandedSrc, setExpandedSrc] = useState<string | null>(null);

  useEffect(() => {
    const element = boxRef.current;
    if (!element) return;
    setWidth(element.clientWidth || HTML_RENDER_COLUMN_WIDTH);
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) setWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setError("");
    void issueHtmlRenderTicket(id, threadId, {
      shareToken,
      renderIntent: "html-render",
      signal: controller.signal,
    })
      .then((result) => {
        if (!active) return;
        setLoaded({ url: result.url, expiresAt: result.expiresAt });
      })
      .catch((reason: unknown) => {
        if (!active || (reason instanceof DOMException && reason.name === "AbortError")) return;
        setError(reason instanceof Error ? reason.message : "无法加载可视化页面");
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [id, shareToken, threadId]);

  const height = htmlRenderFrameHeight(htmlRender, width, contentHeight);

  const openFullscreen = async () => {
    try {
      if (loaded && loaded.expiresAt - Date.now() > MIN_TICKET_LIFE_MS) {
        setExpandedSrc(loaded.url);
        return;
      }
      const fresh = await issueHtmlRenderTicket(id, threadId, {
        shareToken,
        renderIntent: "html-render",
      });
      setLoaded({ url: fresh.url, expiresAt: fresh.expiresAt });
      setExpandedSrc(fresh.url);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法打开全屏预览");
    }
  };

  return (
    <div
      ref={boxRef}
      className="group/html-render relative min-w-0 overflow-hidden rounded-xl"
      style={{ height }}
    >
      {loaded ? (
        <>
          <HtmlRenderDocument
            key={loaded.url}
            src={loaded.url}
            title={title}
            className="block size-full"
            containScroll
            onContentHeight={(measured) => {
              rememberContentHeight(id, measured);
              setContentHeight(measured);
            }}
          />
          <div className="absolute right-2 top-2 flex items-center gap-1 rounded-lg border border-border/70 bg-background/85 p-0.5 opacity-0 shadow-xs backdrop-blur-xs transition-opacity duration-150 focus-within:opacity-100 group-hover/html-render:opacity-100">
            {onOpenInPanel && (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="在右侧栏打开"
                title="在右侧栏打开"
                onClick={() => onOpenInPanel({ threadId, htmlRender, shareToken })}
              >
                <PanelRight className="size-3.5" />
              </Button>
            )}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="全屏查看"
              title="全屏查看"
              onClick={() => void openFullscreen()}
            >
              <Maximize2 className="size-3.5" />
            </Button>
          </div>
          {expandedSrc && (
            <HtmlRenderDialog
              src={expandedSrc}
              title={title}
              onClose={() => setExpandedSrc(null)}
            />
          )}
        </>
      ) : error ? (
        <div className="flex size-full items-center justify-center rounded-xl border border-border bg-muted/30 px-4 text-center text-xs text-muted-foreground">
          无法加载「{title}」：{error}
        </div>
      ) : (
        <div className="flex size-full animate-pulse items-center justify-center rounded-xl bg-muted/30 text-xs text-muted-foreground">
          正在加载「{title}」…
        </div>
      )}
    </div>
  );
}

export function HtmlRenderPanel({ target }: { target: HtmlRenderPreviewTarget }) {
  const [reloadKey, setReloadKey] = useState(0);
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setSrc(null);
    setError("");
    void issueHtmlRenderTicket(target.htmlRender.id, target.threadId, {
      shareToken: target.shareToken,
      renderIntent: "html-render",
      signal: controller.signal,
    })
      .then((result) => {
        if (active) setSrc(result.url);
      })
      .catch((reason: unknown) => {
        if (!active || (reason instanceof DOMException && reason.name === "AbortError")) return;
        setError(reason instanceof Error ? reason.message : "无法加载可视化页面");
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [reloadKey, target.htmlRender.id, target.shareToken, target.threadId]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
        <div className="min-w-0 flex-1 truncate px-2 text-xs text-muted-foreground">
          {target.htmlRender.title}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="重新加载"
          title="重新加载"
          onClick={() => setReloadKey((value) => value + 1)}
        >
          <RefreshCw className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={!src}
          aria-label="全屏查看"
          title="全屏查看"
          onClick={() => setFullscreen(true)}
        >
          <Maximize2 className="size-3.5" />
        </Button>
      </div>
      <div className="min-h-0 flex-1">
        {src ? (
          <HtmlRenderDocument
            key={`${reloadKey}:${src}`}
            src={src}
            title={target.htmlRender.title}
            className="block size-full"
          />
        ) : error ? (
          <div className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground">
            {error}
          </div>
        ) : (
          <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
            正在加载页面…
          </div>
        )}
      </div>
      {fullscreen && src && (
        <HtmlRenderDialog
          src={src}
          title={target.htmlRender.title}
          onClose={() => setFullscreen(false)}
        />
      )}
    </div>
  );
}
