import { memo, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Bot,
  Check,
  ChevronRight,
  Copy,
  Download,
  FileText,
  Loader2,
  Sparkles,
} from "lucide-react";
import type { ChatMessage } from "@cca/protocol";
import { useImageObjectUrl } from "../../hooks/useImageObjectUrl";
import { downloadFile } from "../../lib/client";
import { useApp } from "../../lib/store";
import { reasoningPreview } from "../../lib/chatTimeline";
import { Markdown } from "../Markdown";
import { cn } from "../../lib/utils";
import { firstLine, MessageContext, shortTimeFormatter } from "./MessageContext";

/** 对齐 t3code-chinese 的媒体内描边：深色截图在深色背景上保持清晰边界。 */
const MEDIA_EDGE_CLASS_NAME =
  "relative overflow-hidden rounded-2xl after:pointer-events-none after:absolute after:inset-0 after:z-10 after:rounded-[inherit] after:ring-1 after:ring-inset after:ring-black/9 dark:after:ring-white/12";

const ACTIONS_REVEAL_CLASS_NAME =
  "flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground opacity-100 transition-opacity duration-200 sm:opacity-0 sm:focus-within:opacity-100";

/** 对齐 t3code-chinese AssistantReasoningBlock 的紧凑可折叠思考块。 */
export function ReasoningBlock({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const [open, setOpen] = useState(streaming);

  useEffect(() => {
    setOpen(streaming);
  }, [streaming]);

  const preview = streaming ? reasoningPreview(text) : firstLine(text);

  return (
    <div
      className="min-w-0 rounded-md border border-border/50 bg-muted/30"
      data-reasoning-streaming={streaming ? "true" : "false"}
      data-reasoning-open={open ? "true" : "false"}
    >
      <button
        type="button"
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        onClick={() => setOpen((value) => !value)}
      >
        <ChevronRight
          className={cn("size-3.5 shrink-0 transition-transform duration-150", open && "rotate-90")}
          aria-hidden="true"
        />
        <Bot className="size-3.5 shrink-0" aria-hidden="true" />
        <span className={cn("shrink-0", streaming && "text-shimmer")}>
          {streaming ? "正在思考" : "思考过程"}
        </span>
        {preview && !open && (
          <span className="min-w-0 flex-1 truncate font-normal text-secondary-label">
            · {preview}
          </span>
        )}
      </button>
      {open && (
        <div className="markdown-compact ms-2.5 min-w-0 border-s-2 border-border/50 pb-2.5 pe-2.5 ps-2.5 pt-0.5 text-sm text-muted-foreground/90">
          <Markdown>{text}</Markdown>
        </div>
      )}
    </div>
  );
}

function IconAction({
  label,
  onClick,
  className,
  children,
}: {
  label: string;
  onClick: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={cn(
        "flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
        className,
      )}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function CopyAction({
  text,
  label,
  className,
}: {
  text: string;
  label: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const copy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = text;
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand("copy");
        textarea.remove();
      }
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 1600);
    } catch {
      setCopied(false);
    }
  };

  return (
    <IconAction
      label={copied ? "已复制" : label}
      onClick={() => void copy()}
      className={className}
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </IconAction>
  );
}

function MessageTime({ at }: { at: number }) {
  const date = new Date(at);
  return (
    <time dateTime={date.toISOString()} title={date.toLocaleString("zh-CN")}>
      {shortTimeFormatter.format(date)}
    </time>
  );
}

function MessageImage({
  id,
  name,
  threadId,
  shareToken,
}: {
  id: string;
  name: string;
  threadId: string;
  shareToken?: string;
}) {
  const { onOpenImage } = useContext(MessageContext);
  const image = { id, displayName: name, threadId, shareToken };
  const { src, loading, error } = useImageObjectUrl(image);

  if (error) {
    return (
      <div className="flex h-28 w-44 items-center justify-center rounded-2xl border border-border bg-muted px-3 text-center text-xs leading-5 text-muted-foreground">
        {error}
      </div>
    );
  }
  if (loading || !src) {
    return <div className="h-28 w-44 animate-pulse rounded-2xl bg-muted" />;
  }

  const thumbnail = (
    <span className={cn("block", MEDIA_EDGE_CLASS_NAME)}>
      <img
        src={src}
        alt={name}
        className="max-h-64 max-w-full rounded-2xl object-contain"
      />
    </span>
  );

  return onOpenImage ? (
    <button
      type="button"
      className="cursor-zoom-in rounded-2xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={`在右侧栏打开图片：${name}`}
      title={`打开图片：${name}`}
      onClick={() => onOpenImage(image)}
    >
      {thumbnail}
    </button>
  ) : (
    <a href={src} target="_blank" rel="noreferrer" className="cursor-zoom-in" title={name}>
      {thumbnail}
    </a>
  );
}

function MessageFile({
  id,
  name,
  variant = "assistant",
}: {
  id: string;
  name: string;
  variant?: "user" | "assistant";
}) {
  const { threadId, shareToken } = useContext(MessageContext);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState("");
  const ext = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toUpperCase();
  const download = async () => {
    if (downloading) return;
    setDownloading(true);
    setError("");
    try {
      await downloadFile(id, name, threadId, shareToken);
    } catch (error) {
      setError(error instanceof Error ? error.message : "文件下载失败");
    } finally {
      setDownloading(false);
    }
  };
  return (
    <div className="max-w-full">
      <button
        type="button"
        className={cn(
          "group/file flex w-64 max-w-full items-center gap-2.5 rounded-2xl py-2 ps-2 pe-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 disabled:opacity-60",
          variant === "user"
            ? "bg-message text-message-foreground hover:brightness-97 dark:hover:brightness-110"
            : "border border-border bg-card text-card-foreground hover:bg-accent/50",
        )}
        aria-label={`下载文件 ${name}`}
        title={name}
        disabled={downloading}
        onClick={() => void download()}
      >
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-background/60 text-muted-foreground">
          <FileText className="size-4" strokeWidth={1.75} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium group-hover/file:underline">{name}</span>
          <span className="block text-xs text-muted-foreground tabular-nums">
            {downloading ? "正在下载…" : ext ? `${ext} · 点击下载` : "点击下载"}
          </span>
        </span>
        {downloading
          ? <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />
          : <Download className="size-4 shrink-0 text-muted-foreground" />}
      </button>
      {error && <p className="mt-1 text-xs text-destructive" role="alert">{error}</p>}
    </div>
  );
}

