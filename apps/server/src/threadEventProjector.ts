import { randomUUID } from "node:crypto";
import type { SessionEvent } from "@github/copilot-sdk";
import type {
  ChatMessage,
  ContextUsage,
  MessageAttachment,
  SubagentActivity,
  SubagentMessage,
  ThreadEvent,
  ThreadMeta,
  ToolActivity,
} from "@cca/protocol";
import {
  activityName,
  contextUsageFromData,
  copySubagent,
  enrichActivityArtifacts,
  isInternalUserMessage,
  parseToolArguments,
  stringArgument,
  stringifyArguments,
  toolResult,
  visibleUserMessageText,
  type SubagentStartData,
} from "./copilotHelpers.js";

export interface PendingAssistantState {
  messageId: string | null;
  turnId: string;
  text: string;
  reasoning: string;
  startedAt: number;
}

export interface ThreadProjectionState {
  threadId: string;
  messages: ChatMessage[];
  activities: ToolActivity[];
  subagents: SubagentActivity[];
  lastError: string | null;
  running: boolean;
  currentTurnId: string | null;
  currentTurnStartedAt: number | null;
  pendingAssistant: PendingAssistantState | null;
  pendingUserAttachments: MessageAttachment[];
  pendingUserAuthorId: string;
  historyLoaded: boolean;
}

export interface ThreadProjectionHooks {
  emit(threadId: string, event: ThreadEvent): void;
  getThread(threadId: string): ThreadMeta | undefined;
  upsertThread(thread: ThreadMeta): void;
  updateContextUsage(usage: ContextUsage | undefined, emitEvent?: boolean): void;
  finishTurn(): void;
  shellChanged(): void;
  onSessionShutdown(): void;
}

function pendingReasoning(rt: ThreadProjectionState): string | undefined {
  return rt.pendingAssistant?.reasoning;
}

export function commitPendingAssistant(
  rt: ThreadProjectionState,
  emit: ((threadId: string, event: ThreadEvent) => void) | null = null,
): void {
  const pending = rt.pendingAssistant;
  rt.pendingAssistant = null;
  if (!pending || (!pending.text && !pending.reasoning)) return;

  const message: ChatMessage = {
    id: pending.messageId ?? `partial-${pending.turnId || "turn"}`,
    role: "assistant",
    text: pending.text,
    reasoning: pending.reasoning || undefined,
    turnId: pending.turnId,
    createdAt: pending.startedAt,
  };
  const index = rt.messages.findIndex((candidate) => candidate.id === message.id);
  if (index >= 0) rt.messages[index] = message;
  else rt.messages.push(message);
  if (emit) emit(rt.threadId, { kind: "assistant.message", message });
}

function ensurePendingAssistant(
  rt: ThreadProjectionState,
  turnId: string,
  startedAt: number,
  messageId?: string,
  emitPrevious: ((threadId: string, event: ThreadEvent) => void) | null = null,
): PendingAssistantState {
  const pending = rt.pendingAssistant;
  if (
    pending &&
    (pending.turnId !== turnId ||
      (messageId && pending.messageId && pending.messageId !== messageId))
  ) {
    commitPendingAssistant(rt, emitPrevious);
  }
  if (!rt.pendingAssistant) {
    rt.pendingAssistant = {
      messageId: messageId ?? null,
      turnId,
      text: "",
      reasoning: "",
      startedAt,
    };
  } else if (messageId && !rt.pendingAssistant.messageId) {
    rt.pendingAssistant.messageId = messageId;
  }
  return rt.pendingAssistant;
}

function findSubagent(
  rt: ThreadProjectionState,
  agentId: string | undefined,
  toolCallId?: string,
): SubagentActivity | undefined {
  return rt.subagents.find(
    (subagent) =>
      (agentId && subagent.id === agentId) ||
      (toolCallId && subagent.toolCallId === toolCallId),
  );
}

function spawningActivity(rt: ThreadProjectionState, toolCallId: string) {
  const rootActivity = rt.activities.find((activity) => activity.id === toolCallId);
  if (rootActivity) return { activity: rootActivity, parentAgentId: undefined };
  for (const subagent of rt.subagents) {
    const activity = subagent.activities.find((candidate) => candidate.id === toolCallId);
    if (activity) return { activity, parentAgentId: subagent.id };
  }
  return undefined;
}

