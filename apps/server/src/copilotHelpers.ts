import type { ModelCapabilitiesOverride, SessionEvent } from "@github/copilot-sdk";
import {
  extractHtmlRenderFromToolOutput,
  extractMcpAppFromToolOutput,
  flattenModels,
  resolveModelContextWindowTokens,
  resolveThreadModel,
} from "@cca/protocol";
import type {
  AppSettings,
  ContextUsage,
  ModelOption,
  ModelRef,
  ReasoningEffort,
  SubagentActivity,
  ThreadMeta,
  ToolActivity,
} from "@cca/protocol";

export const DETACH_IDLE_MS = 10 * 60 * 1000;
export const MAX_QUEUED_TURNS = 20;
export const MAX_TOOL_RESULT_CHARS = 16_000;
export const COMMIT_MESSAGE_TIMEOUT_MS = 60_000;
export const MAX_GENERATED_COMMIT_MESSAGE_LENGTH = 2_000;
export const MAX_CONTEXT_OUTPUT_RESERVE_TOKENS = 16_000;

export const ULTRA_REASONING_PRIORITY: readonly ReasoningEffort[] = [
  "max",
  "xhigh",
  "high",
  "medium",
  "low",
  "minimal",
  "none",
];

export const STANDARD_SYSTEM_INSTRUCTIONS = [
  "Standard mode is enabled and Ultra mode is disabled. Disregard any Ultra-mode instructions retained from earlier turns or resumed session state.",
  "Do not proactively invoke the spawn_agent tool or create subagents in Standard mode unless the user explicitly requests delegation.",
] as const;

export type ToolStartData = Extract<SessionEvent, { type: "tool.execution_start" }>["data"];
export type ToolCompleteData = Extract<SessionEvent, { type: "tool.execution_complete" }>["data"];
export type UsageInfoData = Extract<SessionEvent, { type: "session.usage_info" }>["data"];
export type SubagentStartData = Extract<SessionEvent, { type: "subagent.started" }>["data"];
export type UserMessageData = Extract<SessionEvent, { type: "user.message" }>["data"];

export function isInternalUserMessage(data: UserMessageData): boolean {
  const source = data.source?.trim().toLowerCase();
  return Boolean(
    source === "jit-instruction" ||
      source === "skill" ||
      source?.startsWith("skill-") ||
      source?.startsWith("skill:") ||
      data.content.trimStart().startsWith("<skill-context"),
  );
}

export function stringifyArguments(args: ToolStartData["arguments"]): string | undefined {
  if (!args) return undefined;
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}

export function toolResult(data: ToolCompleteData): string | undefined {
  const value = data.success
    ? data.result?.detailedContent ?? data.result?.content
    : data.error?.message ?? data.result?.detailedContent ?? data.result?.content ?? "工具执行失败";
  return value ? value.slice(0, MAX_TOOL_RESULT_CHARS) : undefined;
}

export function enrichActivityArtifacts(activity: ToolActivity): void {
  if (activity.status !== "complete" || !activity.result) return;
  const htmlRender = extractHtmlRenderFromToolOutput(activity.toolName, activity.result);
  if (htmlRender) activity.htmlRender = htmlRender;
  const mcpApp = extractMcpAppFromToolOutput(activity.result);
  if (mcpApp) activity.mcpApp = mcpApp.mcpApp;
}

const MCP_APP_CONTEXT_PREFIX = /^<mcp_app_context>[\s\S]*?<\/mcp_app_context>\s*/;

export function visibleUserMessageText(content: string): string {
  return content.replace(MCP_APP_CONTEXT_PREFIX, "");
}

export function activityName(data: ToolStartData): string {
  const toolName = data.mcpToolName ?? data.toolName;
  return data.mcpServerName ? `${data.mcpServerName}/${toolName}` : toolName;
}

