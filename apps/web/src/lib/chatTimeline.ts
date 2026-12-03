import type {
  ChatMessage,
  HtmlRenderReference,
  McpAppReference,
  SubagentActivity,
  ToolActivity,
} from "@cca/protocol";

export type ChatTimelineEntry =
  | { kind: "message"; id: string; at: number; message: ChatMessage }
  | { kind: "tool"; id: string; at: number; activity: ToolActivity }
  | { kind: "subagent"; id: string; at: number; subagent: SubagentActivity };

export type ChatTimelineBlock =
  | { kind: "system"; id: string; at: number; message: ChatMessage }
  | {
      kind: "turn";
      id: string;
      at: number;
      turnId: string;
      entries: ChatTimelineEntry[];
    };

export type TurnContentBlock =
  | { kind: "message"; id: string; message: ChatMessage }
  | { kind: "process"; id: string; entries: ChatTimelineEntry[]; closed: boolean }
  | { kind: "html-render"; id: string; htmlRender: HtmlRenderReference; activity: ToolActivity }
  | { kind: "mcp-app"; id: string; mcpApp: McpAppReference; activity: ToolActivity };

/** Replies and user input delimit independently collapsible runs of tools and reasoning. */
export function deriveTurnContent(
  entries: readonly ChatTimelineEntry[],
  running = false,
): TurnContentBlock[] {
  const blocks: TurnContentBlock[] = [];
  let pending: ChatTimelineEntry[] = [];
  const flush = (closed: boolean) => {
    if (pending.length === 0) return;
    blocks.push({ kind: "process", id: `process:${pending[0]!.id}`, entries: pending, closed });
    pending = [];
  };
  for (const entry of entries) {
    if (entry.kind === "tool") {
      pending.push(entry);
      if (entry.activity.status === "complete" && entry.activity.htmlRender) {
        flush(true);
        blocks.push({
          kind: "html-render",
          id: `html-render:${entry.activity.id}:${entry.activity.htmlRender.id}`,
          htmlRender: entry.activity.htmlRender,
          activity: entry.activity,
        });
      } else if (entry.activity.status === "complete" && entry.activity.mcpApp) {
        flush(true);
        blocks.push({
          kind: "mcp-app",
          id: `mcp-app:${entry.activity.id}:${entry.activity.mcpApp.id}`,
          mcpApp: entry.activity.mcpApp,
          activity: entry.activity,
        });
      }
      continue;
    }
    if (entry.kind !== "message") {
      pending.push(entry);
      continue;
    }
    const message = entry.message;
    if (message.role === "assistant") {
      if (message.reasoning?.trim()) {
        pending.push({ ...entry, message: { ...message, text: "", attachments: undefined } });
      }
      if (!message.text.trim() && !message.attachments?.length) continue;
    }
    flush(true);
    blocks.push({ kind: "message", id: entry.id, message });
  }
  flush(!running);
  return blocks;
}

const REASONING_PREVIEW_MAX_CHARS = 160;

/** Compress the latest non-empty reasoning paragraph into one line, like the harness live detail. */
export function reasoningPreview(text: string): string {
  const paragraphs = text.split(/\r?\n[\t ]*\r?\n/);
  for (let index = paragraphs.length - 1; index >= 0; index -= 1) {
    const paragraph = paragraphs[index]?.replaceAll("**", "").replace(/\s+/g, " ").trim() ?? "";
    if (!paragraph) continue;
    return paragraph.length > REASONING_PREVIEW_MAX_CHARS
      ? `${paragraph.slice(0, REASONING_PREVIEW_MAX_CHARS - 1).trimEnd()}…`
      : paragraph;
  }
  return "";
}

/**
 * Live detail for a running process group. The newest reasoning paragraph
 * stays beside the current activity, so a tool call that follows the thought
 * does not make the thought disappear.
 */