function enrichSubagentFromTool(
  subagent: SubagentActivity,
  activity: ToolActivity,
  parentAgentId?: string,
) {
  const args = parseToolArguments(activity.args);
  subagent.parentAgentId ??= parentAgentId;
  subagent.prompt ??= stringArgument(args, "prompt", "task");
  const description = stringArgument(args, "description", "name");
  if (description) subagent.taskDescription = description;
  const agentName = stringArgument(args, "subagent_type", "agent_type", "agentType");
  if (agentName && subagent.agentName === "subagent") subagent.agentName = agentName;
}

function activateSubagent(subagent: SubagentActivity) {
  if (subagent.status === "running") return;
  subagent.status = "running";
  subagent.idleSince = undefined;
  subagent.endedAt = undefined;
  subagent.durationMs = undefined;
  subagent.totalTokens = undefined;
  subagent.totalToolCalls = undefined;
  subagent.error = undefined;
}

function ensureSubagent(
  rt: ThreadProjectionState,
  agentId: string | undefined,
  toolCallId: string | undefined,
  startedAt: number,
  data?: SubagentStartData,
): SubagentActivity {
  const existing = findSubagent(rt, agentId, toolCallId);
  if (existing) {
    if (toolCallId) existing.toolCallId = toolCallId;
    if (data) {
      existing.agentName = data.agentName;
      existing.agentDisplayName = data.agentDisplayName;
      existing.agentDescription = data.agentDescription;
      existing.model = data.model ?? existing.model;
    }
    const spawning = toolCallId ? spawningActivity(rt, toolCallId) : undefined;
    if (spawning) {
      enrichSubagentFromTool(existing, spawning.activity, spawning.parentAgentId);
    }
    return existing;
  }

  const id = agentId ?? toolCallId ?? `subagent-${randomUUID()}`;
  const resolvedToolCallId = toolCallId ?? id;
  const subagent: SubagentActivity = {
    id,
    turnId: rt.currentTurnId ?? "",
    toolCallId: resolvedToolCallId,
    agentName: data?.agentName ?? "subagent",
    agentDisplayName: data?.agentDisplayName ?? "子代理",
    agentDescription: data?.agentDescription ?? "正在执行委派任务",
    model: data?.model,
    status: "running",
    messages: [],
    activities: [],
    startedAt,
  };
  const spawning = spawningActivity(rt, resolvedToolCallId);
  if (spawning) {
    enrichSubagentFromTool(subagent, spawning.activity, spawning.parentAgentId);
  }
  rt.subagents.push(subagent);
  return subagent;
}

function upsertSubagentMessage(subagent: SubagentActivity, message: SubagentMessage) {
  const index = subagent.messages.findIndex((candidate) => candidate.id === message.id);
  if (index >= 0) subagent.messages[index] = message;
  else subagent.messages.push(message);
}

function commitPendingSubagentMessage(subagent: SubagentActivity) {
  const live = subagent.live;
  subagent.live = undefined;
  if (!live || (!live.text && !live.reasoning)) return;
  upsertSubagentMessage(subagent, {
    id: live.messageId ?? `partial-${subagent.id}-${subagent.messages.length}`,
    role: "assistant",
    text: live.text,
    reasoning: live.reasoning || undefined,
    createdAt: live.startedAt,
  });
}

function ensurePendingSubagentMessage(
  subagent: SubagentActivity,
  startedAt: number,
  messageId?: string,
) {
  if (
    subagent.live &&
    messageId &&
    subagent.live.messageId &&
    subagent.live.messageId !== messageId
  ) {
    commitPendingSubagentMessage(subagent);
  }
  if (!subagent.live) {
    subagent.live = { messageId, text: "", reasoning: "", startedAt };
  } else if (messageId && !subagent.live.messageId) {
    subagent.live.messageId = messageId;
  }
  return subagent.live;
}

