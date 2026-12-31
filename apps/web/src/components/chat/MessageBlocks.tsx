import {
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  Brain,
  Check,
  ChevronRight,
  Copy,
  Download,
  FileText,
  Loader2,
  Reply,
  Sparkles,
  Square,
  Volume2,
} from "lucide-react";
import type { ChatMessage } from "@cca/protocol";
import { useImageObjectUrl } from "../../hooks/useImageObjectUrl";
import { downloadFile } from "../../lib/client";
import { useApp } from "../../lib/store";
import { reasoningPreview } from "../../lib/chatTimeline";
import { readAloudController } from "../../lib/readAloud";
import {
  extractAssistantOpeningCitation,
  parseUserMessageCitations,
  type AssistantCitationData,
} from "../../lib/assistantCitations";
import { Markdown } from "../Markdown";
import { cn } from "../../lib/utils";
import { AssistantCitationCard } from "./ComposerPrimitives";
import {
  firstLine,
  formatDayAwareTimestamp,
  formatFullTimestampTooltip,
  MessageContext,
} from "./MessageContext";
import {
  TimelineRowTimestamp,
  WorkLogDetails,
  WorkLogRow,
} from "./WorkLog";

/** 对齐 t3code-chinese 的媒体内描边：深色截图在深色背景上保持清晰边界。 */
const MEDIA_EDGE_CLASS_NAME =
  "relative overflow-hidden rounded-2xl after:pointer-events-none after:absolute after:inset-0 after:z-10 after:rounded-[inherit] after:ring-1 after:ring-inset after:ring-black/9 dark:after:ring-white/12";

const ACTIONS_REVEAL_CLASS_NAME =
  "flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100";

const COLLAPSED_USER_MESSAGE_THRESHOLD_PX = 208;
const COLLAPSED_USER_MESSAGE_FADE_MASK =
  "linear-gradient(to bottom, black calc(100% - 1.75rem), transparent)";

/** 对齐 t3code-chinese ReasoningTraceEntry + WorkLogRow：轻量无重框的可折叠思考行。 */
export function ReasoningBlock({
  text,
  streaming = false,
  at,
}: {
  text: string;
  streaming?: boolean;
  at?: number;
}) {
  const [open, setOpen] = useState(streaming);

  useEffect(() => {
    setOpen(streaming);
  }, [streaming]);

  const preview = streaming ? reasoningPreview(text) : firstLine(text);
  const toggle = () => setOpen((value) => !value);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    toggle();
  };

  return (
    <div
      className="min-w-0"
      data-reasoning-streaming={streaming ? "true" : "false"}
      data-reasoning-open={open ? "true" : "false"}
    >
      <WorkLogRow
        onClick={toggle}
        toggle={{
          role: "button",
          tabIndex: 0,
          "aria-expanded": open,
          "aria-label": streaming ? "正在思考" : "思考过程",
          onKeyDown,
        }}
        icon={
          <span className="flex size-4 items-center justify-center text-icon-muted">
            <Brain className="block size-4 shrink-0 stroke-[1.8]" />
          </span>
        }
        label={
          <p className="flex min-w-0 w-full items-baseline gap-1.5 text-sm leading-relaxed">
            <span
              className={cn(
                "shrink-0 text-secondary-label transition-colors group-hover/timeline-row:text-foreground",
                streaming && "text-shimmer",
              )}
            >
              {streaming ? "正在思考" : open ? "思考过程" : preview || "思考过程"}
            </span>
            {streaming && preview && !open && (
              <span className="min-w-0 flex-1 truncate text-muted-foreground/80">
                {preview}
              </span>
            )}
          </p>
        }
        trailing={
          <>
            <TimelineRowTimestamp at={at} className="leading-6" />
            <span
              aria-hidden="true"
              className={cn(
                "flex size-4 shrink-0 items-center justify-center transition-opacity",
                !open &&
                  "opacity-0 group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:opacity-100 pointer-coarse:opacity-100",
              )}
            >
              <ChevronRight
                className={cn(
                  "size-3 shrink-0 text-icon-muted opacity-70 transition-transform duration-200",
                  open && "rotate-90",
                )}
              />
            </span>
          </>
        }
      >
        {open && (
          <WorkLogDetails kind="text" followLive={streaming}>
            <div className="markdown-compact min-w-0 text-muted-foreground">
              <Markdown>{text}</Markdown>
            </div>
          </WorkLogDetails>
        )}
      </WorkLogRow>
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
  const label = formatDayAwareTimestamp(at);
  if (!label) return null;
  const date = new Date(at);
  return (
    <time dateTime={date.toISOString()} title={formatFullTimestampTooltip(at)}>
      {label}
    </time>
  );
}

