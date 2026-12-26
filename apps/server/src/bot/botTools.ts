import type { AgentRuntime } from "@cca/protocol";
import {
  listAccessibleThreads,
  listAccessibleWorkspaces,
  readAccessibleThread,
  searchAccessibleThreads,
  type ThreadSearchDependencies,
} from "../threadSearch.js";
import {
  addMem0Messages,
  deleteMem0Memory,
  searchMem0Memories,
  toMem0PrefixedId,
  updateMem0Memory,
  type BotMem0Dependencies,
} from "./botMem0.js";
import type { BotCodingBridge, DispatchCodingTaskInput } from "./botCodingBridge.js";
import { botCronStore, type BotCronStore } from "./botCron.js";
import type { BotToolDefinition } from "./botLlm.js";
import { botStore, type BotStore } from "./botStore.js";
import { resolveBotTimeZone } from "./botEngine.js";
import type { BotDispatchedTaskRef, BotQuickReply, BotToolTrace } from "./botTypes.js";
import { runBotWebFetch, runBotWebSearch } from "./botWebTools.js";

export interface BotToolContext {
  userId: string;
  workspaceUserId?: string;
  botStore?: BotStore;
  codingBridge?: BotCodingBridge;
  onCodingTaskEvent?: DispatchCodingTaskInput["onTaskEvent"];
  cronStore?: BotCronStore;
  threadSearchDeps?: ThreadSearchDependencies;
  webFetchImpl?: typeof fetch;
  webEnv?: NodeJS.ProcessEnv;
  mem0Deps?: BotMem0Dependencies;
  mem0Active?: boolean;
  allowCronMutation?: boolean;
  allowCodingDispatch?: boolean;
}

export interface ExecutedBotTool {
  output: string;
  trace: BotToolTrace;
  dispatchedTask?: BotDispatchedTaskRef;
  quickReplies?: BotQuickReply[];
}

const TOOL_LABELS: Record<string, string> = {
  memory_search: "检索记忆",
  memory_save: "记住信息",
  memory_update: "更新记忆",
  memory_forget: "遗忘记忆",
  web_search: "联网搜索",
  web_fetch: "读取网页",
  search_chat_history: "翻找历史聊天",
  ask_user: "提供快捷选项",
  search_threads: "搜索历史会话",
  list_threads: "查看会话列表",
  read_thread: "读取会话详情",
  list_workspaces: "查看可用工作区",
  dispatch_coding_task: "指派 Coding Agent",
  list_cron_jobs: "查看定时任务",
  create_cron_job: "创建定时任务",
  toggle_cron_job: "切换定时任务状态",
  delete_cron_job: "删除定时任务",
};

export function botToolLabel(name: string): string {
  return TOOL_LABELS[name] ?? name;
}

export function describeBotToolActivity(name: string, rawArgs: string): string {
  const args = parseArgs(rawArgs);
  const clip = (val: string, max: number) => (val.length > max ? `${val.slice(0, max)}…` : val);
  switch (name) {
    case "web_search": {
      const q = typeof args.query === "string" ? args.query.trim() : "";
      return q ? `正在上网查「${clip(q, 24)}」…` : "正在上网查询相关资料…";
    }
    case "web_fetch": {
      const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
      try {
        const host = new URL(rawUrl).hostname.replace(/^www\./, "");
        if (host) return `正在阅读 ${host} 的内容…`;
      } catch {
        // ignore invalid url
      }
      return "正在阅读网页内容…";
    }
    case "search_chat_history": {
      const q = typeof args.query === "string" ? args.query.trim() : "";
      return q ? `正在翻找我们聊过的「${clip(q, 18)}」…` : "正在翻找之前的聊天记录…";
    }
    case "ask_user":
      return "正在整理选项…";
    case "search_threads": {
      const q = typeof args.query === "string" ? args.query.trim() : "";
      return q ? `正在翻看和「${clip(q, 20)}」相关的历史对话…` : "正在翻看历史 Agent 对话…";
    }
    case "list_threads":
      return "正在查看最近的 Agent 对话…";
    case "read_thread":
      return "正在翻阅 Agent 对话记录…";
    case "list_workspaces":
      return "正在确认你的工作区…";
    case "dispatch_coding_task":
      return "正在把任务交给后台 Agent…";
    case "memory_search":
      return "正在回忆之前记下的内容…";
    case "memory_save":
      return "正在帮你记下这件事…";
    case "memory_update":
      return "正在更新之前记下的内容…";
    case "memory_forget":
      return "正在清理那条旧记录…";
    case "list_cron_jobs":
      return "正在查看你的定时提醒…";
    case "create_cron_job": {
      const jobName = typeof args.name === "string" ? args.name.trim() : "";
      return jobName ? `正在设置定时提醒「${clip(jobName, 20)}」…` : "正在设置定时提醒…";
    }
    case "toggle_cron_job":
    case "delete_cron_job":
      return "正在调整你的定时提醒…";
    default:
      return "正在处理…";
  }
}