function captureDelegatedToolResult(
  rt: ThreadProjectionState,
  activity: ToolActivity,
  createdAt: number,
): SubagentActivity | undefined {
  const subagent = findSubagent(rt, undefined, activity.id);
  if (
    !subagent ||
    subagent.status !== "complete" ||
    activity.status !== "complete" ||
    !activity.result ||
    subagent.messages.length > 0 ||
    subagent.live
  ) {
    return subagent;
  }
  upsertSubagentMessage(subagent, {
    id: `result-${activity.id}`,
    role: "assistant",
    text: activity.result,
    createdAt,
  });
  return subagent;
}

export function failRunningTools(
  rt: ThreadProjectionState,
  message: string,
  endedAt: number,
  emit: (threadId: string, event: ThreadEvent) => void,
): void {
  for (const activity of rt.activities) {
    if (activity.status !== "running") continue;
    activity.status = "error";
    activity.result = message;
    activity.endedAt = endedAt;
    emit(rt.threadId, { kind: "tool.complete", activity });
  }
}

export function failRunningSubagents(
  rt: ThreadProjectionState,
  message: string,
  endedAt: number,
  emit: (threadId: string, event: ThreadEvent) => void,
  status: "error" | "cancelled" = "error",
  includeIdle = false,
): void {
  for (const subagent of rt.subagents) {
    if (subagent.status !== "running" && !(includeIdle && subagent.status === "idle")) {
      continue;
    }
    commitPendingSubagentMessage(subagent);
    subagent.status = status;
    subagent.error = message;
    subagent.idleSince = undefined;
    subagent.endedAt = endedAt;
    for (const activity of subagent.activities) {
      if (activity.status !== "running") continue;
      activity.status = "error";
      activity.result = message;
      activity.endedAt = endedAt;
    }
    emit(rt.threadId, { kind: "subagent.update", subagent: copySubagent(subagent) });
  }
}

