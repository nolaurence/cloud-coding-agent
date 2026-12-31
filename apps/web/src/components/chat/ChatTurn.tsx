import { memo, useContext, useId } from "react";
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
import {
  ThinkingIndicator,
  ToolProcessGroup,
  WorkDisclosure,
  WorkingIndicator,
} from "./ProcessGroup";
import { TimelineRowTimestamp } from "./WorkLog";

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
  const contentEntries: readonly ChatTimelineEntry[] =
    hasLive && live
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
  const finalReply = [...content]
    .reverse()
    .find((block) => block.kind === "message" && block.message.role === "assistant");
  const hasProcess =
    content.some((block) => block.kind === "process") ||
    content.some(
      (block) =>
        block.kind === "message" &&
        block.message.role === "assistant" &&
        block.id !== finalReply?.id,
    );
  const firstUser =
    content[0]?.kind === "message" && content[0].message.role === "user" ? content[0] : null;
  const bodyBlocks = content.filter((block) => block !== firstUser);
  const activeSubagents = entries.filter(
    (entry) => entry.kind === "subagent" && entry.subagent.status === "running",
  ).length;
  const end = turnEndedAt(entries);
  const turnFoldLabel =
    start !== null && end !== null ? `已工作 ${formatDuration(end - start)}` : "已完成";
  const showThinkingPlaceholder = running && bodyBlocks.length === 0;
  const bodyId = useId();
  const firstBodyIsUser =
    bodyBlocks[0]?.kind === "message" && bodyBlocks[0].message.role === "user";

  return (
    <section className="flex min-w-0 flex-col" data-turn-id={turnId}>
      {firstUser && (
        <div className={firstBodyIsUser && !running && !hasProcess ? "pb-1" : "pb-4"}>
          <UserMessage
            message={firstUser.message}
            groupedWithNext={firstBodyIsUser && !running && !hasProcess}
          />
        </div>
      )}

      {/* 对齐 t3code-chinese：运行态计时栏与完成态折叠头原位切换，均紧接用户消息下方。 */}
      {running ? (
        <div className="pb-1.5">
          <WorkingIndicator startedAt={start} activeSubagents={activeSubagents} />
        </div>
      ) : hasProcess ? (
        <div className="pb-1.5">
          <div className="group/timeline-row border-b border-border/60 pb-2 pe-0.5 pt-1">
            <div className="relative flex items-center gap-1">
              <WorkDisclosure
                expanded={expanded}
                onToggle={() => onToggleTurn(turnId)}
                activeSubagents={activeSubagents}
                label={turnFoldLabel}
                controlsId={bodyId}
              />
              <TimelineRowTimestamp at={end ?? start} className="ms-auto" />
            </div>
          </div>
        </div>
      ) : null}

      <div id={bodyId} className="flex min-w-0 flex-col">
        {bodyBlocks.map((block, index) => {
          const prevBlock = bodyBlocks[index - 1];
          const nextBlock = bodyBlocks[index + 1];
          const independent =
            (block.kind === "message" && block.message.role === "user") ||
            block.kind === "html-render" ||
            block.kind === "mcp-app";
          const hidden =
            !running && hasProcess && !expanded && block.id !== finalReply?.id && !independent;
          const isFinalAssistant =
            block.kind === "message" &&
            block.message.role === "assistant" &&
            block.id === finalReply?.id;
          const isUser = block.kind === "message" && block.message.role === "user";
          const prevIsUser =
            prevBlock !== undefined &&
            prevBlock.kind === "message" &&
            prevBlock.message.role === "user";
          const nextIsUser =
            nextBlock !== undefined &&
            nextBlock.kind === "message" &&
            nextBlock.message.role === "user";
          const nextIsProcess = nextBlock?.kind === "process";

          const rowSpacingClassName =
            block.kind === "process"
              ? undefined
              : isUser
                ? nextIsUser
                  ? "pb-1"
                  : "pb-4"
                : isFinalAssistant
                  ? running
                    ? "pb-2"
                    : "pb-4"
                  : "pb-2";

          return (
            <div
              key={block.id}
              hidden={hidden}
              className={cn("min-w-0", !hidden && rowSpacingClassName, hidden && "hidden")}
            >
              {block.kind === "process" ? (
                <ToolProcessGroup
                  entries={block.entries}
                  closed={block.closed}
                  continues={nextIsProcess}
                  onOpenSubagent={onOpenSubagent}
                />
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
                <UserMessage
                  message={block.message}
                  groupedWithPrevious={prevIsUser || (index === 0 && Boolean(firstUser) && !running && !hasProcess)}
                  groupedWithNext={nextIsUser}
                />
              ) : (
                <AssistantMessage
                  message={block.message}
                  streaming={block.message.streaming}
                  showReasoning={false}
                  showMeta={!running && isFinalAssistant}
                  alwaysShowMeta={!running && isFinalAssistant}
                />
              )}
            </div>
          );
        })}

        {showThinkingPlaceholder && <ThinkingIndicator />}
      </div>
    </section>
  );
});
