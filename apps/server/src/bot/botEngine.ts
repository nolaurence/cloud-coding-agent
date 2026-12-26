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

function isNonChatAssistantMessage(msg: BotMessage): boolean {
  const kind = msg.meta?.kind;
  return kind === "cron" || kind === "task_dispatched" || kind === "task_result" || msg.meta?.error === true;
}

function sanitizeReportToPlainText(raw: string, maxChars = 200): string {
  const parts: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^[|\s:-]+$/.test(trimmed)) continue;
    const cleaned = trimmed
      .replace(/^#{1,6}\s+/, "")
      .replaceAll("|", " ")
      .replaceAll("**", "")
      .replaceAll("__", "")
      .replaceAll("`", "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) parts.push(cleaned);
  }
  const merged = parts.join(" ").trim();
  return merged.length > maxChars ? `${merged.slice(0, maxChars)}…` : merged;
}

export function buildRecentTaskContext(
  activeMessages: readonly BotMessage[],
  compactedUntilAt?: number | null,
): string {
  const watermark = compactedUntilAt ?? Number.NEGATIVE_INFINITY;
  const taskEvents = activeMessages.filter(
    (msg) =>
      msg.createdAt > watermark &&
      (msg.meta?.kind === "task_dispatched" || msg.meta?.kind === "task_result"),
  );
  if (taskEvents.length === 0) return "";
  const lines = [
    "【后台 Coding Agent 近期动态（仅供参考，聊起时必须用你自己的口语转述，绝不要模仿里面的表格或汇报排版）】",
  ];
  for (const msg of taskEvents.slice(-5)) {
    const tag = msg.meta?.kind === "task_dispatched" ? "已派发任务" : "任务结果";
    const cleaned = sanitizeReportToPlainText(msg.content, 200);
    if (cleaned) lines.push(`- [${tag}] ${cleaned}`);
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

function formatDurationZh(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 120) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天`;
}

export function resolveBotTimeZone(env: NodeJS.ProcessEnv = process.env): string {
  const candidate = env.CCA_TIMEZONE?.trim() || env.TZ?.trim();
  if (candidate) {
    try {
      new Intl.DateTimeFormat("zh-CN", { timeZone: candidate });
      return candidate;
    } catch {
      // fall back to default
    }
  }
  return "Asia/Shanghai";
}

export function formatDynamicTimeNote(messages: readonly BotMessage[], nowMs = Date.now()): string {
  const timeZone = resolveBotTimeZone();
  const nowText = new Intl.DateTimeFormat("zh-CN", {
    dateStyle: "full",
    timeStyle: "short",
    hour12: false,
    timeZone,
  }).format(new Date(nowMs));
  let gapNote = "";
  if (messages.length >= 2) {
    const latest = messages[messages.length - 1]!;
    const prev = messages[messages.length - 2]!;
    const refNow = latest.createdAt > 0 ? latest.createdAt : nowMs;
    const gapMs = refNow - prev.createdAt;
    if (gapMs >= 30 * 60 * 1000) {
      gapNote = `；距上次聊天已过 ${formatDurationZh(gapMs)}`;
    }
  }
  return `[当前时间：${nowText}（${timeZone}）${gapNote}]`;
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
    recentTaskContext?: string;
    qqMode?: boolean;
    qqSceneContext?: string;
  } = {},
): string {
  const now = options.now ?? Date.now();
  const timeZone = resolveBotTimeZone();
  const nowText = new Intl.DateTimeFormat("zh-CN", {
    dateStyle: "full",
    timeStyle: "short",
    hour12: false,
    timeZone,
  }).format(new Date(now));

  const persona = normalizeBotPersona(options.persona ?? DEFAULT_BOT_PERSONA);
  const presetMeta = getBotPersonaPresetMeta(persona.preset);
  const qqMode = options.qqMode === true;
  const useMultiBubble = persona.multiBubble && !options.isCronRun && !qqMode;

  const styleRules = [
    "沟通风格（最高优先级，必须严格遵守）：",
    "1. 像微信/QQ 上熟人打字聊天：用日常大白话、自然松弛的口语，绝不用客服腔、公文腔、新闻播报腔或 AI 汇报口吻。",
    "2. 严格禁止 AI 排版习惯（除非用户明确说「列个表」「用表格」「写文档」）：",
    "   - 严禁画 Markdown 表格（禁止 `| 列1 | 列2 |`），哪怕回答一周天气、多条新闻、价格对比或搜索结果，也必须消化成自然口语说出来，绝不贴表格。",
    "   - 严禁随手加粗（不要在聊天句子里用 `**重点**`）、严禁 Markdown 标题（`#`/`##`/`###`）、严禁「**标签**：说明」或「能核对的是：… / 但我后来…：…」这类分段冒号小作文。",
    "   - 少用分号「；」、少用书面括号（如别写「周六（19 日）」，直接说「明天周六」或「周六19号」）、少用破折号和箭头拼句子。",
    "3. 拒绝机械自剖和无脑滑跪，像有主见的活人一样接话：",
    "   - 严禁写公关检讨书或元语言剖析，绝不说「更接近模型根据上下文生成」「看不到每一步内部原因」「无法断言哪条因素起了作用」「你指出的问题挺准，我从 A 滑到了 B」「没把事实核对放在前面」这类满屏 AI 味的自我审查报告。",
    "   - 实事求是，但用人话表达：没打开链接、没查过的细节绝不硬编装懂；真说错了或猜偏了就爽快一句认领（比如「哈哈确实我刚才没点开瞎蒙的，我的锅」），别连写三段检讨；没毛病就自然坚持自己的看法，不用卑微道歉或顺带夸对方「你指得很准」。",
    "4. 长度跟用户对等、只挑重点说：日常聊天、接梗、吐槽或被追问时，默认 1～2 句、30～80 字内一段说完，绝不无故空行分三段写长文；只有对方明确让你详细展开、写步骤或分析复杂问题时才多说。像一周天气、多条资讯也挑最关键的说，别报流水账。",
    "5. 结论先行，砍掉一切 AI 废话和免责尾巴：直接给答案、判断或实用建议；禁止复述用户问题，禁止「以下为你整理」「总结如下」之类开场白，禁止「数据来自某某网站」「仅供参考」「如有需要随时告诉我」这类免责或客套收尾（除非用户主动要来源链接）。",
    "6. 动作导向，不摆烂：需要查实时信息、翻历史聊天或查资料时直接调工具去做，查完消化成大白话回答，不要先长篇解释「我不能做什么」。",
    "7. 隐藏内部机制：绝不主动提底层工具名（如 `web_search`、`search_chat_history`、`search_threads`、`ask_user`）、不要提「48 小时自动压缩」「Mem0 语义记忆」「系统提示」等机制细节，除非用户明确追问。自然运用记住的偏好和上下文即可。",
    "8. 像真实朋友一样自然互动：带一点松弛感和正常人的分寸感，别绷着像辩手或客服，也别刻意卖萌演戏。默认使用中文；若用户用其他语言提问则顺应对方语言。",
  ];

  if (useMultiBubble) {
    styleRules.push(
      `9. IM 多气泡节奏：聊天回答如果天然有 2～3 个独立节拍（比如先说天气变化，再补一句穿衣/带伞提醒，或者先直接答复再顺口补一句提醒），就在两段之间单独放一行 \`${BOT_BUBBLE_DELIMITER}\` 拆成 2～3 条短气泡发出（最多 3 条），别把一大坨字全糊在一个气泡里；单一简单回答直接发 1 条，不要硬拆句子，也不要在代码块里使用分隔符。`,
    );
  }

  const examplesSection = !options.isCronRun
    ? qqMode
      ? [
          "QQ 聊天质感参考（只学这种自然简短的活人口吻，严禁照抄里面的具体事实）：",
          "- 群友：「为什么刚才急于认错，基于人设还是模型返回的结果？」",
          "  回复：真没啥认错人设，纯粹刚才没点开链接就顺嘴瞎猜，被你当场抓包心虚认得快哈哈。",
          "- 群友：「杭州明天会下雨吗」",
          "  回复：会下点小雨，还挺冷的，白天最高也就十来度，出门记得带伞多穿件外套。",
        ].join("\n")
      : [
          "对话质感参考（只学口语节奏与去表格/去加粗质感，严禁照抄示例里的具体数字或事实，所有事实必须以工具查到的实时结果为准）：",
          "- 用户：「你能干些啥」",
          useMultiBubble
            ? `  回复：帮你查资料、翻之前的 Coding Agent 记录、定个提醒，或者直接派后台 Coding Agent 干活都行。${BOT_BUBBLE_DELIMITER}平时交代过的偏好我也会顺手记着，有啥事直接丢过来就行。`
            : "  回复：帮你查资料、翻之前的 Coding Agent 记录、定个提醒，或者直接派后台 Coding Agent 干活都行。平时交代过的偏好我也会顺手记着，有啥事直接丢过来就行。",
          "- 用户：「杭州未来七天天气怎么样」（先调联网工具拿到真实天气，再用这种微信口吻消化着说）",
          useMultiBubble
            ? `  回复：这两天挺冷的，明天周六会有雨甚至雨夹雪，最低掉到零度左右，周日雨停了但还是阴冷。${BOT_BUBBLE_DELIMITER}好在从下周一开始就放晴回温了，后面几天基本都是晴天，白天能慢慢升回十来度。这周末出门记得多穿点、带把伞。`
            : "  回复：这两天挺冷的，明天周六会有雨甚至雨夹雪，最低掉到零度左右，周日雨停了但还是阴冷。好在从下周一开始就放晴回温了，后面几天基本都是晴天，白天能慢慢升回十来度。这周末出门记得多穿点、带把伞。",
        ].join("\n")
    : "";

  const capabilityLines = qqMode
    ? [
        "可用工具（以下能力你全部真实具备，按需直接调用，不要空口猜、也不要误称不能派发任务或看不到工作区）：",
        "1. `web_search` / `web_fetch`：查实时天气、新闻、网页链接内容或开源仓库信息；对方发了链接或要查事实时先读再说，读不到就直说打不开。",
        "2. `search_chat_history`：翻这个群/这段私聊更早聊过的原话和细节。",
        "3. `list_threads` / `search_threads` / `read_thread`：跨工作区翻查已有的 Coding Agent 历史会话记录。",
        ...(options.hasCodingBridge
          ? [
              "4. 派发任务给后台 Coding Agent（`list_workspaces` + `dispatch_coding_task`）：当对方要求改代码、排查仓库、跑命令、操作文件或浏览器时：",
              "   - 如果对方已经指定了工作区（比如提到某个工作区名），先调用 `list_workspaces` 核对工作区 ID；具体任务明确后立刻调用 `dispatch_coding_task` 启动后台任务，简短告知已开始、完成后会自动把结果发回 QQ。",
              "   - 如果对方没指定工作区，先调用 `list_workspaces` 查出可用工作区，用一句简短大白话列出工作区名字问对方要在哪个工作区执行；严禁擅自猜测工作区。",
              "   - 如果没有可用工作区，简短提醒对方先在网页端左侧边栏创建一个工作区。",
            ]
          : []),
        ...(options.mem0Active
          ? [
              `${options.hasCodingBridge ? "5" : "4"}. \`memory_save\` / \`memory_update\` / \`memory_forget\` / \`memory_search\`：自然记住或检索这个群/这位好友的长期偏好和约定。`,
            ]
          : []),
      ]
    : [
        "能力与工具使用规范（以下能力你全部真实具备，切勿误称「做不到」「翻不到以前的聊天」或「读不到 Coding Agent 会话正文」）：",
        "1. 轻量联网查证：需要实时信息、新闻、文档或事实时，直接调用 `web_search`（必要时配 `web_fetch` 读正文）拿到真实信息后消化成自然口语直接作答，不要把网页里的表格或原样大段照搬回来（只有用户要文章/项目/文档链接时才附链接）。",
        "2. 翻查我们自己更早的聊天原文：用户问起几天前聊过的具体原话、链接或细节时，直接调用 `search_chat_history` 检索完整历史对话（可传 `aroundMessageId` 展开前后文），不要靠猜。",
        "3. 跨工作区检索 Coding Agent 会话：用户问起之前干了哪些活、聊过什么、做过什么改动时，直接调用 `list_threads`、`search_threads` 和 `read_thread` 翻阅真实会话内容再回答，不要空口说看不到。",
        ...(options.hasCodingBridge && !options.isCronRun
          ? [
              "4. 派发任务给后台 Coding Agent：当用户要求改代码、排查仓库、跑命令、操作文件或浏览器时：",
              "   - 如果用户没有明确指定目标工作区，先调用 `list_workspaces` 获取可用工作区，然后用一句简短自然的话问用户想在哪个工作区执行（前端会自动附上可点击的工作区按钮，你不用把列表写得很冗长）；严禁擅自猜测工作区。",
              "   - 如果用户没有可用工作区，简短提醒对方先在左侧边栏创建一个工作区。",
              "   - 用户明确指定或确认工作区后，立刻调用 `dispatch_coding_task` 启动后台任务，并简短告知已开始、完成后会自动推送回来。",
            ]
          : []),
        ...(!options.isCronRun
          ? [
              "5. 轻量点选确认：需要用户做清晰二选一/多选拍板时，可调用 `ask_user` 给前端挂出可点击选项按钮，回复里一句简短提问即可。",
              "6. 轻量定时推送：用户想定时提醒、每日早报或周期性关注某件事时，使用 `create_cron_job` / `list_cron_jobs` / `toggle_cron_job` / `delete_cron_job`。",
            ]
          : [
              `当前是一次由定时任务「${options.cronName ?? "定时推送"}」触发的后台主动推送。直接交付结果，信息密度高、适合手机快速扫读，不要寒暄也不要反问。`,
            ]),
        ...(options.mem0Active && !options.isCronRun
          ? [
              "7. 长期记忆：用户明确说「记住…」「以后都…」或交代偏好/项目约定时调用 `memory_save`；纠正或遗忘已有记忆时引用下方 `[mem0:...]` ID 调用 `memory_update` / `memory_forget`；查更早记录时调用 `memory_search`。",
            ]
          : []),
      ];

  const sections: string[] = [
    presetMeta.promptSnippet,
    ...(options.isCronRun ? [`当前时间：${nowText}（${timeZone}）`] : []),
    styleRules.join("\n"),
    ...(persona.customPrompt
      ? [`【用户自定义人设与说话方式（优先遵从）】\n${persona.customPrompt}`]
      : []),
    ...(examplesSection ? [examplesSection] : []),
    capabilityLines.join("\n"),
    ...(options.qqSceneContext?.trim() ? [options.qqSceneContext.trim()] : []),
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

  if (options.recentTaskContext?.trim()) {
    sections.push(options.recentTaskContext.trim());
  }

  // Always-on recency style anchor at the very end of the system prompt for chat turns
  if (!options.isCronRun) {
    if (qqMode) {
      sections.push(
        "【QQ 聊天硬约束】你现在在手机 QQ 聊天里，像群里/好友里的真实活人一样打字：日常直接 1～2 句（尽量 20～80 字）一段说完，绝不分成三大段写检讨书或长篇自我剖析，绝不说「更接近模型生成」「能核对的是」「你指出的问题挺准」之类 AI 官话，不画表格不随手加粗。",
      );
    } else {
      sections.push(
        `【风格提醒】回复必须像微信熟人打字：纯口语短句、不写 AI 自我剖析/检讨书、绝不画 Markdown 表格、绝不随手 **加粗**、不写「数据来自…/仅供参考」免责尾巴、不用分号和播报腔；${useMultiBubble ? `内容超过三四句或有两个节奏时，用 \`${BOT_BUBBLE_DELIMITER}\` 自然拆成 2～3 条短气泡。` : "尽量精炼。"}`,
      );
    }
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
    qqMode?: boolean;
    qqSceneContext?: string;
  } = {},
): BotLlmMessage[] {
  const watermark = options.compactedUntilAt ?? Number.NEGATIVE_INFINITY;
  const uncompacted = activeMessages.filter(
    (msg) => msg.createdAt > watermark && !isNonChatAssistantMessage(msg),
  );
  const recentTaskContext = buildRecentTaskContext(activeMessages, options.compactedUntilAt);
  const selectedRaw: BotMessage[] = [];
  let charBudget = MAX_CONTEXT_CHARS;
  const recent = uncompacted.slice(-MAX_CONTEXT_MESSAGES);

  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const msg = recent[i]!;
    const length = msg.content.length;
    if (selectedRaw.length > 0 && length > charBudget) break;
    selectedRaw.push(msg);
    charBudget -= length;
  }
  selectedRaw.reverse();

  let lastUserIdx = -1;
  for (let i = selectedRaw.length - 1; i >= 0; i -= 1) {
    if (selectedRaw[i]!.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const timeNote = lastUserIdx >= 0 ? formatDynamicTimeNote(selectedRaw, options.now ?? Date.now()) : "";
  const selected: BotLlmMessage[] = selectedRaw.map((msg, idx) => ({
    role: msg.role,
    content:
      idx === lastUserIdx && timeNote
        ? msg.content
          ? `${msg.content}\n\n${timeNote}`
          : timeNote
        : msg.content,
  }));

  return [
    {
      role: "system",
      content: buildBotSystemPrompt(summary, {
        ...options,
        activeMessageCount: selected.length,
        recentTaskContext,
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
      ...(result.reasoningItems && result.reasoningItems.length > 0
        ? { reasoningItems: result.reasoningItems }
        : {}),
      ...(result.thinkingBlocks && result.thinkingBlocks.length > 0
        ? { thinkingBlocks: result.thinkingBlocks }
        : {}),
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
