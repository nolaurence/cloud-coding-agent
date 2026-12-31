import {
  createContext,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { Check, Copy, WrapText } from "lucide-react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "../lib/utils";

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

function copyTextFallback(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => false);
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand("copy");
    textarea.remove();
    return Promise.resolve(true);
  } catch {
    return Promise.resolve(false);
  }
}

function extractNodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return "";
}

function extractCodeBlockMeta(children: ReactNode): { language: string; code: string } {
  const child = Array.isArray(children) ? children[0] : children;
  if (isValidElement<{ className?: string; children?: ReactNode }>(child)) {
    const className = child.props.className ?? "";
    const match = /\blanguage-([a-zA-Z0-9_+#.-]+)/.exec(className);
    const language = match?.[1] ?? "text";
    const code = extractNodeText(child.props.children).replace(/\n$/, "");
    return { language, code };
  }
  return { language: "text", code: extractNodeText(children).replace(/\n$/, "") };
}

/** 对齐 t3code-chinese MarkdownCodeBlockFrame：带语言标题、自动换行与一键复制。 */
function MarkdownCodeBlock({ children }: { children: ReactNode }) {
  const { language, code } = useMemo(() => extractCodeBlockMeta(children), [children]);
  const [wrapped, setWrapped] = useState(true);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyTextFallback(code);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setCopied(false);
    }, 1200);
  };

  return (
    <div
      dir="ltr"
      className="chat-markdown-codeblock my-[0.65rem] overflow-clip rounded-lg border border-border/70 bg-secondary text-start leading-snug dark:border-transparent dark:bg-input/32"
      data-language={language}
      data-wrap={wrapped ? "true" : "false"}
    >
      <div className="chat-markdown-codeblock-header flex select-none items-center justify-between gap-2 pb-0 pl-3 pr-1.5 pt-1.5">
        <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
          <span className="truncate">{language}</span>
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            aria-label={wrapped ? "关闭自动换行" : "开启自动换行"}
            title={wrapped ? "关闭自动换行" : "开启自动换行"}
            aria-pressed={wrapped}
            onClick={() => setWrapped((value) => !value)}
            className={cn(
              "flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              wrapped && "text-foreground/80",
            )}
          >
            <WrapText className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label={copied ? "已复制代码" : "复制代码"}
            title={copied ? "已复制代码" : "复制代码"}
            onClick={() => void handleCopy()}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
          >
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          </button>
        </div>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

export const Markdown = memo(function Markdown({
  children,
  className,
}: {
  children: string;
  className?: string;
}) {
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

  const components = useMemo<Components>(
    () => ({
      pre({ children: preChildren }) {
        return <MarkdownCodeBlock>{preChildren}</MarkdownCodeBlock>;
      },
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
          const triggerOpen = (
            event: MouseEvent<HTMLAnchorElement> | KeyboardEvent<HTMLAnchorElement>,
          ) => {
            event.preventDefault();
            event.stopPropagation();
            if (onOpenWorkspaceFile && classified.path) {
              onOpenWorkspaceFile(classified.path, classified.line);
              return;
            }
            if (displayTarget) void copyTextFallback(displayTarget);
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
    }),
    [onOpenWorkspaceFile],
  );

  return (
    <div className={cn("markdown-body min-w-0 max-w-full break-words", className)}>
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
