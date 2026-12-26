import crypto from "node:crypto";
import {
  DEFAULT_AGENT_RUNTIME,
  DEFAULT_MODEL_PROVIDER_ID,
  isAgentRuntime,
  type AgentRuntime,
  type ModelRef,
  type ThreadEvent,
  type ThreadMeta,
} from "@cca/protocol";
import type { CopilotManager } from "../copilot.js";
import { store } from "../store.js";
import { botStore, type BotStore } from "./botStore.js";
import type { BotDispatchedTaskRef, BotMessage } from "./botTypes.js";

const TASK_TIMEOUT_MS = 30 * 60 * 1000;

export interface BotCodingWorkspace {
  id: string;
  name: string;
  path: string;
}

export interface BotCodingTaskEvent {
  kind: "task_dispatched" | "task_result";
  message: BotMessage;
  task: BotDispatchedTaskRef;
}

export interface DispatchCodingTaskInput {
  userId: string;
  conversationUserId?: string;
  projectId: string;
  prompt: string;
  title?: string;
  runtime?: AgentRuntime;
  onTaskEvent?: (event: BotCodingTaskEvent) => void | Promise<void>;
}

export interface BotCodingBridge {
  listWorkspaces(userId: string): BotCodingWorkspace[];
  dispatchTask(input: DispatchCodingTaskInput): Promise<BotDispatchedTaskRef>;
  shutdown(): void;
}

interface ActiveWatch {
  userId: string;
  conversationUserId: string;
  taskRef: BotDispatchedTaskRef;
  messages: string[];
  bufferedEvents: ThreadEvent[];
  ready: boolean;
  timer: ReturnType<typeof setTimeout>;
  subscribed: boolean;
  onTaskEvent?: (event: BotCodingTaskEvent) => void | Promise<void>;
}

function chooseCodingModel(runtime: AgentRuntime): ModelRef | undefined {
  const defaultModel = store.settings.defaultModel;
  if (runtime !== "dsh") return defaultModel;
  if (defaultModel && defaultModel.providerId !== DEFAULT_MODEL_PROVIDER_ID) {
    const provider = store.settings.providers.find((p) => p.id === defaultModel.providerId);
    if (provider && provider.type !== "azure") return defaultModel;
  }
  for (const provider of store.settings.providers) {
    if (provider.type === "azure" || !provider.models.length) continue;
    return { providerId: provider.id, modelId: provider.models[0]!.id };
  }
  return undefined;
}

function summarizeTitle(prompt: string, explicitTitle?: string): string {
  const raw = (explicitTitle?.trim() || prompt).replace(/\s+/g, " ").trim();
  return raw.length > 60 ? `${raw.slice(0, 60)}…` : raw || "个人助手派发任务";
}