/** 对齐 t3code-chinese AssistantTimelineRow */
export const AssistantMessage = memo(function AssistantMessage({
  message,
  streaming = false,
  showMeta = true,
  showReasoning = true,
}: {
  message: ChatMessage;
  streaming?: boolean;
  showMeta?: boolean;
  showReasoning?: boolean;
}) {
  const { threadId, shareToken } = useContext(MessageContext);
  const images = message.attachments?.filter((attachment) => attachment.kind === "image") ?? [];
  const files = message.attachments?.filter((attachment) => attachment.kind === "file") ?? [];
  return (
    <article
      className="assistant-message group/assistant relative flex min-w-0 flex-col gap-3 px-1 py-0.5"
      aria-live={streaming ? "polite" : undefined}
    >
      {showReasoning && message.reasoning && (
        <ReasoningBlock text={message.reasoning} streaming={streaming} />
      )}
      {message.text && <Markdown>{message.text}</Markdown>}
      {images.length > 0 && threadId && (
        <div className={cn("grid max-w-2xl gap-2", images.length > 1 && "grid-cols-2")}>
          {images.map((image) => (
            <MessageImage key={image.id} id={image.id} name={image.displayName} threadId={threadId} shareToken={shareToken} />
          ))}
        </div>
      )}
      {files.length > 0 && threadId && (
        <div className="flex max-w-full flex-wrap gap-2">
          {files.map((file) => <MessageFile key={file.id} id={file.id} name={file.displayName} variant="assistant" />)}
        </div>
      )}
      {showMeta && !streaming && (message.text || images.length > 0 || files.length > 0) && (
        <div className={cn("mt-0.5 -ml-1 h-6 sm:group-hover/assistant:opacity-100", ACTIONS_REVEAL_CLASS_NAME)}>
          {message.text && <CopyAction text={message.text} label="复制回复" />}
          <MessageTime at={message.createdAt} />
        </div>
      )}
    </article>
  );
});

/** 对齐 t3code-chinese TimelineUserMessageRow */
export const UserMessage = memo(function UserMessage({ message }: { message: ChatMessage }) {
  const { threadId, shareToken, showAuthors } = useContext(MessageContext);
  const currentUsername = useApp((state) => state.user?.username);
  const skillMatch = message.text.match(
    /^Use these skills for this request: ([^\n]+)\.\n\n([\s\S]*)$/,
  );
  const skills = skillMatch?.[1]?.split(", ").filter(Boolean) ?? [];
  const content = skillMatch?.[2] ?? message.text;
  const images = message.attachments?.filter((attachment) => attachment.kind === "image") ?? [];
  const files = message.attachments?.filter((attachment) => attachment.kind === "file") ?? [];
  const mediaAboveText = images.length > 0 && Boolean(content || skills.length > 0);

  return (
    <article className="group/user flex flex-col items-end gap-1">
      {message.authorId && showAuthors && (
        <div className="me-1 text-[11px] text-muted-foreground/80">
          {message.authorId === currentUsername ? "你" : message.authorId}
        </div>
      )}
      <div className="flex min-w-0 max-w-[80%] flex-col items-end gap-1.5">
        {images.length > 0 && (
          <div className={cn("grid gap-2", images.length > 1 && "grid-cols-2")}>
            {images.map((image) => (
              threadId ? (
                <MessageImage
                  key={image.id}
                  id={image.id}
                  name={image.displayName}
                  threadId={threadId}
                  shareToken={shareToken}
                />
              ) : null
            ))}
          </div>
        )}
        {files.length > 0 && threadId && (
          <div className="flex max-w-full flex-wrap justify-end gap-1.5">
            {files.map((file) => <MessageFile key={file.id} id={file.id} name={file.displayName} variant="user" />)}
          </div>
        )}
        {(content || skills.length > 0) && (
          <div
            data-user-message-bubble=""
            className={cn(
              "chat-bubble relative min-w-0 max-w-full rounded-2xl bg-message p-3 text-message-foreground",
              mediaAboveText && "rounded-tr-md",
            )}
          >
            {skills.length > 0 && (
              <div className="mb-1 flex flex-wrap gap-1.5 text-xs leading-5 text-muted-foreground">
                {skills.map((skill) => (
                  <span key={skill} className="inline-flex items-center gap-1 rounded-md bg-background/50 px-1.5 py-0.5">
                    <Sparkles className="h-3 w-3" />/{skill}
                  </span>
                ))}
              </div>
            )}
            {content && <Markdown>{content}</Markdown>}
          </div>
        )}
      </div>
      <div className={cn("h-6 pe-1 sm:group-hover/user:opacity-100", ACTIONS_REVEAL_CLASS_NAME)}>
        <MessageTime at={message.createdAt} />
        <CopyAction text={message.text} label="复制消息" />
      </div>
    </article>
  );
});
