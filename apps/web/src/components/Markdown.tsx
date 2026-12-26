import {
  createContext,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

const REMARK_PLUGINS = [remarkGfm];

export interface MarkdownLinkContextValue {
  onOpenWorkspaceFile?: (filePath: string, line?: number) => void;
}

export const MarkdownLinkContext = createContext<MarkdownLinkContextValue>({});

export type ClassifiedHref =
  | { kind: "external"; href: string }
  | { kind: "mailto"; href: string }
  | { kind: "anchor"; href: string }
  | { kind: "workspace"; raw: string; path: string; line?: number }
  | { kind: "blocked"; raw: string };

const EXTERNAL_SCHEME_RE = /^https?:\/\//i;
const MAILTO_SCHEME_RE = /^(?:mailto|tel):/i;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const OTHER_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

export function parseWorkspaceFileHref(rawHref: string): { path: string; line?: number } {
  let cleaned = rawHref.trim();
  if (/^file:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^file:\/\/\/?/i, "/");
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // keep raw when malformed percent-encoding
    }
  }
  let line: number | undefined;
  const hashLine = /#L(\d+)(?:-L?\d+)?$/i.exec(cleaned);
  if (hashLine) {
    line = Number.parseInt(hashLine[1]!, 10);
    cleaned = cleaned.slice(0, hashLine.index);
  } else {
    const hashIndex = cleaned.indexOf("#");
    if (hashIndex >= 0) cleaned = cleaned.slice(0, hashIndex);
  }
  const queryIndex = cleaned.indexOf("?");
  if (queryIndex >= 0) cleaned = cleaned.slice(0, queryIndex);

  const colonLine = /:(\d+)(?::\d+)?(?:-\d+(?::\d+)?)?$/.exec(cleaned);
  if (colonLine && colonLine.index > 1) {
    line = line ?? Number.parseInt(colonLine[1]!, 10);
    cleaned = cleaned.slice(0, colonLine.index);
  }

  cleaned = cleaned.replace(/\\/g, "/");
  if (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
  return { path: cleaned, ...(line !== undefined && Number.isFinite(line) ? { line } : {}) };
}

export function classifyMarkdownHref(href?: string): ClassifiedHref {
  const value = href?.trim() ?? "";
  if (!value) return { kind: "blocked", raw: "" };
  if (value.startsWith("#")) return { kind: "anchor", href: value };
  if (EXTERNAL_SCHEME_RE.test(value)) return { kind: "external", href: value };
  if (MAILTO_SCHEME_RE.test(value)) return { kind: "mailto", href: value };
  if (/^file:\/\//i.test(value) || WINDOWS_DRIVE_RE.test(value)) {
    const parsed = parseWorkspaceFileHref(value);
    return { kind: "workspace", raw: value, ...parsed };
  }
  const schemeMatch = OTHER_SCHEME_RE.exec(value);
  if (schemeMatch) {
    // 相对路径可能带行号后缀，例如 README.md:12-20 或 Makefile:10，不应误判为 URI scheme
    if (/^[a-zA-Z0-9._-]+:\d+(?::\d+)?(?:-\d+(?::\d+)?)?(?:#.*)?$/.test(value)) {
      const parsed = parseWorkspaceFileHref(value);
      return { kind: "workspace", raw: value, ...parsed };
    }
    return { kind: "blocked", raw: value };
  }
  const parsed = parseWorkspaceFileHref(value);
  return { kind: "workspace", raw: value, ...parsed };
}

function copyPathFallback(text: string) {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => {});
  }
}

export const Markdown = memo(function Markdown({ children }: { children: string }) {
  const { onOpenWorkspaceFile } = useContext(MarkdownLinkContext);
  const [notice, setNotice] = useState("");
  const noticeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const showNotice = (message: string) => {
    setNotice(message);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setNotice("");
    }, 3200);
  };

  const components = useMemo<Components>(() => ({
    table({ node: _node, ...props }) {
      return (
        <div className="my-2.5 min-w-0 max-w-full overflow-x-auto">
          <table {...props} className="my-0!" />
        </div>
      );
    },
    a({ node: _node, href, children: linkChildren, title, ...rest }) {
      const classified = classifyMarkdownHref(href);
      if (classified.kind === "external") {
        return (
          <a
            {...rest}
            href={classified.href}
            title={title}
            target="_blank"
            rel="noopener noreferrer"
          >
            {linkChildren}
          </a>
        );
      }
      if (classified.kind === "mailto" || classified.kind === "anchor") {
        return (
          <a {...rest} href={classified.href} title={title}>
            {linkChildren}
          </a>
        );
      }
      if (classified.kind === "workspace") {
        const displayTarget = classified.line
          ? `${classified.path}:${classified.line}`
          : classified.path;
        const triggerOpen = (event: MouseEvent<HTMLAnchorElement> | KeyboardEvent<HTMLAnchorElement>) => {
          event.preventDefault();
          event.stopPropagation();
          if (onOpenWorkspaceFile && classified.path) {
            onOpenWorkspaceFile(classified.path, classified.line);
            return;
          }
          if (displayTarget) copyPathFallback(displayTarget);
          showNotice(`已阻止页面跳转，路径已复制：${displayTarget || classified.raw}`);
        };
        return (
          <a
            {...rest}
            role="button"
            tabIndex={0}
            className="markdown-file-link"
            data-workspace-file={displayTarget}
            title={
              title ||
              (onOpenWorkspaceFile
                ? `在右侧文件面板打开 ${displayTarget}`
                : `工作区路径（点击复制）：${displayTarget}`)
            }
            onClick={triggerOpen}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") triggerOpen(event);
            }}
          >
            {linkChildren}
          </a>
        );
      }
      return (
        <span
          className="text-muted-foreground"
          title={title || "已拦截不安全的链接跳转"}
        >
          {linkChildren}
        </span>
      );
    },
  }), [onOpenWorkspaceFile]);

  return (
    <div className="markdown-body min-w-0 max-w-full text-sm leading-6 break-words">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
        {children}
      </ReactMarkdown>
      {notice && (
        <div
          role="status"
          className="mt-2 inline-flex max-w-full items-center rounded-md border border-border bg-muted px-2.5 py-1 text-xs text-muted-foreground"
        >
          <span className="truncate">{notice}</span>
        </div>
      )}
    </div>
  );
});