export function createBotCodingBridge(options: {
  manager: CopilotManager;
  onThreadsChanged: () => void;
  botStoreInstance?: BotStore;
}): BotCodingBridge {
  const { manager, onThreadsChanged } = options;
  const targetBotStore = options.botStoreInstance ?? botStore;
  const watches = new Map<string, ActiveWatch>();

  const finishWatch = (
    threadId: string,
    status: "completed" | "failed",
    bodyText: string,
  ) => {
    const watch = watches.get(threadId);
    if (!watch) return;
    watches.delete(threadId);
    clearTimeout(watch.timer);
    if (watch.subscribed) {
      manager.unsubscribe(threadId);
    }

    const finalTask: BotDispatchedTaskRef = { ...watch.taskRef, status };
    const plain = bodyText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !/^[|\s:-]+$/.test(line))
      .map((line) =>
        line
          .replace(/^#{1,6}\s+/, "")
          .replaceAll("|", " ")
          .replaceAll("**", "")
          .replaceAll("__", "")
          .replaceAll("`", "")
          .replace(/\s+/g, " ")
          .trim(),
      )
      .filter(Boolean)
      .join(" ");
    const clippedPlain = plain.length > 160 ? `${plain.slice(0, 160)}…` : plain;
    const content =
      status === "completed"
        ? clippedPlain && !clippedPlain.startsWith("（任务已结束")
          ? `工作区「${finalTask.projectName}」的「${finalTask.title}」搞定了：${clippedPlain}`
          : `工作区「${finalTask.projectName}」的「${finalTask.title}」已经跑完了，点下面卡片可以看完整过程。`
        : clippedPlain
          ? `工作区「${finalTask.projectName}」的「${finalTask.title}」这边出了点状况：${clippedPlain}`
          : `工作区「${finalTask.projectName}」的「${finalTask.title}」这边没跑通，点下面卡片看下具体报错。`;

    const msg: BotMessage = {
      id: `bot_msg_${crypto.randomUUID()}`,
      userId: watch.conversationUserId,
      role: "assistant",
      content,
      meta: {
        kind: "task_result",
        tasks: [finalTask],
      },
      createdAt: Date.now(),
    };

    void targetBotStore
      .appendMessage(msg, { notifyLive: true })
      .then(async (saved) => {
        if (watch.onTaskEvent) {
          await watch.onTaskEvent({ kind: "task_result", message: saved, task: finalTask });
        }
      })
      .catch((error) => {
        console.error(`[cca-bot] 回写 Coding Agent 任务结果失败 (${threadId})`, error);
      });
  };

  const processWatchEvent = (threadId: string, watch: ActiveWatch, event: ThreadEvent) => {
    if (event.kind === "assistant.message") {
      if (event.message.text.trim()) watch.messages.push(event.message.text.trim());
    } else if (event.kind === "error") {
      finishWatch(threadId, "failed", event.message || "执行发生错误");
    } else if (event.kind === "turn.end") {
      const output = watch.messages.join("\n\n").trim();
      finishWatch(threadId, "completed", output || "（任务已结束，未输出文本摘要）");
    }
  };

  const removeSink = manager.onThreadEvent((threadId: string, event: ThreadEvent) => {
    const watch = watches.get(threadId);
    if (!watch) return;
    if (!watch.ready) {
      watch.bufferedEvents.push(event);
      return;
    }
    processWatchEvent(threadId, watch, event);
  });

  return {
    listWorkspaces(userId: string): BotCodingWorkspace[] {
      return store.projects
        .filter((project) => project.ownerId === userId || !project.ownerId)
        .map((project) => ({
          id: project.id,
          name: project.name,
          path: project.path,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    async dispatchTask(input: DispatchCodingTaskInput): Promise<BotDispatchedTaskRef> {
      const ref = input.projectId.trim();
      const accessible = store.projects.filter(
        (candidate) => candidate.ownerId === input.userId || !candidate.ownerId,
      );
      const project =
        accessible.find((candidate) => candidate.id === ref) ??
        accessible.find((candidate) => candidate.name.toLowerCase() === ref.toLowerCase());
      if (!project) {
        throw new Error("目标工作区不存在或无权访问，请先向用户确认可用的工作区");
      }
      const prompt = input.prompt.trim();
      if (!prompt) {
        throw new Error("任务说明不能为空");
      }

      const runtime: AgentRuntime =
        input.runtime && isAgentRuntime(input.runtime) ? input.runtime : DEFAULT_AGENT_RUNTIME;
      const model = chooseCodingModel(runtime);
      if (runtime === "dsh" && !model) {
        throw new Error("DSH 引擎需要先在「设置 → 模型」中配置自定义模型");
      }

      const now = Date.now();
      const title = summarizeTitle(prompt, input.title);
      const thread: ThreadMeta = {
        id: crypto.randomUUID(),
        projectId: project.id,
        title,
        ...(model ? { model, modelProviderId: model.providerId } : { modelProviderId: DEFAULT_MODEL_PROVIDER_ID }),
        agentMode: "standard",
        permissionMode: "full",
        userId: input.userId,
        runtime,
        createdAt: now,
        updatedAt: now,
        archived: false,
      };
      store.upsertThread(thread);
      onThreadsChanged();

      const taskRef: BotDispatchedTaskRef = {
        threadId: thread.id,
        projectId: project.id,
        projectName: project.name,
        title: thread.title,
        link: `/thread/${encodeURIComponent(thread.id)}`,
        runtime,
        status: "running",
      };

      const conversationUserId = input.conversationUserId?.trim() || input.userId;

      const timer = setTimeout(() => {
        finishWatch(thread.id, "failed", "任务等待超时（30 分钟），可点击任务卡片查看最新进度");
      }, TASK_TIMEOUT_MS);
      timer.unref?.();

      const watch: ActiveWatch = {
        userId: input.userId,
        conversationUserId,
        taskRef,
        messages: [],
        bufferedEvents: [],
        ready: false,
        timer,
        subscribed: false,
        onTaskEvent: input.onTaskEvent,
      };
      watches.set(thread.id, watch);

      try {
        await manager.subscribe(thread.id, input.userId);
        watch.subscribed = true;
        await manager.sendMessage(thread.id, prompt, undefined, input.userId);
      } catch (error) {
        watches.delete(thread.id);
        clearTimeout(timer);
        if (watch.subscribed) manager.unsubscribe(thread.id);
        await manager.deleteThread(thread.id).catch(() => {});
        store.deleteThread(thread.id);
        onThreadsChanged();
        throw error;
      }

      const headline = `已向工作区「${taskRef.projectName}」提交新任务：**${taskRef.title}**`;
      const normalizedPrompt = prompt.replace(/\s+/g, " ").trim();
      const clippedPrompt =
        normalizedPrompt.length > 160 ? `${normalizedPrompt.slice(0, 160)}…` : normalizedPrompt;
      const content =
        clippedPrompt && clippedPrompt !== taskRef.title ? `${headline}\n\n${clippedPrompt}` : headline;
      const dispatchedMsg: BotMessage = {
        id: `bot_msg_${crypto.randomUUID()}`,
        userId: conversationUserId,
        role: "assistant",
        content,
        meta: {
          kind: "task_dispatched",
          tasks: [taskRef],
        },
        createdAt: Date.now(),
      };
      try {
        const saved = await targetBotStore.appendMessage(dispatchedMsg, { notifyLive: true });
        if (input.onTaskEvent) {
          await input.onTaskEvent({ kind: "task_dispatched", message: saved, task: taskRef });
        }
      } catch (error) {
        console.error(`[cca-bot] 写入 Coding Agent 派发消息失败 (${thread.id})`, error);
      }

      // 确认派发卡片落库后再放行并回放期间缓存的线程事件，确保 task_dispatched 永远先于 task_result
      watch.ready = true;
      const pending = watch.bufferedEvents.splice(0);
      for (const buffered of pending) {
        if (!watches.has(thread.id)) break;
        processWatchEvent(thread.id, watch, buffered);
      }

      return taskRef;
    },

    shutdown(): void {
      if (typeof removeSink === "function") removeSink();
      for (const [threadId, watch] of watches) {
        clearTimeout(watch.timer);
        if (watch.subscribed) manager.unsubscribe(threadId);
        watches.delete(threadId);
      }
    },
  };
}
