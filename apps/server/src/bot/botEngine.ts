import crypto from "node:crypto";
import type { ThreadSearchDependencies } from "../threadSearch.js";
import type { BotCodingBridge } from "./botCodingBridge.js";
import { compactExpiredBotMessages, type BotCompactionOptions } from "./botCompaction.js";
import { botCronStore, type BotCronStore } from "./botCron.js";
import {
  resolveBotTarget,
  streamBotCompletion,
  type BotLlmDependencies,
  type BotLlmMessage,
  type ResolvedBotTarget,
} from "./botLlm.js";
import {
  resolveMem0Config,
  searchMem0Memories,
  toMem0PrefixedId,
  type BotMem0Dependencies,
  type Mem0Record,
} from "./botMem0.js";
import { botStore, type BotStore } from "./botStore.js";
import {
  botToolLabel,
  executeBotTool,
  getBotToolDefinitions,
  type BotToolContext,
} from "./botTools.js";
import type {
  BotCronJob,
  BotDispatchedTaskRef,
  BotMessage,
  BotMessageMeta,
  BotToolTrace,
} from "./botTypes.js";

const MAX_CONTEXT_MESSAGES = 40;
const MAX_CONTEXT_CHARS = 36_000;
const MAX_TOOL_ROUNDS = 5;

export interface BotTurnCallbacks {
  onDelta?: (delta: string) => void;
  onReasoning?: (delta: string) => void;
  onToolStart?: (event: { callId: string; name: string; label: string }) => void;
  onToolEnd?: (event: {
    callId: string;
    name: string;
    label: string;
    ok: boolean;
    summary: string;
    dispatchedTask?: BotDispatchedTaskRef;
  }) => void;
}

export interface BotTurnResult {
  content: string;
  reasoning: string;
  tools: BotToolTrace[];
  tasks: BotDispatchedTaskRef[];
}

export function buildBotSystemPrompt(
  summary: string,
  options: {
    now?: number;
    hasCodingBridge?: boolean;
    isCronRun?: boolean;
    cronName?: string;
    mem0Active?: boolean;
    mem0Memories?: readonly Mem0Record[];
  } = {},
): string {
  const now = options.now ?? Date.now();
  const nowText = new Intl.DateTimeFormat("zh-CN", {
    dateStyle: "full",
    timeStyle: "short",
    hour12: false,
  }).format(new Date(now));

  const sections = [
    "你是用户的专属个人助手（Personal Bot），风格直接、敏锐、精炼、实用。",
    `当前时间：${nowText}`,
    [
      "对话原则：",
      "1. 回答切中要点，避免空话和冗余寒暄；复杂问题先给结论再展开。",
      "2. 你和用户之间只有一条持续的个人对话流；超过 48 小时的旧消息会自动压缩进下方「长期记忆摘要」并清理原文。",
      "3. 自然记住并运用长期记忆中的偏好、背景和上下文，无需反复强调记忆机制本身。",
      "4. 默认使用中文回复；若用户使用其他语言提问，则顺应对方语言。",
    ].join("\n"),
    [
      "工具使用规范：",
      "1. **轻量联网搜索**：需要实时信息、新闻、文档或事实查证时，直接调用 `web_search`（必要时配合 `web_fetch` 读正文），快速给出带来源的精炼回答。",
      "2. **跨工作区会话检索**：当用户询问之前在 Coding Agent 里聊过什么、做过什么改动或查找历史会话内容时，调用 `search_threads`、`list_threads` 和 `read_thread`。",
      ...(options.hasCodingBridge && !options.isCronRun
        ? [
            "3. **指派任务给 Coding Agent（重要）**：当用户要求修改代码、排查代码库、运行命令、操作文件/浏览器等需要 Coding Agent 执行的任务时：",
            "   - 如果用户**没有明确指定目标工作区**，你**必须先调用 `list_workspaces`** 获取用户当前可访问的工作区列表，然后清晰列出这些工作区并**反问用户希望在哪个工作区执行**；**严禁擅自猜测或默认挑选工作区**。",
            "   - 如果用户没有可用工作区，请提示用户先在左侧边栏创建工作区。",
            "   - 当用户已明确指定工作区（或刚刚回复确认了工作区）时，再调用 `dispatch_coding_task` 派发后台任务，并告知任务已启动，完成后结果会自动推送回当前对话流。",
          ]
        : []),
      ...(!options.isCronRun
        ? [
            "4. **轻量定时任务（Cron）**：当用户希望定时提醒、每日早报或周期性推送时，使用 `create_cron_job` / `list_cron_jobs` / `toggle_cron_job` / `delete_cron_job` 管理任务。",
          ]
        : [
            `当前是一次由定时任务「${options.cronName ?? "定时推送"}」触发的后台主动推送。请直接完成任务指令并输出适合推送阅读的精炼内容（不要寒暄，不要反问）。`,
          ]),
      ...(options.mem0Active && !options.isCronRun
        ? [
            "5. **长期语义记忆（Mem0）**：当用户明确要求「记住…」「以后都…」或交代偏好/背景/事项时调用 `memory_save`；纠正或遗忘已有记忆时引用下方 `[mem0:...]` ID 调用 `memory_update` / `memory_forget`；需要查找更早记忆时调用 `memory_search`。",
          ]
        : []),
    ].join("\n"),
  ];

  if (options.mem0Memories && options.mem0Memories.length > 0) {
    const lines = options.mem0Memories.map(
      (item) => `- [${toMem0PrefixedId(item.id)}] ${item.memory}`,
    );
    sections.push(`【Mem0 语义记忆召回】\n${lines.join("\n")}`);
  }

  if (summary.trim()) {
    sections.push(`【长期记忆摘要（48 小时前历史对话自动压缩）】\n${summary.trim()}`);
  }

  return sections.join("\n\n");
}