export function latestReasoningPreview(entries: readonly ChatTimelineEntry[]): string {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.kind !== "message" || entry.message.role !== "assistant") continue;
    const preview = reasoningPreview(entry.message.reasoning ?? "");
    if (preview) return preview;
  }
  return "";
}

function entryTurnId(entry: ChatTimelineEntry): string {
  if (entry.kind === "message") return entry.message.turnId;
  return entry.kind === "tool" ? entry.activity.turnId : entry.subagent.turnId;
}

function compareEntries(left: ChatTimelineEntry, right: ChatTimelineEntry): number {
  if (left.at !== right.at) return left.at - right.at;
  if (left.kind !== right.kind) {
    const rank = { message: 0, subagent: 1, tool: 2 } as const;
    return rank[left.kind] - rank[right.kind];
  }
  return left.id.localeCompare(right.id);
}

export function deriveChatTimeline(
  messages: readonly ChatMessage[],
  activities: readonly ToolActivity[],
  subagents: readonly SubagentActivity[] = [],
): ChatTimelineBlock[] {
  const delegatedToolCallIds = new Set(subagents.map((subagent) => subagent.toolCallId));
  const entries: ChatTimelineEntry[] = [
    ...messages.map((message) => ({
      kind: "message" as const,
      id: `message:${message.id}`,
      at: message.createdAt,
      message,
    })),
    ...activities.filter((activity) => !delegatedToolCallIds.has(activity.id)).map((activity) => ({
      kind: "tool" as const,
      id: `tool:${activity.id}`,
      at: activity.startedAt,
      activity,
    })),
    ...subagents.filter((subagent) => !subagent.parentAgentId).map((subagent) => ({
      kind: "subagent" as const,
      id: `subagent:${subagent.id}`,
      at: subagent.startedAt,
      subagent,
    })),
  ].sort(compareEntries);

  const blocks: ChatTimelineBlock[] = [];
  const turnBlocks = new Map<string, Extract<ChatTimelineBlock, { kind: "turn" }>>();

  for (const entry of entries) {
    if (entry.kind === "message" && entry.message.role === "system") {
      blocks.push({
        kind: "system",
        id: entry.id,
        at: entry.at,
        message: entry.message,
      });
      continue;
    }

    const explicitTurnId = entryTurnId(entry).trim();
    const turnId = explicitTurnId || `unscoped:${entry.id}`;
    const existing = turnBlocks.get(turnId);
    if (existing) {
      existing.entries.push(entry);
      existing.at = Math.min(existing.at, entry.at);
      continue;
    }

    const block: Extract<ChatTimelineBlock, { kind: "turn" }> = {
      kind: "turn",
      id: `turn:${turnId}`,
      at: entry.at,
      turnId,
      entries: [entry],
    };
    turnBlocks.set(turnId, block);
    blocks.push(block);
  }

  for (const block of turnBlocks.values()) {
    block.entries.sort(compareEntries);
  }
  blocks.sort((left, right) => left.at - right.at || left.id.localeCompare(right.id));
  return blocks;
}

export function findTerminalAssistantEntry(
  entries: readonly ChatTimelineEntry[],
): Extract<ChatTimelineEntry, { kind: "message" }> | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.kind === "message" && entry.message.role === "assistant") return entry;
  }
  return null;
}

export function turnStartedAt(entries: readonly ChatTimelineEntry[]): number | null {
  const userEntry = entries.find(
    (entry) => entry.kind === "message" && entry.message.role === "user",
  );
  return userEntry?.at ?? entries[0]?.at ?? null;
}

export function turnEndedAt(entries: readonly ChatTimelineEntry[]): number | null {
  let endedAt: number | null = null;
  for (const entry of entries) {
    const candidate = entry.kind === "tool"
      ? (entry.activity.endedAt ?? entry.activity.startedAt)
      : entry.kind === "subagent"
        ? (entry.subagent.endedAt ?? entry.subagent.startedAt)
        : entry.at;
    endedAt = endedAt === null ? candidate : Math.max(endedAt, candidate);
  }
  return endedAt;
}