export function projectLiveSessionEvent(
  rt: ThreadProjectionState,
  event: SessionEvent,
  hooks: ThreadProjectionHooks,
): void {
  const threadId = rt.threadId;
  const ts = Date.parse(event.timestamp) || Date.now();
  const emitSubagent = (subagent: SubagentActivity) => {
    hooks.emit(threadId, { kind: "subagent.update", subagent: copySubagent(subagent) });
  };

  switch (event.type) {
    case "assistant.turn_start": {
      if (event.agentId) break;
      const turnId = rt.currentTurnId ?? event.data.turnId;
      rt.currentTurnId = turnId;
      if (!rt.running) {
        rt.running = true;
        rt.currentTurnStartedAt = ts;
        hooks.emit(threadId, { kind: "turn.start", turnId, startedAt: ts });
        hooks.shellChanged();
      }
      break;
    }
    case "assistant.turn_end": {
      // A single user request can contain several assistant turns separated by tools.
      // session.idle is the authoritative end of the complete request.
      break;
    }
    case "user.message": {
      const data = event.data;
      if (isInternalUserMessage(data)) break;
      if (event.agentId) {
        const subagent = ensureSubagent(rt, event.agentId, undefined, ts);
        activateSubagent(subagent);
        subagent.prompt ??= data.content;
        upsertSubagentMessage(subagent, {
          id: event.id,
          role: "user",
          text: data.content,
          createdAt: ts,
        });
        emitSubagent(subagent);
        break;
      }
      const visibleText = visibleUserMessageText(data.content);
      const turnId = rt.currentTurnId ?? `turn-${randomUUID()}`;
      rt.currentTurnId = turnId;
      const message: ChatMessage = {
        id: event.id,
        role: "user",
        text: visibleText,
        authorId: rt.pendingUserAuthorId || undefined,
        attachments: rt.pendingUserAttachments.length > 0 ? rt.pendingUserAttachments : undefined,
        turnId,
        createdAt: ts,
      };
      rt.pendingUserAttachments = [];
      rt.pendingUserAuthorId = "";
      rt.messages.push(message);
      hooks.emit(threadId, { kind: "user.message", message });

      const thread = hooks.getThread(threadId);
      if (thread) {
        const title =
          thread.title === "新会话" || thread.title === "New chat"
            ? visibleText.replace(/\s+/g, " ").trim().slice(0, 40) || thread.title
            : thread.title;
        hooks.upsertThread({
          ...thread,
          title,
          messageAttachments: {
            ...thread.messageAttachments,
            ...(message.attachments ? { [message.id]: message.attachments } : {}),
          },
          messageAuthors: {
            ...thread.messageAuthors,
            ...(message.authorId ? { [message.id]: message.authorId } : {}),
          },
          updatedAt: ts,
        });
        if (title !== thread.title) {
          hooks.emit(threadId, { kind: "title", title });
          hooks.shellChanged();
        }
      }
      break;
    }
    case "assistant.message_delta": {
      const data = event.data;
      if (event.agentId) {
        const subagent = ensureSubagent(rt, event.agentId, undefined, ts);
        activateSubagent(subagent);
        const live = ensurePendingSubagentMessage(subagent, ts, data.messageId);
        live.text += data.deltaContent;
        hooks.emit(threadId, {
          kind: "subagent.message_delta",
          subagentId: subagent.id,
          messageId: data.messageId,
          delta: data.deltaContent,
          startedAt: live.startedAt,
        });
        break;
      }
      const pending = ensurePendingAssistant(
        rt,
        rt.currentTurnId ?? "",
        ts,
        data.messageId,
        hooks.emit,
      );
      pending.text += data.deltaContent;
      hooks.emit(threadId, {
        kind: "assistant.delta",
        messageId: data.messageId,
        turnId: rt.currentTurnId ?? "",
        delta: data.deltaContent,
      });
      break;
    }
    case "assistant.reasoning_delta": {
      const data = event.data;
      if (event.agentId) {
        const subagent = ensureSubagent(rt, event.agentId, undefined, ts);
        activateSubagent(subagent);
        const live = ensurePendingSubagentMessage(subagent, ts);
        live.reasoning += data.deltaContent;
        hooks.emit(threadId, {
          kind: "subagent.reasoning_delta",
          subagentId: subagent.id,
          delta: data.deltaContent,
          startedAt: live.startedAt,
        });
        break;
      }
      const pending = ensurePendingAssistant(rt, rt.currentTurnId ?? "", ts, undefined, hooks.emit);
      pending.reasoning += data.deltaContent;
      hooks.emit(threadId, {
        kind: "assistant.reasoning_delta",
        messageId: data.reasoningId,
        turnId: rt.currentTurnId ?? "",
        delta: data.deltaContent,
      });
      break;
    }
    case "assistant.message": {
      const data = event.data;
      const generatedAttachments = (data as typeof data & { attachments?: MessageAttachment[] }).attachments;
      if (event.agentId) {
        const subagent = ensureSubagent(rt, event.agentId, undefined, ts);
        const live = subagent.live;
        const sameMessage = !live?.messageId || live.messageId === data.messageId;
        const reasoning = data.reasoningText || (sameMessage ? live?.reasoning : undefined);
        if (!data.content && !reasoning) break;
        if (live?.messageId && live.messageId !== data.messageId) {
          commitPendingSubagentMessage(subagent);
        } else {
          subagent.live = undefined;
        }
        upsertSubagentMessage(subagent, {
          id: data.messageId,
          role: "assistant",
          text: data.content,
          reasoning: reasoning || undefined,
          createdAt: ts,
        });
        emitSubagent(subagent);
        break;
      }
      const reasoning = data.reasoningText || pendingReasoning(rt);
      if (!data.content && !reasoning && !generatedAttachments?.length) break;
      const message: ChatMessage = {
        id: data.messageId,
        role: "assistant",
        text: data.content,
        reasoning: reasoning || undefined,
        ...(generatedAttachments?.length ? { attachments: generatedAttachments } : {}),
        turnId: rt.currentTurnId ?? data.turnId ?? "",
        createdAt: ts,
      };
      rt.pendingAssistant = null;
      const partialId = `partial-${message.turnId || "turn"}`;
      rt.messages = rt.messages.filter((candidate) => candidate.id !== partialId);
      const index = rt.messages.findIndex((candidate) => candidate.id === message.id);
      if (index >= 0) rt.messages[index] = message;
      else rt.messages.push(message);
      const thread = hooks.getThread(threadId);
      if (thread && generatedAttachments?.length) {
        hooks.upsertThread({
          ...thread,
          messageAttachments: {
            ...thread.messageAttachments,
            [message.id]: generatedAttachments,
          },
          updatedAt: ts,
        });
      }
      hooks.emit(threadId, { kind: "assistant.message", message });
      break;
    }
    case "tool.execution_start": {
      const data = event.data;
      const activity: ToolActivity = {
        id: data.toolCallId,
        turnId: rt.currentTurnId ?? "",
        toolName: activityName(data),
        status: "running",
        args: stringifyArguments(data.arguments),
        startedAt: ts,
      };
      if (event.agentId) {
        const subagent = ensureSubagent(rt, event.agentId, undefined, ts);
        activateSubagent(subagent);
        const index = subagent.activities.findIndex((candidate) => candidate.id === activity.id);
        if (index >= 0) subagent.activities[index] = activity;
        else subagent.activities.push(activity);
        const child = findSubagent(rt, undefined, activity.id);
        if (child) enrichSubagentFromTool(child, activity, subagent.id);
        emitSubagent(subagent);
        if (child) emitSubagent(child);
        break;
      }
      const index = rt.activities.findIndex((candidate) => candidate.id === activity.id);
      if (index >= 0) rt.activities[index] = activity;
      else rt.activities.push(activity);
      const delegated = findSubagent(rt, undefined, activity.id);
      if (delegated) {
        enrichSubagentFromTool(delegated, activity);
        emitSubagent(delegated);
      }
      hooks.emit(threadId, { kind: "tool.start", activity });
      break;
    }
    case "tool.execution_complete": {
      const data = event.data;
      if (event.agentId) {
        const subagent = ensureSubagent(rt, event.agentId, undefined, ts);
        const existing = subagent.activities.find((a) => a.id === data.toolCallId);
        const activity: ToolActivity = existing ?? {
          id: data.toolCallId,
          turnId: rt.currentTurnId ?? "",
          toolName: data.toolDescription?.name ?? "tool",
          status: "running",
          startedAt: ts,
        };
        activity.status = data.success ? "complete" : "error";
        activity.result = toolResult(data);
        activity.endedAt = ts;
        enrichActivityArtifacts(activity);
        if (!existing) subagent.activities.push(activity);
        const delegated = captureDelegatedToolResult(rt, activity, ts);
        emitSubagent(subagent);
        if (delegated) emitSubagent(delegated);
        break;
      }
      const existing = rt.activities.find((a) => a.id === data.toolCallId);
      const activity: ToolActivity = existing ?? {
        id: data.toolCallId,
        turnId: rt.currentTurnId ?? "",
        toolName: data.toolDescription?.name ?? "tool",
        status: "running",
        startedAt: ts,
      };
      activity.status = data.success ? "complete" : "error";
      activity.result = toolResult(data);
      activity.endedAt = ts;
      enrichActivityArtifacts(activity);
      if (!existing) rt.activities.push(activity);
      const delegated = captureDelegatedToolResult(rt, activity, ts);
      hooks.emit(threadId, { kind: "tool.complete", activity });
      if (delegated) emitSubagent(delegated);
      break;
    }
    case "subagent.started": {
      const subagent = ensureSubagent(rt, event.agentId, event.data.toolCallId, ts, event.data);
      activateSubagent(subagent);
      emitSubagent(subagent);
      break;
    }
    case "subagent.completed": {
      const data = event.data;
      const subagent = ensureSubagent(rt, event.agentId, data.toolCallId, ts);
      commitPendingSubagentMessage(subagent);
      subagent.status = "complete";
      subagent.idleSince = undefined;
      subagent.agentName = data.agentName;
      subagent.agentDisplayName = data.agentDisplayName;
      subagent.model = data.model ?? subagent.model;
      subagent.endedAt = ts;
      subagent.durationMs = data.durationMs;
      subagent.totalTokens = data.totalTokens;
      subagent.totalToolCalls = data.totalToolCalls;
      emitSubagent(subagent);
      break;
    }
    case "subagent.failed": {
      const data = event.data;
      const subagent = ensureSubagent(rt, event.agentId, data.toolCallId, ts);
      commitPendingSubagentMessage(subagent);
      subagent.status = "error";
      subagent.idleSince = undefined;
      subagent.agentName = data.agentName;
      subagent.agentDisplayName = data.agentDisplayName;
      subagent.model = data.model ?? subagent.model;
      subagent.endedAt = ts;
      subagent.durationMs = data.durationMs;
      subagent.totalTokens = data.totalTokens;
      subagent.totalToolCalls = data.totalToolCalls;
      subagent.error = data.error;
      emitSubagent(subagent);
      break;
    }
    case "system.notification": {
      const notification = event.data.kind;
      if (notification.type === "agent_idle") {
        const subagent = ensureSubagent(rt, notification.agentId, undefined, ts);
        commitPendingSubagentMessage(subagent);
        subagent.status = "idle";
        subagent.agentName = notification.agentType;
        subagent.taskDescription ??= notification.description;
        subagent.idleSince = ts;
        subagent.endedAt = undefined;
        subagent.error = undefined;
        emitSubagent(subagent);
      } else if (notification.type === "agent_completed") {
        const subagent = ensureSubagent(rt, notification.agentId, undefined, ts);
        commitPendingSubagentMessage(subagent);
        subagent.status = notification.status === "completed" ? "complete" : "error";
        subagent.agentName = notification.agentType;
        subagent.taskDescription ??= notification.description;
        subagent.prompt ??= notification.prompt;
        subagent.idleSince = undefined;
        subagent.endedAt = ts;
        if (notification.status === "failed") subagent.error ??= "子代理执行失败";
        emitSubagent(subagent);
      }
      break;
    }
    case "session.usage_info": {
      if (event.agentId) break;
      const usage = contextUsageFromData(event.data);
      if (usage) hooks.updateContextUsage(usage, true);
      break;
    }
    case "session.idle": {
      if (event.agentId) break;
      failRunningTools(rt, event.data.aborted ? "工具执行已中止" : "工具执行未正常结束", ts, hooks.emit);
      failRunningSubagents(
        rt,
        event.data.aborted ? "子代理执行已中止" : "子代理执行未正常结束",
        ts,
        hooks.emit,
      );
      hooks.finishTurn();
      break;
    }
    case "session.error": {
      if (event.agentId) break;
      failRunningTools(rt, event.data.message, ts, hooks.emit);
      failRunningSubagents(rt, event.data.message, ts, hooks.emit);
      rt.lastError = event.data.message;
      hooks.emit(threadId, { kind: "error", message: event.data.message });
      hooks.finishTurn();
      break;
    }
    case "abort": {
      if (event.agentId) break;
      failRunningTools(rt, "工具执行已中止", ts, hooks.emit);
      failRunningSubagents(rt, "子代理执行已中止", ts, hooks.emit, "cancelled");
      hooks.finishTurn();
      break;
    }
    case "session.shutdown": {
      if (event.agentId) break;
      const wasRunning = rt.running;
      hooks.onSessionShutdown();
      console.warn(`[cca] Copilot session shutdown thread=${threadId} running=${wasRunning}`);
      failRunningTools(rt, "模型会话已断开", ts, hooks.emit);
      failRunningSubagents(rt, "模型会话已断开", ts, hooks.emit, "cancelled", true);
      if (wasRunning) {
        rt.lastError = "模型会话意外断开，请重试";
        hooks.emit(threadId, { kind: "error", message: rt.lastError });
      }
      hooks.finishTurn();
      break;
    }
    default:
      break;
  }
}

