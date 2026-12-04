import { memo, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Brain,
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

/** 对话流里的紧凑展开行：24px 行高、16px 图标槽、13px 次级文字。 */
export function ReasoningBlock({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const [open, setOpen] = useState(streaming);

  useEffect(() => {
    setOpen(streaming);
  }, [streaming]);

  const preview = streaming ? reasoningPreview(text) : firstLine(text);

  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        className="group/think flex h-6 w-full min-w-0 items-center gap-1.5 text-left"
        onClick={() => setOpen((value) => !value)}
      >
        <span className="relative flex size-4 shrink-0 items-center justify-center text-label-3">
          <Brain
            className={cn(
              "size-3.5 transition-opacity duration-100",
              open ? "opacity-0" : "opacity-100 group-hover/think:opacity-0",
            )}
            strokeWidth={1.8}
          />
          <ChevronRight
            className={cn(
              "absolute size-3.5 transition-transform duration-100",
              open ? "rotate-90 opacity-100" : "opacity-0 group-hover/think:opacity-100",
            )}
          />
        </span>
        <span
          className={cn(
            "shrink-0 text-[13px] leading-6 text-label-2",
            streaming && "text-shimmer",
          )}
        >
          {streaming ? "正在思考" : "思考"}
        </span>
        {preview && !open && (
          <>
            <span aria-hidden="true" className="mx-2 size-0.5 shrink-0 rounded-full bg-label-caption" />
            <span className="min-w-0 flex-1 truncate text-[13px] leading-6 text-label-3">
              {preview}
            </span>
          </>
        )}
      </button>
      {open && (
        <div className="markdown-compact min-w-0 pb-1 pl-[22px] pt-1">
          <Markdown>{text}</Markdown>
        </div>
      )}
    </div>
  );
}

/** 28px 的图标动作：对话流与气泡下方共用。 */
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
        "flex size-7 items-center justify-center rounded-[8px] text-label-3 transition-colors hover:bg-hover hover:text-label-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60",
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
      {copied ? <Check className="size-[15px]" /> : <Copy className="size-[15px]" />}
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
      <div className="flex h-28 w-44 items-center justify-center rounded-[14px] bg-hover px-3 text-center text-[12px] leading-5 text-label-3">
        {error}
      </div>
    );
  }
  if (loading || !src) {
    return <div className="h-28 w-44 animate-pulse rounded-[14px] bg-hover" />;
  }

  const thumbnail = (
    <img
      src={src}
      alt={name}
      className="max-h-64 max-w-full rounded-[14px] object-contain"
    />
  );

  return onOpenImage ? (
    <button
      type="button"
      className="cursor-zoom-in rounded-[14px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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

function MessageFile({ id, name }: { id: string; name: string }) {
  const { threadId, shareToken } = useContext(MessageContext);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState("");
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
        className="flex h-16 w-60 max-w-full items-center gap-3 rounded-xl border border-line-2 bg-card px-3 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        aria-label={`下载文件 ${name}`}
        title={name}
        disabled={downloading}
        onClick={() => void download()}
      >
        <FileText className="size-7 shrink-0 text-label-2" strokeWidth={1.5} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium text-label-1">{name}</span>
          <span className="block text-[11px] leading-5 text-label-3">{downloading ? "正在下载…" : "点击下载文件"}</span>
        </span>
        {downloading ? <Loader2 className="size-4 shrink-0 animate-spin text-label-3" /> : <Download className="size-4 shrink-0 text-label-3" />}
      </button>
      {error && <p className="mt-1 text-xs text-destructive" role="alert">{error}</p>}
    </div>
  );
}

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
      className="assistant-message group/assistant flex min-w-0 flex-col gap-4"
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
          {files.map((file) => <MessageFile key={file.id} id={file.id} name={file.displayName} />)}
        </div>
      )}
      {showMeta && !streaming && (message.text || images.length > 0 || files.length > 0) && (
        <div className="-ml-1.5 flex h-7 items-center gap-2 text-label-3 opacity-100 transition-opacity duration-150 sm:opacity-0 sm:group-hover/assistant:opacity-100 sm:group-focus-within/assistant:opacity-100">
          {message.text && <CopyAction text={message.text} label="复制回复" />}
          <span className="text-[13px] leading-6 tabular-nums">
            <MessageTime at={message.createdAt} />
          </span>
        </div>
      )}
    </article>
  );
});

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

  return (
    <article className="group/user flex flex-col items-end gap-1.5">
      {message.authorId && showAuthors && (
        <div className="mb-1 px-2 text-[11px] text-muted-foreground">
          {message.authorId === currentUsername ? "你" : message.authorId}
        </div>
      )}
      <div className="flex min-w-0 max-w-[min(82%,525px)] flex-col items-end gap-2">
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
          <div className="flex max-w-full flex-wrap justify-end gap-2">
            {files.map((file) => <MessageFile key={file.id} id={file.id} name={file.displayName} />)}
          </div>
        )}
        {(content || skills.length > 0) && (
          <div className="chat-bubble max-w-full rounded-[20px] bg-bubble px-4 py-[10px] text-[14px] leading-[22px] text-label-1">
            {skills.length > 0 && (
              <div className="flex flex-wrap gap-1.5 text-[12px] leading-5 text-label-3">
                {skills.map((skill) => (
                  <span key={skill} className="inline-flex items-center gap-1">
                    <Sparkles className="h-3 w-3" />/{skill}
                  </span>
                ))}
              </div>
            )}
            {content && (
              <div className={cn(skills.length > 0 && "mt-1")}>
                <Markdown>{content}</Markdown>
              </div>
            )}
          </div>
        )}
      </div>
      <div className="flex h-7 items-center gap-2 text-label-3 opacity-100 transition-opacity duration-150 md:opacity-0 md:group-hover/user:opacity-100 md:group-focus-within/user:opacity-100">
        <span className="text-[13px] leading-6 tabular-nums">
          <MessageTime at={message.createdAt} />
        </span>
        <CopyAction text={message.text} label="复制消息" />
      </div>
    </article>
  );
});
