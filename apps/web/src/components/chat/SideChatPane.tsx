import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, MessagesSquare, Quote } from "lucide-react";
import { useNavigate } from "react-router-dom";
import type { AgentMode, AgentRuntime, ModelRef, PermissionMode } from "@cca/protocol";
import { useApp, useThreadSelector } from "../../lib/store";
import { Button } from "@/components/ui/button";
import { ChatView } from "../ChatView";
import { Composer, type ComposerQuoteItem } from "../Composer";

export interface SideChatLaunchRequest {
  readonly id: string;
  readonly quoteText: string;
  readonly quotePrefix?: string;
  readonly quoteSuffix?: string;
  readonly sourceMessageId?: string;
  readonly sourceThreadId: string;
  readonly projectId?: string;
  readonly model?: ModelRef;
  readonly agentMode?: AgentMode;
  readonly permissionMode?: PermissionMode;
  readonly runtime?: AgentRuntime;
}

export function formatQuotedMarkdown(quoteText: string): string {
  const lines = quoteText.trim().split(/\r?\n/);
  const quoted = lines.map((line) => (line.trim() ? `> ${line}` : ">")).join("\n");
  return `${quoted}\n\n`;
}

/**
 * 对齐 t3code-chinese SideThreadPane：
 * 在右侧工作区面板内承载独立侧边子对话；首条消息发送时自动创建真实会话，支持随时跳到主视图继续聊。
 */
export function SideChatPane({
  request,
  threadId,
  onThreadCreated,
}: {
  request: SideChatLaunchRequest;
  threadId: string | null;
  onThreadCreated: (createdThreadId: string) => void;
}) {
  const navigate = useNavigate();
  const createThread = useApp((state) => state.createThread);
  const sendMessage = useApp((state) => state.sendMessage);
  const steerMessage = useApp((state) => state.steerMessage);
  const removeQueuedMessage = useApp((state) => state.removeQueuedMessage);
  const interrupt = useApp((state) => state.interrupt);

  const running = useThreadSelector(threadId ?? undefined, (state) => state.running);
  const queuedMessages = useThreadSelector(threadId ?? undefined, (state) => state.queuedMessages);
  const thread = useApp((state) =>
    threadId ? state.threads.find((candidate) => candidate.id === threadId) : undefined,
  );
  const composerOverlayRef = useRef<HTMLDivElement>(null);
  const [composerHeight, setComposerHeight] = useState(0);
  const [error, setError] = useState("");
  const [quotes, setQuotes] = useState<ComposerQuoteItem[]>(() =>
    request.quoteText.trim()
      ? [
          {
            id: request.id,
            messageId: request.sourceMessageId,
            text: request.quoteText.trim(),
            prefix: request.quotePrefix ?? "",
            suffix: request.quoteSuffix ?? "",
          },
        ]
      : [],
  );
  const draftKey = `side-chat:${request.id}`;

  useEffect(() => {
    const element = composerOverlayRef.current;
    if (!element) {
      setComposerHeight(0);
      return;
    }
    const measure = () => setComposerHeight(Math.ceil(element.getBoundingClientRect().height));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [threadId]);

  const handleSend = async (
    text: string,
    attachments: Parameters<typeof sendMessage>[2],
    _draftAttachments: unknown,
    mode?: Parameters<typeof sendMessage>[3],
  ) => {
    setError("");
    if (threadId) {
      await sendMessage(threadId, text, attachments, mode);
      return;
    }
    if (!request.projectId) {
      const missingError = new Error("当前会话未关联工作区，无法创建侧边对话");
      setError(missingError.message);
      throw missingError;
    }
    try {
      const created = await createThread(
        request.projectId,
        request.model,
        request.agentMode,
        request.permissionMode,
        { text, attachments },
        request.runtime,
      );
      setQuotes([]);
      onThreadCreated(created.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "创建侧边对话失败");
      throw reason;
    }
  };

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-background">
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-2.5">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
          <MessagesSquare className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">{thread?.title ?? "侧边对话"}</span>
        </div>
        {threadId && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => navigate(`/thread/${threadId}`)}
          >
            在主视图打开
            <ArrowUpRight className="size-3" />
          </Button>
        )}
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {threadId ? (
          <ChatView threadId={threadId} bottomInset={composerHeight} enableFind={false} />
        ) : (
          <div
            className="flex h-full flex-col items-center justify-center px-5 text-center"
            style={{ paddingBottom: Math.max(24, composerHeight) }}
          >
            <span className="mb-2 flex size-9 items-center justify-center rounded-xl border border-border/70 bg-muted/60 text-muted-foreground">
              <MessagesSquare className="size-4" />
            </span>
            <div className="text-sm font-medium text-foreground">侧边对话追问</div>
            <p className="mt-1 max-w-xs text-xs leading-relaxed text-muted-foreground">
              基于主对话的引用片段展开独立追问，不会打断主会话上下文。
            </p>
            {request.quoteText.trim() && (
              <div className="mt-4 w-full max-w-sm rounded-xl border border-border/80 bg-muted/50 px-3 py-2.5 text-left">
                <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                  <Quote className="size-3" />
                  已引用片段
                </div>
                <p className="line-clamp-4 whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground/85">
                  {request.quoteText.trim()}
                </p>
              </div>
            )}
          </div>
        )}

        <div
          ref={composerOverlayRef}
          className="pointer-events-none absolute bottom-0 left-0 right-0 z-20 pt-2 md:right-[var(--app-scrollbar-width)]"
        >
          <div
            aria-hidden="true"
            className="absolute inset-0 bg-background [mask-image:linear-gradient(to_bottom,transparent_0,black_28px)]"
          />
          <div className="relative px-3 pb-2.5 sm:px-4">
            <div className="chat-content-lane pointer-events-auto">
              <Composer
                draftKey={draftKey}
                threadId={threadId ?? undefined}
                projectId={request.projectId}
                running={running}
                queuedMessages={queuedMessages}
                quotes={quotes}
                onRemoveQuote={(id) => setQuotes((current) => current.filter((item) => item.id !== id))}
                onClearQuotes={() => setQuotes([])}
                compactLayout
                autoFocus
                placeholder="针对引用内容追问…"
                footerError={error || undefined}
                onSend={handleSend}
                onSteer={
                  threadId
                    ? (text, attachments, queueItemId) =>
                        steerMessage(threadId, { text, attachments, queueItemId })
                    : undefined
                }
                onRemoveQueued={
                  threadId ? (itemId) => removeQueuedMessage(threadId, itemId) : undefined
                }
                onInterrupt={threadId ? () => interrupt(threadId) : undefined}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