export function replayHistoryEvents(
  rt: ThreadProjectionState,
  events: SessionEvent[],
  hooks: Pick<ThreadProjectionHooks, "getThread" | "updateContextUsage">,
): void {
  let currentTurnId: string | null | undefined;
  try {
    currentTurnId = rt.currentTurnId;
    rt.pendingAssistant = null;
    rt.subagents = [];
    rt.lastError = null;
    let turnId = "";
    let lastTimestamp = Date.now();
    for (const event of events) {
      const ts = Date.parse(event.timestamp) || Date.now();
      lastTimestamp = ts;
      switch (event.type) {
        case "assistant.turn_start":
          if (!event.agentId && !turnId) turnId = event.data.turnId;
          break;
        case "user.message": {
          const data = event.data;
          if (isInternalUserMessage(data)) break;
          if (event.agentId) {
            const subagent = ensureSubagent(rt, event.agentId, undefined, ts);
            activateSubagent(subagent);
            subagent.prompt ??= data.content;
            upsertSubagentMessage(subagent, {
              id: event.id,
              role: "user",
              text: data.content,
              createdAt: ts,
            });
            break;
          }
          commitPendingAssistant(rt, null);
          rt.lastError = null;
          turnId = `turn-${randomUUID()}`;
          rt.currentTurnId = turnId;
          const thread = hooks.getThread(rt.threadId);
          rt.messages.push({
            id: event.id,
            role: "user",
            text: visibleUserMessageText(data.content),
            authorId: thread?.messageAuthors?.[event.id],
            attachments: thread?.messageAttachments?.[event.id],
            turnId,
            createdAt: ts,
          });
          break;
        }
        case "assistant.message_delta": {
          const data = event.data;
          if (event.agentId) {
            const subagent = ensureSubagent(rt, event.agentId, undefined, ts);
            activateSubagent(subagent);
            ensurePendingSubagentMessage(subagent, ts, data.messageId).text += data.deltaContent;
            break;
          }
          const pending = ensurePendingAssistant(rt, turnId, ts, data.messageId, null);
          pending.text += data.deltaContent;
          break;
        }
        case "assistant.reasoning_delta": {
          if (event.agentId) {
            const subagent = ensureSubagent(rt, event.agentId, undefined, ts);
            activateSubagent(subagent);
            ensurePendingSubagentMessage(subagent, ts).reasoning += event.data.deltaContent;
            break;
          }
          const pending = ensurePendingAssistant(rt, turnId, ts, undefined, null);
          pending.reasoning += event.data.deltaContent;
          break;
        }
        case "assistant.message": {
          const data = event.data;
          if (event.agentId) {
            const subagent = ensureSubagent(rt, event.agentId, undefined, ts);
            const live = subagent.live;
            const sameMessage = !live?.messageId || live.messageId === data.messageId;
            const reasoning = data.reasoningText || (sameMessage ? live?.reasoning : undefined);
            if (!data.content && !reasoning) break;
            if (live?.messageId && live.messageId !== data.messageId) {
              commitPendingSubagentMessage(subagent);
            } else {
              subagent.live = undefined;
            }
            upsertSubagentMessage(subagent, {
              id: data.messageId,
              role: "assistant",
              text: data.content,
              reasoning: reasoning || undefined,
              createdAt: ts,
            });
            break;
          }
          const attachments =
            (data as typeof data & { attachments?: MessageAttachment[] }).attachments ??
            hooks.getThread(rt.threadId)?.messageAttachments?.[data.messageId];
          const reasoning = data.reasoningText || pendingReasoning(rt);
          if (!data.content && !reasoning && !attachments?.length) break;
          rt.pendingAssistant = null;
          rt.messages.push({
            id: data.messageId,
            role: "assistant",
            text: data.content,
            reasoning: reasoning || undefined,
            ...(attachments?.length ? { attachments } : {}),
            turnId,
            createdAt: ts,
          });
          break;
        }
        case "tool.execution_start": {
          const data = event.data;
          const activity: ToolActivity = {
            id: data.toolCallId,
            turnId,
            toolName: activityName(data),
            status: "running",
            args: stringifyArguments(data.arguments),
            startedAt: ts,
          };
          if (event.agentId) {
            const subagent = ensureSubagent(rt, event.agentId, undefined, ts);
            activateSubagent(subagent);
            subagent.activities.push(activity);
            const child = findSubagent(rt, undefined, activity.id);
            if (child) enrichSubagentFromTool(child, activity, subagent.id);
            break;
          }
          rt.activities.push(activity);
          const delegated = findSubagent(rt, undefined, activity.id);
          if (delegated) enrichSubagentFromTool(delegated, activity);
          break;
        }
        case "tool.execution_complete": {
          const data = event.data;
          const owner = event.agentId
            ? ensureSubagent(rt, event.agentId, undefined, ts)
            : undefined;
          const activities = owner?.activities ?? rt.activities;
          const existing = activities.find((a) => a.id === data.toolCallId);
          const activity: ToolActivity = existing ?? {
            id: data.toolCallId,
            turnId,
            toolName: data.toolDescription?.name ?? "tool",
            status: "running",
            startedAt: ts,
          };
          activity.status = data.success ? "complete" : "error";
          activity.result = toolResult(data);
          activity.endedAt = ts;
          enrichActivityArtifacts(activity);
          if (!existing) activities.push(activity);
          captureDelegatedToolResult(rt, activity, ts);
          break;
        }
        case "subagent.started": {
          const subagent = ensureSubagent(rt, event.agentId, event.data.toolCallId, ts, event.data);
          activateSubagent(subagent);
          break;
        }
        case "subagent.completed": {
          const data = event.data;
          const subagent = ensureSubagent(rt, event.agentId, data.toolCallId, ts);
          commitPendingSubagentMessage(subagent);
          subagent.status = "complete";
          subagent.idleSince = undefined;
          subagent.agentName = data.agentName;
          subagent.agentDisplayName = data.agentDisplayName;
          subagent.model = data.model ?? subagent.model;
          subagent.endedAt = ts;
          subagent.durationMs = data.durationMs;
          subagent.totalTokens = data.totalTokens;
          subagent.totalToolCalls = data.totalToolCalls;
          break;
        }
        case "subagent.failed": {
          const data = event.data;
          const subagent = ensureSubagent(rt, event.agentId, data.toolCallId, ts);
          commitPendingSubagentMessage(subagent);
          subagent.status = "error";
          subagent.idleSince = undefined;
          subagent.agentName = data.agentName;
          subagent.agentDisplayName = data.agentDisplayName;
          subagent.model = data.model ?? subagent.model;
          subagent.endedAt = ts;
          subagent.durationMs = data.durationMs;
          subagent.totalTokens = data.totalTokens;
          subagent.totalToolCalls = data.totalToolCalls;
          subagent.error = data.error;
          break;
        }
        case "system.notification": {
          const notification = event.data.kind;
          if (notification.type === "agent_idle") {
            const subagent = ensureSubagent(rt, notification.agentId, undefined, ts);
            commitPendingSubagentMessage(subagent);
            subagent.status = "idle";
            subagent.agentName = notification.agentType;
            subagent.taskDescription ??= notification.description;
            subagent.idleSince = ts;
            subagent.endedAt = undefined;
            subagent.error = undefined;
          } else if (notification.type === "agent_completed") {
            const subagent = ensureSubagent(rt, notification.agentId, undefined, ts);
            commitPendingSubagentMessage(subagent);
            subagent.status = notification.status === "completed" ? "complete" : "error";
            subagent.agentName = notification.agentType;
            subagent.taskDescription ??= notification.description;
            subagent.prompt ??= notification.prompt;
            subagent.idleSince = undefined;
            subagent.endedAt = ts;
            if (notification.status === "failed") subagent.error ??= "子代理执行失败";
          }
          break;
        }
        case "session.usage_info": {
          if (event.agentId) break;
          const usage = contextUsageFromData(event.data);
          if (usage) hooks.updateContextUsage(usage, false);
          break;
        }
        case "session.error":
          if (!event.agentId) rt.lastError = event.data.message;
          break;
        default:
          break;
      }
    }
    commitPendingAssistant(rt, null);
    for (const activity of rt.activities) {
      if (activity.status !== "running") continue;
      activity.status = "error";
      activity.result = "工具执行被中断";
      activity.endedAt = lastTimestamp;
    }
    for (const subagent of rt.subagents) {
      if (subagent.status !== "running" && subagent.status !== "idle") continue;
      commitPendingSubagentMessage(subagent);
      subagent.status = "cancelled";
      subagent.error = "子代理执行已中断";
      subagent.idleSince = undefined;
      subagent.endedAt = lastTimestamp;
      for (const activity of subagent.activities) {
        if (activity.status !== "running") continue;
        activity.status = "error";
        activity.result = "工具执行被中断";
        activity.endedAt = lastTimestamp;
      }
    }
    rt.historyLoaded = true;
  } catch (err) {
    console.error("rebuild history failed", err);
  } finally {
    if (currentTurnId !== undefined) rt.currentTurnId = currentTurnId;
  }
}