export function buildLlmMessages(
  summary: string,
  activeMessages: readonly BotMessage[],
  options: {
    now?: number;
    hasCodingBridge?: boolean;
    mem0Active?: boolean;
    mem0Memories?: readonly Mem0Record[];
  } = {},
): BotLlmMessage[] {
  const selected: BotLlmMessage[] = [];
  let charBudget = MAX_CONTEXT_CHARS;
  const recent = activeMessages.slice(-MAX_CONTEXT_MESSAGES);

  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const msg = recent[i]!;
    const length = msg.content.length;
    if (selected.length > 0 && length > charBudget) break;
    selected.push({ role: msg.role, content: msg.content });
    charBudget -= length;
  }
  selected.reverse();

  return [
    {
      role: "system",
      content: buildBotSystemPrompt(summary, options),
    },
    ...selected,
  ];
}

export async function runBotToolLoop(
  target: ResolvedBotTarget,
  initialMessages: readonly BotLlmMessage[],
  toolCtx: BotToolContext,
  callbacks: BotTurnCallbacks = {},
  options: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<BotTurnResult> {
  const tools = getBotToolDefinitions(toolCtx);
  const conversation: BotLlmMessage[] = [...initialMessages];
  const toolTraces: BotToolTrace[] = [];
  const dispatchedTasks: BotDispatchedTaskRef[] = [];

  let fullContent = "";
  let fullReasoning = "";

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const isFinalRound = round === MAX_TOOL_ROUNDS - 1;
    let roundContent = "";
    let roundReasoning = "";

    const result = await streamBotCompletion(
      target,
      conversation,
      {
        onDelta: (delta) => {
          roundContent += delta;
          fullContent += delta;
          callbacks.onDelta?.(delta);
        },
        onReasoning: (delta) => {
          roundReasoning += delta;
          fullReasoning += delta;
          callbacks.onReasoning?.(delta);
        },
      },
      {
        signal: options.signal,
        tools: isFinalRound ? undefined : tools,
        fetchImpl: options.fetchImpl,
      },
    );

    if (result.toolCalls.length === 0 || isFinalRound) {
      break;
    }

    conversation.push({
      role: "assistant",
      content: roundContent,
      ...(roundReasoning ? { reasoning: roundReasoning } : {}),
      toolCalls: result.toolCalls,
    });

    for (const call of result.toolCalls) {
      if (options.signal?.aborted) {
        const abortErr = new Error("aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      const label = botToolLabel(call.name);
      callbacks.onToolStart?.({ callId: call.id, name: call.name, label });
      const executed = await executeBotTool(call.name, call.arguments, toolCtx, options.signal);
      toolTraces.push(executed.trace);
      if (executed.dispatchedTask) {
        dispatchedTasks.push(executed.dispatchedTask);
      }
      callbacks.onToolEnd?.({
        callId: call.id,
        name: call.name,
        label,
        ok: executed.trace.ok,
        summary: executed.trace.summary,
        ...(executed.dispatchedTask ? { dispatchedTask: executed.dispatchedTask } : {}),
      });
      conversation.push({
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        content: executed.output,
      });
    }

    // Separate intermediate text before tool calls from final reply with a clean paragraph break
    if (fullContent.trim() && !fullContent.endsWith("\n")) {
      fullContent += "\n\n";
      callbacks.onDelta?.("\n\n");
    }
  }

  return {
    content: fullContent.trim(),
    reasoning: fullReasoning.trim(),
    tools: toolTraces,
    tasks: dispatchedTasks,
  };
}

export interface BotCronRunDependencies {
  store?: BotStore;
  cronStore?: BotCronStore;
  llmDeps?: BotLlmDependencies;
  compactionOptions?: BotCompactionOptions;
  codingBridge?: BotCodingBridge;
  threadSearchDeps?: ThreadSearchDependencies;
  webFetchImpl?: typeof fetch;
  webEnv?: NodeJS.ProcessEnv;
  mem0Deps?: BotMem0Dependencies;
}

export async function executeBotCronJob(
  job: BotCronJob,
  deps: BotCronRunDependencies = {},
): Promise<BotMessage> {
  const storeInstance = deps.store ?? botStore;
  await compactExpiredBotMessages(job.userId, {
    ...deps.compactionOptions,
    store: storeInstance,
    llmDeps: deps.llmDeps,
  });

  const conversation = await storeInstance.getConversation(job.userId);
  const target = resolveBotTarget(null, conversation.model, deps.llmDeps);
  if (!target) {
    throw new Error("未配置可用的模型服务，无法执行定时任务");
  }

  const mem0Cfg = resolveMem0Config(deps.mem0Deps);
  const mem0Memories = mem0Cfg.active
    ? await searchMem0Memories(job.userId, job.prompt, { deps: deps.mem0Deps })
    : [];

  const now = Date.now();
  const messages: BotLlmMessage[] = [
    {
      role: "system",
      content: buildBotSystemPrompt(conversation.summary, {
        now,
        hasCodingBridge: false,
        isCronRun: true,
        cronName: job.name,
        mem0Active: mem0Cfg.active,
        mem0Memories,
      }),
    },
    {
      role: "user",
      content: job.prompt,
    },
  ];

  const turn = await runBotToolLoop(
    target,
    messages,
    {
      userId: job.userId,
      cronStore: deps.cronStore ?? botCronStore,
      codingBridge: deps.codingBridge,
      threadSearchDeps: deps.threadSearchDeps,
      webFetchImpl: deps.webFetchImpl,
      webEnv: deps.webEnv,
      allowCronMutation: false,
      allowCodingDispatch: false,
    },
    {},
    {
      signal: AbortSignal.timeout(120_000),
      fetchImpl: deps.llmDeps?.fetchImpl,
    },
  );

  const meta: BotMessageMeta = {
    kind: "cron",
    cron: { jobId: job.id, jobName: job.name },
    ...(turn.tools.length > 0 ? { tools: turn.tools } : {}),
  };

  const pushed: BotMessage = {
    id: `bot_msg_${crypto.randomUUID()}`,
    userId: job.userId,
    role: "assistant",
    content: turn.content || "（定时任务已执行，未返回内容）",
    ...(turn.reasoning ? { reasoning: turn.reasoning } : {}),
    modelLabel: target.label,
    meta,
    createdAt: Date.now(),
  };

  return storeInstance.appendMessage(pushed, { notifyLive: true });
}
