import type {
  ChatMessage,
  HtmlRenderReference,
  McpAppReference,
  ToolActivity,
} from "@cca/protocol";
import {
  deriveTurnContent,
  turnEndedAt,
  turnStartedAt,
  type ChatTimelineBlock,
  type ChatTimelineEntry,
} from "./chatTimeline";

export type TimelineRow =
  | {
      kind: "system";
      id: string;
      message: ChatMessage;
    }
  | {
      kind: "user";
      id: string;
      turnId: string;
      message: ChatMessage;
      groupedWithPrevious: boolean;
      groupedWithNext: boolean;
    }
  | {
      kind: "working";
      id: string;
      turnId: string;
      startedAt: number | null;
      activeSubagents: number;
    }
  | {
      kind: "turn-fold";
      id: string;
      turnId: string;
      expanded: boolean;
      durationMs: number | null;
      endedAt: number | null;
      activeSubagents: number;
    }
  | {
      kind: "process-header";
      id: string;
      turnId: string;
      groupId: string;
      entries: readonly ChatTimelineEntry[];
      closed: boolean;
      expanded: boolean;
      continues: boolean;
    }
  | {
      kind: "process-entries";
      id: string;
      turnId: string;
      groupId: string;
      entries: readonly ChatTimelineEntry[];
      closed: boolean;
      continues: boolean;
    }
  | {
      kind: "thinking";
      id: string;
      turnId: string;
    }
  | {
      kind: "html-render";
      id: string;
      turnId: string;
      htmlRender: HtmlRenderReference;
      activity: ToolActivity;
    }
  | {
      kind: "mcp-app";
      id: string;
      turnId: string;
      mcpApp: McpAppReference;
      activity: ToolActivity;
    }
  | {
      kind: "assistant";
      id: string;
      turnId: string;
      message: ChatMessage;
      streaming: boolean;
      showReasoning: boolean;
      showMeta: boolean;
      alwaysShowMeta: boolean;
      isFinal: boolean;
    }
  | {
      kind: "error";
      id: string;
      error: string;
    };

export interface DeriveTimelineRowsInput {
  readonly blocks: readonly ChatTimelineBlock[];
  readonly running: boolean;
  readonly activeTurnId: string | null;
  readonly activeTurnStartedAt: number | null;
  readonly live: { readonly text: string; readonly reasoning: string } | null;
  readonly expandedTurnIds: ReadonlySet<string>;
  readonly expandedGroupIds: ReadonlySet<string>;
  readonly error?: string | null;
}

/**
 * 将分组的 ChatTimelineBlock 拍平成一维 TimelineRow[]，供 LegendList 虚拟化渲染。
 * 保持与 T3 Code MessagesTimeline 一致的行顺序、原位 working/turn-fold 切换与间距语义。
 */