function MessageImage({
  id,
  name,
  threadId,
  shareToken,
  collage = false,
  cornerClassName,
}: {
  id: string;
  name: string;
  threadId: string;
  shareToken?: string;
  collage?: boolean;
  cornerClassName?: string;
}) {
  const { onOpenImage } = useContext(MessageContext);
  const image = { id, displayName: name, threadId, shareToken };
  const { src, loading, error } = useImageObjectUrl(image);

  if (error) {
    return (
      <div
        className={cn(
          "flex items-center justify-center border border-border bg-muted px-3 text-center text-xs leading-5 text-muted-foreground",
          collage ? "h-full w-full" : "h-28 w-44 rounded-2xl",
          !collage && cornerClassName,
        )}
      >
        {error}
      </div>
    );
  }
  if (loading || !src) {
    return (
      <div
        className={cn(
          "animate-pulse bg-muted",
          collage ? "h-full w-full" : "h-48 w-64 max-w-full rounded-2xl",
          !collage && cornerClassName,
        )}
      />
    );
  }

  const imageElement = collage ? (
    <img
      src={src}
      alt={name}
      loading="lazy"
      decoding="async"
      className="block size-full transform-gpu object-cover"
    />
  ) : (
    <span className={cn("block", MEDIA_EDGE_CLASS_NAME, cornerClassName)}>
      <img
        src={src}
        alt={name}
        loading="lazy"
        decoding="async"
        className="block max-h-64 max-w-full transform-gpu object-contain"
      />
    </span>
  );

  return onOpenImage ? (
    <button
      type="button"
      className={cn(
        "block cursor-zoom-in text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        collage ? "h-full w-full" : "rounded-2xl",
        !collage && cornerClassName,
      )}
      aria-label={`在右侧栏打开图片：${name}`}
      title={`打开图片：${name}`}
      onClick={() => onOpenImage(image)}
    >
      {imageElement}
    </button>
  ) : (
    <a
      href={src}
      target="_blank"
      rel="noreferrer"
      className={cn("block cursor-zoom-in", collage && "h-full w-full")}
      title={name}
    >
      {imageElement}
    </a>
  );
}

