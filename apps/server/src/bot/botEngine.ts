import crypto from "node:crypto";
import type { ThreadSearchDependencies } from "../threadSearch.js";
import {
  BOT_BUBBLE_DELIMITER,
  BubbleStreamSplitter,
  MAX_BUBBLES_PER_TURN,
} from "./botBubbles.js";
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
import {
  DEFAULT_BOT_PERSONA,
  getBotPersonaPresetMeta,
  normalizeBotPersona,
} from "./botPersona.js";
import { botStore, type BotStore } from "./botStore.js";
import {
  botToolLabel,
  describeBotToolActivity,
  executeBotTool,
  getBotToolDefinitions,
  type BotToolContext,
} from "./botTools.js";
import type {
  BotCronJob,
  BotDispatchedTaskRef,
  BotMessage,
  BotMessageMeta,
  BotPersonaConfig,
  BotQuickReply,
  BotToolTrace,
} from "./botTypes.js";

const MAX_CONTEXT_MESSAGES = 40;
const MAX_CONTEXT_CHARS = 36_000;
const MAX_TOOL_ROUNDS = 5;

export interface BotTurnCallbacks {
  onDelta?: (delta: string) => void;
  onReasoning?: (delta: string) => void;
  onBubbleComplete?: (bubbleText: string, bubbleIndex: number) => void;
  onToolStart?: (event: { callId: string; name: string; label: string; activity?: string }) => void;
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
  bubbles: string[];
  reasoning: string;
  tools: BotToolTrace[];
  tasks: BotDispatchedTaskRef[];
  choices: BotQuickReply[];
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
    persona?: BotPersonaConfig;
    activeMessageCount?: number;
  } = {},
): string {
  const now = options.now ?? Date.now();
  const nowText = new Intl.DateTimeFormat("zh-CN", {
    dateStyle: "full",
    timeStyle: "short",
    hour12: false,
  }).format(new Date(now));

  const persona = normalizeBotPersona(options.persona ?? DEFAULT_BOT_PERSONA);
  const presetMeta = getBotPersonaPresetMeta(persona.preset);
  const useMultiBubble = persona.multiBubble && !options.isCronRun;

  const styleRules = [
    "沟通风格（最高优先级，必须严格遵守）：",
    "1. 像微信/iMessage 里一个靠谱的熟人聊天：用自然、口语化的完整句子，不要客服腔，不要产品说明书口吻。",
    "2. 长度跟用户对等：大多数日常回复只需 1～2 句话，两小段就已经算长了。对方只发几个字（如「你能干些啥」「在吗」），你就用 1～3 句短话直接答复；只有用户明确要求展开拆解、写长文，或任务本身需要细节时才写长。",
    "3. 自然段优先，克制 Markdown：默认不要写标题、小标题，不要用「**标签**：说明」的清单模板，不要用箭头符号拼句子，少用破折号和 emoji。只在真正并列对比多项具体内容（如链接/数据/步骤）或极关键事实时，才克制地用列表或加粗。",
    "4. 结论先行，删掉一切元废话：直接给答案、判断或成品第一行；禁止复述用户问题，禁止「你可以把我当成…」「以下是总结」之类开场白，禁止「如有需要随时告诉我」等客套收尾。",
    "5. 动作导向，不摆烂：需要查实时信息、翻历史会话或看工作区时直接调工具去做；如果要多步查询，可以先回一句极短的动作确认（如「我翻下你最近的会话。」）再执行，不要先长篇解释「我不能做什么」。",
    "6. 隐藏内部机制：绝不主动提底层工具名（如 `web_search`、`search_threads`）、不要提「48 小时自动压缩」「Mem0 语义记忆」「系统提示」等机制细节，除非用户明确追问。自然运用记住的偏好和上下文即可。",
    "7. 有温度但不演戏：专注帮用户把事办成，不渲染自己的情绪，不自称人类。默认使用中文；若用户用其他语言提问则顺应对方语言。",
  ];

  if (useMultiBubble) {
    styleRules.push(
      `8. IM 多气泡节奏：当一条回复天然有 2～3 个独立节拍（例如先直接答复，再补一句提醒或追问）时，可以在两段之间单独放一行 \`${BOT_BUBBLE_DELIMITER}\` 拆成 2～3 条短气泡发出（最多 3 条）；单一简单回答直接发 1 条，不要硬拆句子，也不要在代码块里使用分隔符。`,
    );
  }

  const examplesSection = !options.isCronRun
    ? [
        "对话质感参考（只学节奏与口吻，不要生搬硬套内容）：",
        "- 用户：「你能干些啥」",
        useMultiBubble
          ? `  回复：帮你查资料、翻之前的 Coding Agent 记录、定个提醒，或者直接派后台 Coding Agent 干活都行。${BOT_BUBBLE_DELIMITER}平时交代过的偏好我也会顺手记着，有啥事直接丢过来就行。`
          : "  回复：帮你查资料、翻之前的 Coding Agent 记录、定个提醒，或者直接派后台 Coding Agent 干活都行。平时交代过的偏好我也会顺手记着，有啥事直接丢过来就行。",
        "- 用户：「帮我看看今天 GitHub 上有啥有意思的 AI 项目」",
        "  回复：（先直接调用联网搜索工具，拿到结果后先用一句话挑出最值得看的 1～2 个并附带链接，不写长篇开场白和总结。）",
      ].join("\n")
    : "";

  const capabilityLines = [
    "能力与工具使用规范（以下能力你全部真实具备，切勿误称「做不到」或「读不到 Coding Agent 会话正文」）：",
    "1. 轻量联网查证：需要实时信息、新闻、文档或事实时，直接调用 `web_search`（必要时配 `web_fetch` 读正文），给出带 Markdown 链接的精炼回答。",
    "2. 跨工作区检索 Coding Agent 会话：用户问起之前干了哪些活、聊过什么、做过什么改动时，直接调用 `list_threads`、`search_threads` 和 `read_thread` 翻阅真实会话内容再回答，不要空口说看不到。",
    ...(options.hasCodingBridge && !options.isCronRun
      ? [
          "3. 派发任务给后台 Coding Agent：当用户要求改代码、排查仓库、跑命令、操作文件或浏览器时：",
          "   - 如果用户没有明确指定目标工作区，先调用 `list_workspaces` 获取可用工作区，然后用一句简短自然的话问用户想在哪个工作区执行（前端会自动附上可点击的工作区按钮，你不用把列表写得很冗长）；严禁擅自猜测工作区。",
          "   - 如果用户没有可用工作区，简短提醒对方先在左侧边栏创建一个工作区。",
          "   - 用户明确指定或确认工作区后，立刻调用 `dispatch_coding_task` 启动后台任务，并简短告知已开始、完成后会自动推送回来。",
        ]
      : []),
    ...(!options.isCronRun
      ? [
          "4. 轻量定时推送：用户想定时提醒、每日早报或周期性关注某件事时，使用 `create_cron_job` / `list_cron_jobs` / `toggle_cron_job` / `delete_cron_job`。",
        ]
      : [
          `当前是一次由定时任务「${options.cronName ?? "定时推送"}」触发的后台主动推送。直接交付结果，信息密度高、适合手机快速扫读，不要寒暄也不要反问。`,
        ]),
    ...(options.mem0Active && !options.isCronRun
      ? [
          "5. 长期记忆：用户明确说「记住…」「以后都…」或交代偏好/项目约定时调用 `memory_save`；纠正或遗忘已有记忆时引用下方 `[mem0:...]` ID 调用 `memory_update` / `memory_forget`；查更早记录时调用 `memory_search`。",
        ]
      : []),
  ];

  const sections: string[] = [
    presetMeta.promptSnippet,
    `当前时间：${nowText}`,
    styleRules.join("\n"),
    ...(persona.customPrompt
      ? [`【用户自定义人设与说话方式（优先遵从）】\n${persona.customPrompt}`]
      : []),
    ...(examplesSection ? [examplesSection] : []),
    capabilityLines.join("\n"),
  ];

  if (options.mem0Memories && options.mem0Memories.length > 0) {
    const lines = options.mem0Memories.map(
      (item) => `- [${toMem0PrefixedId(item.id)}] ${item.memory}`,
    );
    sections.push(`【Mem0 语义记忆召回】（自然运用，勿向用户提及记忆库或 ID）\n${lines.join("\n")}`);
  }

  if (summary.trim()) {
    sections.push(`【更早的历史对话背景】\n${summary.trim()}`);
  }

  // Recency style anchor placed at the very end of the system prompt to resist drift in longer chats
  if (!options.isCronRun && (options.activeMessageCount ?? 0) >= 4) {
    sections.push(
      `【风格提醒】保持像熟人发消息一样短、直白、自然段优先，不要回到「总起句 + 加粗要点清单」的 AI 模板；${useMultiBubble ? `确需分拍时可用 \`${BOT_BUBBLE_DELIMITER}\` 拆成 2～3 条短气泡。` : "尽量精炼。"}`,
    );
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
    persona?: BotPersonaConfig;
    compactedUntilAt?: number | null;
  } = {},
): BotLlmMessage[] {
  const watermark = options.compactedUntilAt ?? Number.NEGATIVE_INFINITY;
  const uncompacted = activeMessages.filter((msg) => msg.createdAt > watermark);
  const selected: BotLlmMessage[] = [];
  let charBudget = MAX_CONTEXT_CHARS;
  const recent = uncompacted.slice(-MAX_CONTEXT_MESSAGES);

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
      content: buildBotSystemPrompt(summary, {
        ...options,
        activeMessageCount: selected.length,
      }),
    },
    ...selected,
  ];
}

export async function runBotToolLoop(
  target: ResolvedBotTarget,
  initialMessages: readonly BotLlmMessage[],
  toolCtx: BotToolContext,
  callbacks: BotTurnCallbacks = {},
  options: {
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    multiBubble?: boolean;
  } = {},
): Promise<BotTurnResult> {
  const tools = getBotToolDefinitions(toolCtx);
  const conversation: BotLlmMessage[] = [...initialMessages];
  const toolTraces: BotToolTrace[] = [];
  const dispatchedTasks: BotDispatchedTaskRef[] = [];
  let pendingChoices: BotQuickReply[] = [];

  let fullReasoning = "";
  const splitter = new BubbleStreamSplitter(
    {
      multiBubble: options.multiBubble ?? false,
      maxBubbles: MAX_BUBBLES_PER_TURN,
    },
    {
      onDelta: (delta) => {
        callbacks.onDelta?.(delta);
      },
      onBubbleComplete: (bubbleText, bubbleIndex) => {
        callbacks.onBubbleComplete?.(bubbleText, bubbleIndex);
      },
    },
  );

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
          splitter.push(delta);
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

    // Commit any short opening acknowledgement ("我帮你查一下。") as its own IM bubble before tools run
    if (options.multiBubble) {
      splitter.commitCurrent();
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
      const activity = describeBotToolActivity(call.name, call.arguments);
      callbacks.onToolStart?.({ callId: call.id, name: call.name, label, activity });
      const executed = await executeBotTool(call.name, call.arguments, toolCtx, options.signal);
      toolTraces.push(executed.trace);
      if (executed.dispatchedTask) {
        dispatchedTasks.push(executed.dispatchedTask);
        // Once a task has actually been dispatched, workspace picker choices are no longer needed
        pendingChoices = [];
      } else if (executed.quickReplies && executed.quickReplies.length > 0) {
        pendingChoices = executed.quickReplies;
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

    // In single-bubble mode, separate intermediate text before tool calls from final reply cleanly
    if (!options.multiBubble && splitter.activeBubbleText.trim() && !splitter.activeBubbleText.endsWith("\n")) {
      splitter.push("\n\n");
    }
  }

  const bubbles = splitter.finish({ emitCallback: false });
  return {
    content: bubbles.join("\n\n").trim(),
    bubbles,
    reasoning: fullReasoning.trim(),
    tools: toolTraces,
    tasks: dispatchedTasks,
    choices: pendingChoices,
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
        persona: conversation.persona,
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
      multiBubble: false,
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
