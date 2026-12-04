import { memo, useContext, useId } from "react";
import { ChevronDown } from "lucide-react";
import {
  deriveTurnContent,
  turnEndedAt,
  turnStartedAt,
  type ChatTimelineEntry,
} from "../../lib/chatTimeline";
import { HtmlRenderFrame } from "../HtmlRenderFrame";
import { McpAppFrame } from "../McpAppFrame";
import { cn } from "../../lib/utils";
import { formatDuration, MessageContext } from "./MessageContext";
import { AssistantMessage, UserMessage } from "./MessageBlocks";
import { ToolProcessGroup, WorkingIndicator } from "./ProcessGroup";

export const ChatTurn = memo(function ChatTurn({
  turnId,
  entries,
  expanded,
  onToggleTurn,
  onOpenSubagent,
  running,
  live,
  startedAt,
}: {
  turnId: string;
  entries: readonly ChatTimelineEntry[];
  expanded: boolean;
  onToggleTurn: (turnId: string) => void;
  onOpenSubagent: (subagentId: string) => void;
  running: boolean;
  live: { text: string; reasoning: string } | null;
  startedAt: number | null;
}) {
  const { threadId, shareToken, onOpenHtmlRender, onSendMessage } = useContext(MessageContext);
  const start = startedAt ?? turnStartedAt(entries);
  const hasLive = running && Boolean(live?.text || live?.reasoning);
  const liveAt = start ?? 0;
  const contentEntries: readonly ChatTimelineEntry[] = hasLive && live
    ? [
        ...entries,
        {
          kind: "message",
          id: "live-assistant-message",
          at: liveAt,
          message: {
            id: "live-assistant-message",
            role: "assistant",
            text: live.text,
            reasoning: live.reasoning,
            streaming: true,
            turnId,
            createdAt: liveAt,
          },
        },
      ]
    : entries;
  const content = deriveTurnContent(contentEntries, running);
  const finalReply = [...content].reverse().find((block) => block.kind === "message" && block.message.role === "assistant");
  const hasProcess = content.some((block) => block.kind === "process")
    || content.some((block) => block.kind === "message" && block.message.role === "assistant" && block.id !== finalReply?.id);
  const firstUser = content[0]?.kind === "message" && content[0].message.role === "user" ? content[0] : null;
  const end = turnEndedAt(entries);
  const duration = start !== null && end !== null ? `，用时 ${formatDuration(end - start)}` : "";
  const bodyId = useId();

  return (
    <section className="flex min-w-0 flex-col gap-3" data-turn-id={turnId}>
      {firstUser && <UserMessage message={firstUser.message} />}
      <div className={cn("flex min-w-0 flex-col", !running && hasProcess && !expanded ? "gap-1.5" : "gap-3")}>
        {!running && hasProcess && (
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => onToggleTurn(turnId)}
            className="turn-process-header focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
          >
            <span className="turn-process-label">{`已完成${duration}`}</span>
            <ChevronDown aria-hidden="true" className="turn-process-chevron" />
          </button>
        )}
        <div id={bodyId} className="flex min-w-0 flex-col gap-3">
          {content.filter((block) => block !== firstUser).map((block) => {
            const independent =
              (block.kind === "message" && block.message.role === "user") ||
              block.kind === "html-render" ||
              block.kind === "mcp-app";
            const hidden = !running && hasProcess && !expanded && block.id !== finalReply?.id && !independent;
            return (
              <div key={block.id} hidden={hidden} className={cn("min-w-0", hidden && "hidden")}>
                {block.kind === "process" ? (
                  <ToolProcessGroup entries={block.entries} closed={block.closed} onOpenSubagent={onOpenSubagent} />
                ) : block.kind === "html-render" ? (
                  <HtmlRenderFrame
                    threadId={threadId}
                    htmlRender={block.htmlRender}
                    shareToken={shareToken}
                    onOpenInPanel={onOpenHtmlRender}
                  />
                ) : block.kind === "mcp-app" ? (
                  <McpAppFrame
                    threadId={threadId}
                    activity={block.activity}
                    app={block.mcpApp}
                    shareToken={shareToken}
                    onSendMessage={onSendMessage}
                  />
                ) : block.message.role === "user" ? (
                  <UserMessage message={block.message} />
                ) : (
                  <AssistantMessage
                    message={block.message}
                    streaming={block.message.streaming}
                    showReasoning={false}
                    showMeta={!running && block.id === finalReply?.id}
                  />
                )}
              </div>
            );
          })}
          {running && <WorkingIndicator startedAt={start} />}
        </div>
      </div>
    </section>
  );
});