function MessageFile({
  id,
  name,
  variant = "assistant",
  className,
}: {
  id: string;
  name: string;
  variant?: "user" | "assistant";
  className?: string;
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
          className,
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
          <span className="block truncate text-sm font-medium group-hover/file:underline">
            {name}
          </span>
          <span className="block text-xs tabular-nums text-muted-foreground">
            {downloading ? "正在下载…" : ext ? `${ext} · 点击下载` : "点击下载"}
          </span>
        </span>
        {downloading ? (
          <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />
        ) : (
          <Download className="size-4 shrink-0 text-muted-foreground" />
        )}
      </button>
      {error && (
        <p className="mt-1 text-xs text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** 对齐 t3code-chinese CollapsibleUserMessageBody：超长用户消息自动折叠并带底部渐隐遮罩。 */
const CollapsibleUserMessageBody = memo(function CollapsibleUserMessageBody({
  content,
  skills,
  citations,
  onRevealCitation,
}: {
  content: string;
  skills: readonly string[];
  citations: readonly AssistantCitationData[];
  onRevealCitation?: (citation: AssistantCitationData) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [canCollapse, setCanCollapse] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = contentRef.current;
    if (!element) return;
    const measure = () => {
      setCanCollapse(element.scrollHeight > COLLAPSED_USER_MESSAGE_THRESHOLD_PX);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [content, skills.length, citations.length]);

  const isCollapsed = canCollapse && !expanded;

  return (
    <div>
      <div
        className={cn("relative", isCollapsed && "max-h-44 overflow-hidden")}
        data-user-message-body="true"
        data-user-message-collapsed={isCollapsed ? "true" : "false"}
        style={
          isCollapsed
            ? {
                WebkitMaskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                maskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
              }
            : undefined
        }
      >
        <div ref={contentRef} className="flex min-w-0 flex-col gap-1.5">
          {skills.length > 0 && (
            <div className="flex flex-wrap gap-1.5 text-xs leading-5 text-muted-foreground">
              {skills.map((skill) => (
                <span
                  key={skill}
                  className="inline-flex items-center gap-1 rounded-md bg-background/50 px-1.5 py-0.5"
                >
                  <Sparkles className="size-3" />/{skill}
                </span>
              ))}
            </div>
          )}
          {citations.length > 0 && (
            <div className="flex min-w-0 flex-col gap-1.5">
              {citations.map((citation, index) => (
                <AssistantCitationCard
                  key={`${citation.messageId ?? "quote"}-${index}`}
                  citation={citation}
                  onClick={onRevealCitation ? () => onRevealCitation(citation) : undefined}
                />
              ))}
            </div>
          )}
          {content && <Markdown>{content}</Markdown>}
        </div>
      </div>
      {canCollapse && (
        <div className="mt-1.5 flex items-center justify-end">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            className="rounded-md px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-background/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
          >
            {expanded ? "收起" : "显示完整消息"}
          </button>
        </div>
      )}
    </div>
  );
});

function ReadAloudAction({ id, text }: { id: string; text: string }) {
  const snapshot = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  if (!snapshot.supported || !text.trim()) return null;
  const isCurrent = snapshot.id === id && snapshot.status !== "idle";
  return (
    <IconAction
      label={isCurrent ? "停止朗读" : "朗读回复"}
      onClick={() => {
        if (isCurrent) readAloudController.stop();
        else readAloudController.start(id, text);
      }}
      className={isCurrent ? "text-info hover:text-info" : undefined}
    >
      {isCurrent ? <Square className="size-3 fill-current" /> : <Volume2 className="size-3.5" />}
    </IconAction>
  );
}

/** 对齐 t3code-chinese AssistantTimelineRow & AssistantMetaTimelineRow */
export const AssistantMessage = memo(function AssistantMessage({
  message,
  streaming = false,
  showMeta = true,
  alwaysShowMeta = false,
  showReasoning = true,
}: {
  message: ChatMessage;
  streaming?: boolean;
  showMeta?: boolean;
  alwaysShowMeta?: boolean;
  showReasoning?: boolean;
}) {
  const { threadId, shareToken, onCiteSelection } = useContext(MessageContext);
  const citationSourceRef = useRef<HTMLDivElement>(null);
  const images = message.attachments?.filter((attachment) => attachment.kind === "image") ?? [];
  const files = message.attachments?.filter((attachment) => attachment.kind === "file") ?? [];
  const readAloudId = `${threadId}:${message.id}`;
  return (
    <article
      className="assistant-message group/assistant relative flex min-w-0 flex-col gap-3 px-1 py-0.5"
      aria-live={streaming ? "polite" : undefined}
    >
      {showReasoning && message.reasoning && (
        <ReasoningBlock text={message.reasoning} streaming={streaming} at={message.createdAt} />
      )}
      {message.text && (
        <div
          ref={citationSourceRef}
          data-assistant-citation-source={message.id}
          className="min-w-0"
        >
          <Markdown>{message.text}</Markdown>
        </div>
      )}
      {images.length > 0 && threadId && (
        <div className={cn("grid max-w-2xl gap-2", images.length > 1 && "grid-cols-2")}>
          {images.map((image) => (
            <MessageImage
              key={image.id}
              id={image.id}
              name={image.displayName}
              threadId={threadId}
              shareToken={shareToken}
            />
          ))}
        </div>
      )}
      {files.length > 0 && threadId && (
        <div className="flex max-w-full flex-wrap gap-2">
          {files.map((file) => (
            <MessageFile key={file.id} id={file.id} name={file.displayName} variant="assistant" />
          ))}
        </div>
      )}
      {showMeta && !streaming && (message.text || images.length > 0 || files.length > 0) && (
        <div
          data-thread-find-ignore=""
          className={cn(
            "mt-0.5 -ml-1 h-6",
            alwaysShowMeta
              ? "flex items-center gap-1 text-xs tabular-nums text-muted-foreground opacity-100"
              : cn(ACTIONS_REVEAL_CLASS_NAME, "gap-1 group-hover/assistant:opacity-100"),
          )}
        >
          {message.text && <CopyAction text={message.text} label="复制回复" />}
          {message.text && onCiteSelection && (
            <IconAction
              label="引用回复"
              onClick={() => {
                const opening = extractAssistantOpeningCitation(
                  citationSourceRef.current,
                  message.text,
                );
                onCiteSelection({
                  messageId: message.id,
                  ...opening,
                });
              }}
            >
              <Reply className="size-3.5" />
            </IconAction>
          )}
          {message.text && <ReadAloudAction id={readAloudId} text={message.text} />}
          <span className="ms-0.5">
            <MessageTime at={message.createdAt} />
          </span>
        </div>
      )}
    </article>
  );
});

/** 对齐 t3code-chinese TimelineUserMessageRow：多图拼贴、长消息折叠、连发圆角收紧与操作栏。 */
export const UserMessage = memo(function UserMessage({
  message,
  groupedWithPrevious = false,
  groupedWithNext = false,
}: {
  message: ChatMessage;
  groupedWithPrevious?: boolean;
  groupedWithNext?: boolean;
}) {
  const { threadId, shareToken, showAuthors, onRevealCitation } = useContext(MessageContext);
  const currentUsername = useApp((state) => state.user?.username);
  const skillMatch = message.text.match(
    /^Use these skills for this request: ([^\n]+)\.\n\n([\s\S]*)$/,
  );
  const skills = skillMatch?.[1]?.split(", ").filter(Boolean) ?? [];
  const rawContent = skillMatch?.[2] ?? message.text;
  const { citations, body: content } = parseUserMessageCitations(rawContent);
  const images = message.attachments?.filter((attachment) => attachment.kind === "image") ?? [];
  const files = message.attachments?.filter((attachment) => attachment.kind === "file") ?? [];
  const hasTextBody = Boolean(content || skills.length > 0 || citations.length > 0);
  const mediaAboveText = images.length > 0 && hasTextBody;
  const filesAboveText = files.length > 0 && hasTextBody;
  const collage = images.length > 1;
  const mediaCornerClassName = cn(
    groupedWithPrevious && "rounded-tr-md",
    (mediaAboveText || groupedWithNext) && "rounded-br-md",
  );

  return (
    <article className="group/user flex flex-col items-end gap-1">
      {message.authorId && showAuthors && !groupedWithPrevious && (
        <div className="me-1 text-[11px] text-muted-foreground/80">
          {message.authorId === currentUsername ? "你" : message.authorId}
        </div>
      )}
      <div className="flex min-w-0 max-w-[80%] flex-col items-end gap-1">
        {images.length > 0 && threadId && (
          <div
            className={cn(
              "grid max-w-full",
              collage
                ? cn(
                    MEDIA_EDGE_CLASS_NAME,
                    "w-80 gap-px bg-black/9 dark:bg-white/12",
                    mediaCornerClassName,
                    images.length === 2
                      ? "auto-rows-[12rem] grid-cols-2"
                      : images.length === 3
                        ? "auto-rows-[calc(6rem-0.5px)] grid-cols-[3fr_2fr]"
                        : "auto-rows-[6rem] grid-cols-2",
                  )
                : undefined,
            )}
          >
            {images.map((image, index) => (
              <div
                key={image.id}
                className={cn(
                  collage && "overflow-hidden bg-background",
                  collage && images.length === 3 && index === 0 && "row-span-2",
                  collage &&
                    images.length > 3 &&
                    images.length % 2 === 1 &&
                    index === images.length - 1 &&
                    "col-span-2",
                )}
              >
                <MessageImage
                  id={image.id}
                  name={image.displayName}
                  threadId={threadId}
                  shareToken={shareToken}
                  collage={collage}
                  cornerClassName={collage ? undefined : mediaCornerClassName}
                />
              </div>
            ))}
          </div>
        )}
        {files.length > 0 && threadId && (
          <div className="flex max-w-full flex-col items-end gap-1">
            {files.map((file, index) => (
              <MessageFile
                key={file.id}
                id={file.id}
                name={file.displayName}
                variant="user"
                className={cn(
                  filesAboveText && index === files.length - 1 && "rounded-br-md",
                  groupedWithPrevious && index === 0 && !mediaAboveText && "rounded-tr-md",
                )}
              />
            ))}
          </div>
        )}
        {hasTextBody && (
          <div
            data-user-message-bubble=""
            className={cn(
              "chat-bubble relative min-w-0 max-w-full rounded-2xl bg-message p-3 text-message-foreground",
              (mediaAboveText || filesAboveText || groupedWithPrevious) && "rounded-tr-md",
              groupedWithNext && "rounded-br-md",
            )}
          >
            <CollapsibleUserMessageBody
              content={content}
              skills={skills}
              citations={citations}
              onRevealCitation={onRevealCitation}
            />
          </div>
        )}
      </div>
      <div className={cn("h-6 pe-1 group-hover/user:opacity-100", ACTIONS_REVEAL_CLASS_NAME)}>
        <MessageTime at={message.createdAt} />
        <CopyAction text={message.text} label="复制消息" />
      </div>
    </article>
  );
});