export function deriveTimelineRows(input: DeriveTimelineRowsInput): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const hasLive = Boolean(input.live?.text || input.live?.reasoning);
  let renderedActiveTurn = false;

  for (const block of input.blocks) {
    if (block.kind === "system") {
      rows.push({
        kind: "system",
        id: block.id,
        message: block.message,
      });
      continue;
    }

    const turnId = block.turnId;
    const isRunningTurn = input.running && turnId === input.activeTurnId;
    if (isRunningTurn) renderedActiveTurn = true;
    const start = isRunningTurn
      ? (input.activeTurnStartedAt ?? turnStartedAt(block.entries))
      : turnStartedAt(block.entries);
    const liveAt = start ?? 0;

    const contentEntries: readonly ChatTimelineEntry[] =
      isRunningTurn && hasLive && input.live
        ? [
            ...block.entries,
            {
              kind: "message",
              id: `live-assistant:${turnId}`,
              at: liveAt,
              message: {
                id: `live-assistant:${turnId}`,
                role: "assistant",
                text: input.live.text,
                reasoning: input.live.reasoning,
                streaming: true,
                turnId,
                createdAt: liveAt,
              },
            },
          ]
        : block.entries;

    const content = deriveTurnContent(contentEntries, isRunningTurn);
    const finalReply = [...content]
      .reverse()
      .find((item) => item.kind === "message" && item.message.role === "assistant");
    const hasProcess =
      content.some((item) => item.kind === "process") ||
      content.some(
        (item) =>
          item.kind === "message" &&
          item.message.role === "assistant" &&
          item.id !== finalReply?.id,
      );
    const firstUser =
      content[0]?.kind === "message" && content[0].message.role === "user" ? content[0] : null;
    const bodyBlocks = firstUser ? content.slice(1) : content;
    const activeSubagents = block.entries.filter(
      (entry) => entry.kind === "subagent" && entry.subagent.status === "running",
    ).length;
    const end = turnEndedAt(block.entries);
    const turnExpanded = input.expandedTurnIds.has(turnId);
    const firstBodyIsUser =
      bodyBlocks[0]?.kind === "message" && bodyBlocks[0].message.role === "user";

    if (firstUser) {
      rows.push({
        kind: "user",
        id: firstUser.id,
        turnId,
        message: firstUser.message,
        groupedWithPrevious: false,
        groupedWithNext: firstBodyIsUser && !isRunningTurn && !hasProcess,
      });
    }

    if (isRunningTurn) {
      rows.push({
        kind: "working",
        id: `working:${turnId}`,
        turnId,
        startedAt: start,
        activeSubagents,
      });
    } else if (hasProcess) {
      rows.push({
        kind: "turn-fold",
        id: `turn-fold:${turnId}`,
        turnId,
        expanded: turnExpanded,
        durationMs: start !== null && end !== null ? Math.max(0, end - start) : null,
        endedAt: end ?? start,
        activeSubagents,
      });
    }

    const visibleBodyBlocks = bodyBlocks.filter((item) => {
      const independent =
        (item.kind === "message" && item.message.role === "user") ||
        item.kind === "html-render" ||
        item.kind === "mcp-app";
      if (!isRunningTurn && hasProcess && !turnExpanded && item.id !== finalReply?.id && !independent) {
        return false;
      }
      return true;
    });

    for (let index = 0; index < visibleBodyBlocks.length; index += 1) {
      const item = visibleBodyBlocks[index]!;
      const prev = visibleBodyBlocks[index - 1];
      const next = visibleBodyBlocks[index + 1];

      if (item.kind === "process") {
        const groupId = `${turnId}:${item.id}`;
        const groupExpanded = input.expandedGroupIds.has(groupId);
        const nextIsProcess = next?.kind === "process";
        rows.push({
          kind: "process-header",
          id: `process-header:${groupId}`,
          turnId,
          groupId,
          entries: item.entries,
          closed: item.closed,
          expanded: groupExpanded,
          continues: nextIsProcess,
        });
        if (groupExpanded) {
          rows.push({
            kind: "process-entries",
            id: `process-entries:${groupId}`,
            turnId,
            groupId,
            entries: item.entries,
            closed: item.closed,
            continues: nextIsProcess,
          });
        }
        continue;
      }

      if (item.kind === "html-render") {
        rows.push({
          kind: "html-render",
          id: item.id,
          turnId,
          htmlRender: item.htmlRender,
          activity: item.activity,
        });
        continue;
      }

      if (item.kind === "mcp-app") {
        rows.push({
          kind: "mcp-app",
          id: item.id,
          turnId,
          mcpApp: item.mcpApp,
          activity: item.activity,
        });
        continue;
      }

      if (item.message.role === "user") {
        const prevIsUser = prev?.kind === "message" && prev.message.role === "user";
        const nextIsUser = next?.kind === "message" && next.message.role === "user";
        rows.push({
          kind: "user",
          id: item.id,
          turnId,
          message: item.message,
          groupedWithPrevious:
            prevIsUser || (index === 0 && Boolean(firstUser) && !isRunningTurn && !hasProcess),
          groupedWithNext: nextIsUser,
        });
        continue;
      }

      const isFinal = item.id === finalReply?.id;
      rows.push({
        kind: "assistant",
        id: item.id,
        turnId,
        message: item.message,
        streaming: Boolean(item.message.streaming),
        showReasoning: false,
        showMeta: !isRunningTurn && isFinal,
        alwaysShowMeta: !isRunningTurn && isFinal,
        isFinal,
      });
    }

    if (isRunningTurn && bodyBlocks.length === 0) {
      rows.push({
        kind: "thinking",
        id: `thinking:${turnId}`,
        turnId,
      });
    }
  }

  if (input.running && !renderedActiveTurn) {
    const turnId = input.activeTurnId ?? "live";
    rows.push({
      kind: "working",
      id: `working:${turnId}`,
      turnId,
      startedAt: input.activeTurnStartedAt,
      activeSubagents: 0,
    });
    if (hasLive && input.live) {
      rows.push({
        kind: "assistant",
        id: `live-assistant:${turnId}`,
        turnId,
        message: {
          id: `live-assistant:${turnId}`,
          role: "assistant",
          text: input.live.text,
          reasoning: input.live.reasoning,
          streaming: true,
          turnId,
          createdAt: input.activeTurnStartedAt ?? 0,
        },
        streaming: true,
        showReasoning: true,
        showMeta: false,
        alwaysShowMeta: false,
        isFinal: true,
      });
    } else {
      rows.push({
        kind: "thinking",
        id: `thinking:${turnId}`,
        turnId,
      });
    }
  }

  if (input.error) {
    rows.push({
      kind: "error",
      id: "thread-error-row",
      error: input.error,
    });
  }

  return rows;
}

export function findTurnFirstRowIndex(rows: readonly TimelineRow[], turnId: string): number {
  return rows.findIndex((row) => "turnId" in row && row.turnId === turnId);
}