export function parseToolArguments(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function stringArgument(
  args: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = args?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

export function copySubagent(subagent: SubagentActivity): SubagentActivity {
  return {
    ...subagent,
    messages: subagent.messages.map((message) => ({ ...message })),
    activities: subagent.activities.map((activity) => ({ ...activity })),
    live: subagent.live ? { ...subagent.live } : undefined,
  };
}

export function normalizeContextUsage(
  value: ContextUsage | undefined,
  maxTokensOverride?: number,
): ContextUsage | undefined {
  const maxTokens = maxTokensOverride ?? value?.maxTokens;
  if (
    !value ||
    !Number.isFinite(value.usedTokens) ||
    !Number.isFinite(maxTokens) ||
    !maxTokens ||
    maxTokens <= 0
  ) {
    return undefined;
  }
  const rawBreakdown = value.breakdown;
  const breakdown =
    rawBreakdown &&
    [rawBreakdown.systemTokens, rawBreakdown.toolsTokens, rawBreakdown.messageTokens].every(
      (tokens) => Number.isFinite(tokens) && tokens >= 0,
    )
      ? {
          systemTokens: Math.round(rawBreakdown.systemTokens),
          toolsTokens: Math.round(rawBreakdown.toolsTokens),
          messageTokens: Math.round(rawBreakdown.messageTokens),
        }
      : undefined;
  return {
    usedTokens: Math.max(0, Math.round(value.usedTokens)),
    maxTokens: Math.round(maxTokens),
    ...(breakdown ? { breakdown } : {}),
  };
}

export function contextUsageFromData(data: UsageInfoData): ContextUsage | undefined {
  return normalizeContextUsage({ usedTokens: data.currentTokens, maxTokens: data.tokenLimit });
}

export function highestSupportedReasoningEffort(
  settings: AppSettings,
  model: ModelRef | undefined,
  capabilityModels: readonly ModelOption[] = [],
): ReasoningEffort | undefined {
  if (!model) return undefined;
  const option = [...flattenModels(settings, capabilityModels), ...capabilityModels].find(
    (candidate) =>
      candidate.ref.providerId === model.providerId && candidate.ref.modelId === model.modelId,
  );
  return ULTRA_REASONING_PRIORITY.find((effort) =>
    option?.supportedReasoningEfforts?.includes(effort),
  );
}

export function sessionReasoningEffort(
  thread: ThreadMeta | undefined,
  settings: AppSettings,
  model: ModelRef | undefined,
  capabilityModels: readonly ModelOption[] = [],
): ReasoningEffort | undefined {
  if (thread?.agentMode === "ultra") {
    return (
      highestSupportedReasoningEffort(settings, model, capabilityModels) ??
      model?.reasoningEffort
    );
  }
  return model?.reasoningEffort;
}

export function contextWindowTokensForThread(
  thread: ThreadMeta | undefined,
  settings: AppSettings,
): number | undefined {
  return resolveModelContextWindowTokens(
    settings,
    resolveThreadModel(thread, settings.defaultModel),
  );
}

export function modelContextLimits(
  settings: AppSettings,
  model: ModelRef | undefined,
): { contextWindowTokens: number; promptTokens: number } | undefined {
  const contextWindowTokens = resolveModelContextWindowTokens(settings, model);
  if (!contextWindowTokens) return undefined;
  const outputReserve = Math.min(
    MAX_CONTEXT_OUTPUT_RESERVE_TOKENS,
    Math.max(1, Math.floor(contextWindowTokens * 0.1)),
  );
  return {
    contextWindowTokens,
    promptTokens: Math.max(1, contextWindowTokens - outputReserve),
  };
}

export function modelCapabilitiesFor(
  settings: AppSettings,
  model: ModelRef | undefined,
): ModelCapabilitiesOverride | undefined {
  const limits = modelContextLimits(settings, model);
  if (!limits) return undefined;
  return {
    limits: {
      max_context_window_tokens: limits.contextWindowTokens,
      max_prompt_tokens: limits.promptTokens,
    },
  };
}

export function sameContextUsage(left: ContextUsage | undefined, right: ContextUsage | undefined) {
  return (
    left?.usedTokens === right?.usedTokens &&
    left?.maxTokens === right?.maxTokens &&
    left?.breakdown?.systemTokens === right?.breakdown?.systemTokens &&
    left?.breakdown?.toolsTokens === right?.breakdown?.toolsTokens &&
    left?.breakdown?.messageTokens === right?.breakdown?.messageTokens
  );
}

export function normalizeGeneratedCommitMessage(value: string): string {
  let message = value.trim();
  const fenced = /^```(?:text|gitcommit)?\s*\n?([\s\S]*?)\n?```$/i.exec(message);
  if (fenced?.[1]) message = fenced[1].trim();
  message = message.replace(/^(?:commit message|提交信息)\s*:\s*/i, "").trim();
  if ((message.startsWith('"') && message.endsWith('"')) || (message.startsWith("'") && message.endsWith("'"))) {
    message = message.slice(1, -1).trim();
  }
  if (!message) throw new Error("模型未生成有效的提交信息");
  if (message.includes("\0")) throw new Error("模型生成的提交信息包含无效字符");
  if (message.length > MAX_GENERATED_COMMIT_MESSAGE_LENGTH) {
    throw new Error(`模型生成的提交信息超过 ${MAX_GENERATED_COMMIT_MESSAGE_LENGTH} 个字符`);
  }
  return message;
}