export function getBotToolDefinitions(ctx: BotToolContext): BotToolDefinition[] {
  const defs: BotToolDefinition[] = [
    {
      name: "web_search",
      description:
        "轻量联网搜索，用于快速查询实时信息、技术文档、新闻、开源项目或事实核验。结果精炼快速，无需启动 Coding Agent。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "搜索关键词" },
          maxResults: { type: "integer", minimum: 1, maximum: 10, description: "返回条数（默认 6）" },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
    {
      name: "web_fetch",
      description: "抓取并提取指定公开网页的正文文本，适合配合 web_search 或用户提供的 URL 快速阅读。",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "目标网页完整 http/https 链接" },
          maxChars: { type: "integer", minimum: 500, maximum: 24000, description: "最大字符数（默认 10000）" },
        },
        required: ["url"],
        additionalProperties: false,
      },
    },
    {
      name: "search_chat_history",
      description:
        "检索当前用户与个人助手自己的全部历史聊天原文（含 48 小时前已压缩归档的原始对话）。当用户问起之前聊过的具体原话、链接、报错或细节时调用。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "可选，搜索关键词或短语（多个词空格分隔）" },
          aroundMessageId: { type: "string", description: "可选，传入某条消息的 messageId 展开前后上下文" },
          limit: { type: "integer", minimum: 1, maximum: 30, description: "返回条数（默认 10）" },
        },
        additionalProperties: false,
      },
    },
    {
      name: "search_threads",
      description:
        "跨工作区搜索当前用户可访问的 Coding Agent 历史会话（按标题、工作区名和对话消息内容搜索）。不传 projectId 时默认搜索所有可访问工作区。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "搜索关键词或短语" },
          projectId: { type: "string", description: "可选，限定在某个工作区 ID 内搜索" },
          includeArchived: { type: "boolean", description: "是否包含已归档会话（默认 false）" },
          limit: { type: "integer", minimum: 1, maximum: 30, description: "返回条数（默认 12）" },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
    {
      name: "list_threads",
      description: "列出当前用户可访问的工作区及最近的 Coding Agent 会话列表。",
      parameters: {
        type: "object",
        properties: {
          projectId: { type: "string", description: "可选，仅查看指定工作区的会话" },
          includeArchived: { type: "boolean", description: "是否包含已归档会话（默认 false）" },
          limit: { type: "integer", minimum: 1, maximum: 50, description: "最多返回条数（默认 20）" },
        },
        additionalProperties: false,
      },
    },
    {
      name: "read_thread",
      description: "分页读取指定 Coding Agent 会话的历史消息内容，可配合 search_threads 返回的 threadId 使用。",
      parameters: {
        type: "object",
        properties: {
          threadId: { type: "string", description: "会话 ID" },
          offset: { type: "integer", minimum: 0, description: "起始消息索引（默认 0）" },
          limit: { type: "integer", minimum: 1, maximum: 50, description: "读取条数（默认 20）" },
          maxCharsPerMessage: { type: "integer", minimum: 200, maximum: 8000, description: "单条最大字符数（默认 2000）" },
        },
        required: ["threadId"],
        additionalProperties: false,
      },
    },
    {
      name: "list_workspaces",
      description:
        "列出当前用户有权访问的所有工作区（含 ID 和名称）。当用户想派发 Coding Agent 任务但未明确指定工作区时，必须先调用此工具获取列表并反问用户选择。",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  ];

  if (ctx.mem0Active) {
    defs.push(
      {
        name: "memory_search",
        description: "在 Mem0 语义记忆库中检索用户的长期记忆、偏好、身份背景或历史事项。",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "检索问题或关键词" },
            limit: { type: "integer", minimum: 1, maximum: 20, description: "返回条数（默认 8）" },
          },
          required: ["query"],
          additionalProperties: false,
        },
      },
      {
        name: "memory_save",
        description: "立即将有长期价值的用户信息保存到 Mem0 记忆库。当用户明确说「记住…」「我偏好…」或交代长期事项时调用。",
        parameters: {
          type: "object",
          properties: {
            content: { type: "string", description: "独立完整的记忆陈述" },
            category: {
              type: "string",
              enum: ["profile", "preference", "project", "fact", "task"],
              description: "记忆分类",
            },
            tags: { type: "array", items: { type: "string" }, description: "可选检索标签" },
          },
          required: ["content"],
          additionalProperties: false,
        },
      },
      {
        name: "memory_update",
        description: "更新一条已有的 Mem0 记忆（传入 [mem0:...] ID 与新内容）。",
        parameters: {
          type: "object",
          properties: {
            memoryId: { type: "string", description: "要更新的记忆 ID（如 mem0:...）" },
            content: { type: "string", description: "更新后的记忆陈述" },
          },
          required: ["memoryId", "content"],
          additionalProperties: false,
        },
      },
      {
        name: "memory_forget",
        description: "删除一条不再适用或用户要求遗忘的 Mem0 记忆。",
        parameters: {
          type: "object",
          properties: {
            memoryId: { type: "string", description: "要删除的记忆 ID（如 mem0:...）" },
          },
          required: ["memoryId"],
          additionalProperties: false,
        },
      },
    );
  }

  if (ctx.codingBridge && ctx.allowCodingDispatch !== false) {
    defs.push({
      name: "dispatch_coding_task",
      description:
        "将需要修改代码、排查仓库、执行命令、操作文件/浏览器或长程执行的任务指派给后台 Coding Agent。重要：必须先确认目标工作区 projectId；如果用户未明确指定工作区，禁止猜测或默认挑选，必须先调用 list_workspaces 列出用户可访问的工作区并反问用户选择！",
      parameters: {
        type: "object",
        properties: {
          projectId: {
            type: "string",
            description: "用户明确选择或指定的工作区 ID（来自 list_workspaces）",
          },
          prompt: {
            type: "string",
            description: "给 Coding Agent 的清晰完整任务描述",
          },
          title: {
            type: "string",
            description: "可选，简短任务标题",
          },
          runtime: {
            type: "string",
            enum: ["codex", "dsh"],
            description: "可选，执行引擎（默认 codex）",
          },
        },
        required: ["projectId", "prompt"],
        additionalProperties: false,
      },
    });
  }

  if (ctx.allowCronMutation !== false) {
    defs.push(
      {
        name: "list_cron_jobs",
        description: "查看当前用户配置的所有定时推送任务。",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
      {
        name: "create_cron_job",
        description:
          "创建一个轻量定时任务（标准 5 段 Cron 表达式：分 时 日 月 周，如 '0 9 * * *' 表示每天 9:00）。到期时会自动执行并主动推送结果到用户的个人对话流。",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "定时任务简短名称，如「每日早报」" },
            cronExpr: { type: "string", description: "5 段 Cron 表达式，如 '0 9 * * *' 或 '0 9 * * 1-5'" },
            prompt: { type: "string", description: "每次触发时要执行的指令内容" },
            enabled: { type: "boolean", description: "是否立即启用（默认 true）" },
          },
          required: ["name", "cronExpr", "prompt"],
          additionalProperties: false,
        },
      },
      {
        name: "toggle_cron_job",
        description: "启用或暂停一个已有的定时任务。",
        parameters: {
          type: "object",
          properties: {
            jobId: { type: "string", description: "定时任务 ID" },
            enabled: { type: "boolean", description: "true 启用，false 暂停" },
          },
          required: ["jobId", "enabled"],
          additionalProperties: false,
        },
      },
      {
        name: "delete_cron_job",
        description: "删除一个已有的定时任务。",
        parameters: {
          type: "object",
          properties: {
            jobId: { type: "string", description: "定时任务 ID" },
          },
          required: ["jobId"],
          additionalProperties: false,
        },
      },
      {
        name: "ask_user",
        description: "在回复下方挂出一组可点击的快捷选项胶囊，方便用户一键拍板。",
        parameters: {
          type: "object",
          properties: {
            question: { type: "string", description: "简短的一句话提问" },
            options: {
              type: "array",
              minItems: 2,
              maxItems: 6,
              items: {
                type: "object",
                properties: {
                  label: { type: "string", description: "按钮文案" },
                  value: { type: "string", description: "可选，点击后发出的消息文本" },
                  description: { type: "string", description: "可选，提示说明" },
                },
                required: ["label"],
                additionalProperties: false,
              },
            },
          },
          required: ["question", "options"],
          additionalProperties: false,
        },
      },
    );
  }

  return defs;
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function executeBotTool(
  name: string,
  rawArgs: string,
  ctx: BotToolContext,
  signal?: AbortSignal,
): Promise<ExecutedBotTool> {
  const args = parseArgs(rawArgs);
  const label = botToolLabel(name);
  const cronStore = ctx.cronStore ?? botCronStore;
  const targetBotStore = ctx.botStore ?? botStore;

  const webStyleHint =
    "如果是日常聊天，请把上面的搜索/网页信息消化成微信熟人口语直接回答：只挑重点和体感说，严禁画 Markdown 表格、严禁随手 **加粗**、不要加「数据来自…/仅供参考」免责尾巴（除非用户明确要表格或链接）。";

  try {
    if (name === "search_chat_history") {
      const q = typeof args.query === "string" ? args.query.trim() : "";
      const aroundId = typeof args.aroundMessageId === "string" ? args.aroundMessageId.trim() : "";
      const limit = Math.max(1, Math.min(30, typeof args.limit === "number" ? Math.floor(args.limit) : 10));
      const all = (await targetBotStore.listMessages(ctx.userId)).filter(
        (m) => m.meta?.kind !== "task_dispatched" && m.meta?.kind !== "task_result",
      );
      const formatHistoryTime = (ms: number) => {
        const parts = new Intl.DateTimeFormat("en-CA", {
          timeZone: resolveBotTimeZone(),
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }).formatToParts(new Date(ms));
        const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
        const hour = get("hour") === "24" ? "00" : get("hour");
        return `${get("year")}-${get("month")}-${get("day")} ${hour}:${get("minute")}`;
      };
      const fmt = (m: (typeof all)[number], maxLen: number) => ({
        messageId: m.id,
        role: m.role,
        time: formatHistoryTime(m.createdAt),
        content: m.content.length > maxLen ? `${m.content.slice(0, maxLen)}…` : m.content,
      });
      if (aroundId) {
        const idx = all.findIndex((m) => m.id === aroundId);
        if (idx < 0) {
          return {
            output: JSON.stringify({ ok: false, error: "未找到该历史消息 ID" }),
            trace: { name, label, summary: "未找到指定历史消息", ok: true },
          };
        }
        const slice = all.slice(Math.max(0, idx - 3), Math.min(all.length, idx + 4)).map((m) => fmt(m, 800));
        return {
          output: JSON.stringify({ mode: "around", centerMessageId: aroundId, messages: slice }, null, 2),
          trace: { name, label, summary: `已展开前后 ${slice.length} 条聊天记录`, ok: true },
        };
      }
      const hits: Array<ReturnType<typeof fmt>> = [];
      if (!q) {
        for (const m of all.slice(-limit)) hits.push(fmt(m, 400));
      } else {
        const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
        for (let i = all.length - 1; i >= 0 && hits.length < limit; i -= 1) {
          const m = all[i]!;
          const lower = m.content.toLowerCase();
          if (terms.every((t) => lower.includes(t))) hits.push(fmt(m, 500));
        }
      }
      return {
        output: JSON.stringify({ totalStored: all.length, matches: hits }, null, 2),
        trace: {
          name,
          label,
          summary: q ? `「${q.slice(0, 24)}」命中 ${hits.length} 条历史消息` : `已翻阅 ${hits.length} 条历史消息`,
          ok: true,
        },
      };
    }

    if (name === "ask_user") {
      const question = typeof args.question === "string" ? args.question.trim() : "";
      const rawOptions = Array.isArray(args.options) ? args.options : [];
      const quickReplies: BotQuickReply[] = [];
      for (const item of rawOptions) {
        if (!item || typeof item !== "object") continue;
        const opt = item as Record<string, unknown>;
        const optLabel = typeof opt.label === "string" ? opt.label.trim() : "";
        if (!optLabel) continue;
        const optVal = typeof opt.value === "string" && opt.value.trim() ? opt.value.trim() : optLabel;
        const optDesc = typeof opt.description === "string" && opt.description.trim() ? opt.description.trim() : undefined;
        quickReplies.push({
          label: optLabel.slice(0, 32),
          value: optVal.slice(0, 200),
          ...(optDesc ? { description: optDesc.slice(0, 80) } : {}),
        });
        if (quickReplies.length >= 6) break;
      }
      if (quickReplies.length < 2) {
        return {
          output: JSON.stringify({ ok: false, error: "至少需要提供 2 个可点击选项" }),
          trace: { name, label, summary: "选项不足", ok: false },
        };
      }
      return {
        output: JSON.stringify({
          ok: true,
          question,
          optionsAttached: quickReplies.length,
          instruction: "选项按钮已附在消息下方，请用一句简短自然的口语向用户发问后直接结束本轮，不要把选项重复写成编号列表。",
        }),
        trace: { name, label, summary: `已附带 ${quickReplies.length} 个快捷选项`, ok: true },
        quickReplies,
      };
    }

    if (name === "web_search") {
      const q = typeof args.query === "string" ? args.query.trim() : "";
      const res = await runBotWebSearch(q, {
        maxResults: typeof args.maxResults === "number" ? args.maxResults : undefined,
        env: ctx.webEnv,
        fetchImpl: ctx.webFetchImpl,
        signal,
      });
      return {
        output: JSON.stringify({ ...res, _replyStyleHint: webStyleHint }, null, 2),
        trace: {
          name,
          label,
          summary: `「${q.slice(0, 32)}」命中 ${res.results.length} 条`,
          ok: true,
        },
      };
    }

    if (name === "web_fetch") {
      const url = typeof args.url === "string" ? args.url.trim() : "";
      const res = await runBotWebFetch(url, {
        maxChars: typeof args.maxChars === "number" ? args.maxChars : undefined,
        fetchImpl: ctx.webFetchImpl,
        signal,
      });
      return {
        output: JSON.stringify({ ...res, _replyStyleHint: webStyleHint }, null, 2),
        trace: {
          name,
          label,
          summary: res.title ? `已读取「${res.title.slice(0, 36)}」` : `已读取 ${url.slice(0, 40)}`,
          ok: true,
        },
      };
    }

    const workspaceUserId = ctx.workspaceUserId?.trim() || ctx.userId;

    if (name === "search_threads") {
      const q = typeof args.query === "string" ? args.query.trim() : "";
      const res = await searchAccessibleThreads(
        workspaceUserId,
        {
          query: q,
          projectId: typeof args.projectId === "string" ? args.projectId : undefined,
          includeArchived: args.includeArchived === true,
          limit: typeof args.limit === "number" ? args.limit : undefined,
        },
        ctx.threadSearchDeps,
      );
      return {
        output: JSON.stringify(res, null, 2),
        trace: {
          name,
          label,
          summary: `「${q.slice(0, 32)}」命中 ${res.matches.length} 个会话`,
          ok: true,
        },
      };
    }

    if (name === "list_threads") {
      const workspaces = listAccessibleWorkspaces(workspaceUserId, ctx.threadSearchDeps);
      const threads = listAccessibleThreads(
        workspaceUserId,
        {
          projectId: typeof args.projectId === "string" ? args.projectId : undefined,
          includeArchived: args.includeArchived === true,
          limit: typeof args.limit === "number" ? args.limit : undefined,
        },
        ctx.threadSearchDeps,
      );
      return {
        output: JSON.stringify({ workspaces, threads }, null, 2),
        trace: {
          name,
          label,
          summary: `共 ${workspaces.length} 个工作区、${threads.length} 个会话`,
          ok: true,
        },
      };
    }

    if (name === "read_thread") {
      const threadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
      const res = await readAccessibleThread(
        workspaceUserId,
        {
          threadId,
          offset: typeof args.offset === "number" ? args.offset : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
          maxCharsPerMessage:
            typeof args.maxCharsPerMessage === "number" ? args.maxCharsPerMessage : undefined,
        },
        ctx.threadSearchDeps,
      );
      return {
        output: JSON.stringify(res, null, 2),
        trace: {
          name,
          label,
          summary: `已读取「${res.title.slice(0, 32)}」(${res.messages.length}/${res.totalMessages} 条)`,
          ok: true,
        },
      };
    }

    if (name === "list_workspaces") {
      const workspaces = ctx.codingBridge
        ? ctx.codingBridge.listWorkspaces(workspaceUserId).map((ws) => ({
            id: ws.id,
            name: ws.name,
            owned: true,
          }))
        : listAccessibleWorkspaces(workspaceUserId, ctx.threadSearchDeps);
      return {
        output: JSON.stringify({ workspaces }, null, 2),
        trace: {
          name,
          label,
          summary: `当前可访问 ${workspaces.length} 个工作区`,
          ok: true,
        },
        ...(workspaces.length > 0
          ? {
              quickReplies: workspaces.slice(0, 8).map((ws) => ({
                label: ws.name,
                value: `就在「${ws.name}」工作区执行吧`,
              })),
            }
          : {}),
      };
    }

    if (name === "dispatch_coding_task") {
      if (!ctx.codingBridge) throw new Error("当前未启用 Coding Agent 委派通道");
      const projectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      const title = typeof args.title === "string" ? args.title.trim() : undefined;
      const runtime =
        args.runtime === "codex" || args.runtime === "dsh"
          ? (args.runtime as AgentRuntime)
          : undefined;
      const taskRef = await ctx.codingBridge.dispatchTask({
        userId: workspaceUserId,
        conversationUserId: ctx.userId,
        projectId,
        prompt,
        title,
        runtime,
        onTaskEvent: ctx.onCodingTaskEvent,
      });
      return {
        output: JSON.stringify(
          {
            dispatched: true,
            task: taskRef,
            note: "任务已在后台启动，完成后会自动将结果摘要回传到当前对话流。",
          },
          null,
          2,
        ),
        trace: {
          name,
          label,
          summary: `已指派至「${taskRef.projectName}」`,
          ok: true,
        },
        dispatchedTask: taskRef,
      };
    }

    if (name === "list_cron_jobs") {
      const jobs = await cronStore.listJobs(ctx.userId);
      return {
        output: JSON.stringify({ jobs }, null, 2),
        trace: {
          name,
          label,
          summary: `共 ${jobs.length} 个定时任务`,
          ok: true,
        },
      };
    }

    if (name === "create_cron_job") {
      const job = await cronStore.createJob(ctx.userId, {
        name: typeof args.name === "string" ? args.name : "",
        cronExpr: typeof args.cronExpr === "string" ? args.cronExpr : "",
        prompt: typeof args.prompt === "string" ? args.prompt : "",
        enabled: args.enabled !== false,
      });
      return {
        output: JSON.stringify({ created: true, job }, null, 2),
        trace: {
          name,
          label,
          summary: `已创建「${job.name}」(${job.cronExpr})`,
          ok: true,
        },
      };
    }

    if (name === "toggle_cron_job") {
      const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
      const enabled = args.enabled === true;
      const job = await cronStore.updateJob(ctx.userId, jobId, { enabled });
      return {
        output: JSON.stringify({ updated: true, job }, null, 2),
        trace: {
          name,
          label,
          summary: `${enabled ? "已启用" : "已暂停"}「${job.name}」`,
          ok: true,
        },
      };
    }

    if (name === "memory_search") {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const limit = typeof args.limit === "number" ? args.limit : 8;
      if (!query) throw new Error("检索关键词不能为空");
      const items = await searchMem0Memories(ctx.userId, query, { limit, deps: ctx.mem0Deps });
      return {
        output: JSON.stringify(
          {
            query,
            memories: items.map((item) => ({
              id: toMem0PrefixedId(item.id),
              category: item.category,
              content: item.memory,
              tags: item.tags,
              score: item.score,
            })),
          },
          null,
          2,
        ),
        trace: { name, label, summary: `命中 ${items.length} 条 Mem0 记忆`, ok: true },
      };
    }

    if (name === "memory_save") {
      const content = typeof args.content === "string" ? args.content.trim() : "";
      if (!content) throw new Error("记忆内容不能为空");
      const category = typeof args.category === "string" ? args.category.trim() : "fact";
      const tags = Array.isArray(args.tags)
        ? args.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        : [];
      const res = await addMem0Messages(ctx.userId, [{ role: "user", content }], {
        infer: false,
        metadata: { category, ...(tags.length > 0 ? { tags } : {}), source: "explicit" },
        deps: ctx.mem0Deps,
      });
      if (!res.ok) throw new Error(res.error ?? "写入 Mem0 失败");
      const snippet = content.length > 36 ? `${content.slice(0, 36)}…` : content;
      return {
        output: JSON.stringify({ saved: true, ids: res.ids.map(toMem0PrefixedId), content }, null, 2),
        trace: { name, label, summary: snippet, ok: true },
      };
    }

    if (name === "memory_update") {
      const memoryId = typeof args.memoryId === "string" ? args.memoryId.trim() : "";
      const content = typeof args.content === "string" ? args.content.trim() : "";
      if (!memoryId || !content) throw new Error("记忆 ID 和内容不能为空");
      const ok = await updateMem0Memory(memoryId, content, { deps: ctx.mem0Deps });
      if (!ok) throw new Error("更新 Mem0 记忆失败");
      const snippet = content.length > 36 ? `${content.slice(0, 36)}…` : content;
      return {
        output: JSON.stringify({ updated: true, memoryId, content }, null, 2),
        trace: { name, label, summary: snippet, ok: true },
      };
    }

    if (name === "memory_forget") {
      const memoryId = typeof args.memoryId === "string" ? args.memoryId.trim() : "";
      if (!memoryId) throw new Error("记忆 ID 不能为空");
      const ok = await deleteMem0Memory(memoryId, ctx.mem0Deps);
      if (!ok) throw new Error("删除 Mem0 记忆失败");
      return {
        output: JSON.stringify({ forgotten: true, memoryId }, null, 2),
        trace: { name, label, summary: `已删除记忆 ${memoryId}`, ok: true },
      };
    }

    if (name === "delete_cron_job") {
      const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
      const deleted = await cronStore.deleteJob(ctx.userId, jobId);
      if (!deleted) throw new Error("定时任务不存在");
      return {
        output: JSON.stringify({ deleted: true, jobId }, null, 2),
        trace: {
          name,
          label,
          summary: "已删除定时任务",
          ok: true,
        },
      };
    }

    throw new Error(`未知工具: ${name}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      output: JSON.stringify({ error: message }),
      trace: {
        name,
        label,
        summary: message.slice(0, 80),
        ok: false,
      },
    };
  }
}
