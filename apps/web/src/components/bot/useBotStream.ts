import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  clearBotMemory,
  clearBotMessages,
  consolidateBotMemories,
  createBotCron,
  createBotMemory,
  deleteBotCron,
  deleteBotMemory,
  deleteBotMemoryEpisode,
  fetchBotMemories,
  fetchBotStream,
  restoreBotMemory,
  runBotCronNow,
  sendBotMessage,
  subscribeBotEvents,
  updateBotCron,
  updateBotMemory,
  updateBotMemorySettings,
  updateBotModel,
  updateBotPersona,
  type BotCronJob,
  type BotDispatchedTaskRef,
  type BotMemoryCategory,
  type BotMemoryEpisode,
  type BotMemoryItem,
  type BotMemoryStats,
  type BotMessage,
  type BotModelOption,
  type BotModelSelection,
  type BotPersonaConfig,
} from "../../lib/botClient";
import { DEFAULT_BOT_PERSONA } from "./BotPersonaPanel";
import {
  buildMessageRows,
  modelKey,
  parseModelKey,
  type BotDetailsView,
  type LiveToolActivity,
  type QueuedBotMessage,
} from "./botUtils";

export interface UseBotStreamOptions {
  username: string;
  detailsOpen: boolean;
  detailsView: BotDetailsView;
  onNeedModelConfig: () => void;
  onMemoryCleared: () => void;
  onMessagesCleared: () => void;
  onSendStarted: () => void;
  onStreamSettled: () => void;
}

export function useBotStream({
  username,
  detailsOpen,
  detailsView,
  onNeedModelConfig,
  onMemoryCleared,
  onMessagesCleared,
  onSendStarted,
  onStreamSettled,
}: UseBotStreamOptions) {
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [messages, setMessages] = useState<BotMessage[]>([]);
  const [summary, setSummary] = useState("");
  const [compactedCount, setCompactedCount] = useState(0);
  const [lastCompactedAt, setLastCompactedAt] = useState<number | null>(null);
  const [compactedUntilAt, setCompactedUntilAt] = useState<number | null>(null);
  const [retentionHours, setRetentionHours] = useState(48);
  const [models, setModels] = useState<BotModelOption[]>([]);
  const [selectedModel, setSelectedModel] = useState<BotModelSelection | null>(null);
  const [persona, setPersona] = useState<BotPersonaConfig>(DEFAULT_BOT_PERSONA);
  const [personaSaving, setPersonaSaving] = useState(false);
  const [personaError, setPersonaError] = useState("");
  const [crons, setCrons] = useState<BotCronJob[]>([]);
  const [memoryStats, setMemoryStats] = useState<BotMemoryStats>({
    activeCount: 0,
    pinnedCount: 0,
    episodeCount: 0,
    autoExtract: true,
  });
  const [memoryItems, setMemoryItems] = useState<BotMemoryItem[]>([]);
  const [memoryEpisodes, setMemoryEpisodes] = useState<BotMemoryEpisode[]>([]);
  const [memoriesLoading, setMemoriesLoading] = useState(false);
  const [consolidating, setConsolidating] = useState(false);
  const [consolidateNotice, setConsolidateNotice] = useState("");
  const [memoryError, setMemoryError] = useState("");
  const [archivedMemories, setArchivedMemories] = useState<BotMemoryItem[]>([]);
  const [memoryFlash, setMemoryFlash] = useState(false);

  const [cronBusy, setCronBusy] = useState(false);
  const [runningCronId, setRunningCronId] = useState<string | null>(null);
  const [cronError, setCronError] = useState("");

  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [streamingContent, setStreamingContent] = useState("");
  const [streamingReasoning, setStreamingReasoning] = useState("");
  const [liveTools, setLiveTools] = useState<LiveToolActivity[]>([]);
  const [liveTasks, setLiveTasks] = useState<BotDispatchedTaskRef[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedBotMessage[]>([]);
  const [clearing, setClearing] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const steerTextRef = useRef<string | null>(null);
  const memoryFlashTimerRef = useRef<number | null>(null);

  const flashMemoryUpdated = useCallback(() => {
    setMemoryFlash(true);
    if (memoryFlashTimerRef.current) {
      window.clearTimeout(memoryFlashTimerRef.current);
    }
    memoryFlashTimerRef.current = window.setTimeout(() => {
      memoryFlashTimerRef.current = null;
      setMemoryFlash(false);
    }, 3200);
  }, []);

  const loadMemories = useCallback(async (opts: { silent?: boolean } = {}) => {
    if (!opts.silent) setMemoriesLoading(true);
    setMemoryError("");
    try {
      const snap = await fetchBotMemories();
      setMemoryItems(snap.memories);
      setArchivedMemories(snap.archivedMemories ?? []);
      setMemoryEpisodes(snap.episodes);
      setMemoryStats(snap.stats);
      setSummary(snap.legacySummary ?? "");
    } catch (err) {
      setMemoryError(err instanceof Error ? err.message : "加载记忆列表失败");
    } finally {
      setMemoriesLoading(false);
    }
  }, []);

  const loadStream = useCallback(async (opts: { silent?: boolean } = {}) => {
    if (opts.silent) setRefreshing(true);
    else setLoading(true);
    setError("");
    try {
      const snapshot = await fetchBotStream();
      setMessages(snapshot.messages);
      setSummary(snapshot.summary);
      setCompactedCount(snapshot.compactedCount);
      setLastCompactedAt(snapshot.lastCompactedAt);
      setCompactedUntilAt(snapshot.compactedUntilAt ?? null);
      setRetentionHours(snapshot.retentionHours);
      setModels(snapshot.models);
      setSelectedModel(snapshot.model);
      if (snapshot.persona) {
        setPersona(snapshot.persona);
      }
      setCrons(snapshot.crons ?? []);
      if (snapshot.memoryStats) {
        setMemoryStats(snapshot.memoryStats);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载个人助手失败");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadStream();
    const unsubscribe = subscribeBotEvents({
      onMessageAppended: (message) => {
        setMessages((prev) =>
          prev.some((item) => item.id === message.id) ? prev : [...prev, message],
        );
      },
      onCronsChanged: (nextCrons) => {
        setCrons(nextCrons);
      },
      onMemoryUpdated: () => {
        flashMemoryUpdated();
        void loadMemories({ silent: true });
      },
    });
    return () => {
      unsubscribe();
      abortRef.current?.abort();
      if (memoryFlashTimerRef.current) {
        window.clearTimeout(memoryFlashTimerRef.current);
      }
    };
  }, [loadStream, loadMemories, flashMemoryUpdated]);

  useEffect(() => {
    if (detailsOpen && detailsView === "memory") {
      void loadMemories();
    }
  }, [detailsOpen, detailsView, loadMemories]);

  const handleModelChange = useCallback(async (value: string) => {
    const next = parseModelKey(value);
    if (!next) return;
    setSelectedModel(next);
    setError("");
    try {
      await updateBotModel(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "切换模型失败");
    }
  }, []);

  const handleSavePersona = useCallback(
    async (next: BotPersonaConfig) => {
      if (personaSaving) return;
      setPersonaSaving(true);
      setPersonaError("");
      try {
        const res = await updateBotPersona(next);
        setPersona(res.persona);
      } catch (err) {
        setPersonaError(err instanceof Error ? err.message : "保存说话风格失败");
        throw err;
      } finally {
        setPersonaSaving(false);
      }
    },
    [personaSaving],
  );

  const handleStop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const handleSend = useCallback(
    async (rawText?: string, opts?: { steer?: boolean }) => {
      const text = (rawText ?? input).trim();
      if (!text) return;
      if (models.length === 0) {
        setError("尚未配置可用的模型，请先在「设置 → 模型」中添加模型");
        onNeedModelConfig();
        return;
      }

      // 回复进行中允许像微信一样连发：默认自动排入队列，也可一键「插话」打断重答
      if (streaming && !opts?.steer) {
        setQueuedMessages((prev) => [
          ...prev,
          { id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, text },
        ]);
        if (rawText === undefined) setInput("");
        return;
      }

      if (streaming && opts?.steer) {
        steerTextRef.current = text;
        if (rawText === undefined) setInput("");
        abortRef.current?.abort();
        return;
      }

      setError("");
      if (rawText === undefined) setInput("");
      setStreaming(true);
      setStreamingContent("");
      setStreamingReasoning("");
      setLiveTools([]);
      setLiveTasks([]);
      onSendStarted();

      const optimisticId = `pending-${Date.now()}`;
      const optimisticUserMsg: BotMessage = {
        id: optimisticId,
        userId: username,
        role: "user",
        content: text,
        createdAt: Date.now(),
      };
      setMessages((prev) => [...prev, optimisticUserMsg]);

      const controller = new AbortController();
      abortRef.current = controller;
      let receivedDone = false;
      let userMsgPersisted = false;

      try {
        await sendBotMessage(
          { content: text, model: selectedModel, steer: opts?.steer },
          {
            onInit: (init) => {
              userMsgPersisted = true;
              setSelectedModel(init.model);
              setSummary(init.summary);
              setCompactedCount(init.compactedCount);
              setLastCompactedAt(init.lastCompactedAt);
              if (init.compactedUntilAt !== undefined) {
                setCompactedUntilAt(init.compactedUntilAt ?? null);
              }
              if (init.memoryStats) setMemoryStats(init.memoryStats);
              if (init.compactedNow > 0) flashMemoryUpdated();
              setMessages((prev) =>
                prev.map((item) => (item.id === optimisticId ? init.userMessage : item)),
              );
            },
            onReasoning: (delta) => {
              setStreamingReasoning((prev) => prev + delta);
            },
            onDelta: (delta) => {
              setStreamingContent((prev) => prev + delta);
            },
            onMessageCommit: ({ message }) => {
              setMessages((prev) =>
                prev.some((item) => item.id === message.id)
                  ? prev.map((item) => (item.id === message.id ? message : item))
                  : [...prev, message],
              );
              setStreamingContent("");
            },
            onToolStart: (ev) => {
              setLiveTools((prev) => [
                ...prev,
                {
                  callId: ev.callId,
                  name: ev.name,
                  label: ev.label,
                  activity: ev.activity,
                  status: "running",
                },
              ]);
            },
            onToolEnd: (ev) => {
              setLiveTools((prev) =>
                prev.map((item) =>
                  item.callId === ev.callId
                    ? {
                        ...item,
                        status: ev.ok ? "done" : "error",
                        summary: ev.summary,
                      }
                    : item,
                ),
              );
              if (ev.dispatchedTask) {
                setLiveTasks((prev) => [...prev, ev.dispatchedTask!]);
              }
            },
            onDone: (done) => {
              receivedDone = true;
              const incoming =
                done.assistantMessages && done.assistantMessages.length > 0
                  ? done.assistantMessages
                  : [done.assistantMessage];
              setMessages((prev) => {
                const next = [...prev];
                for (const msg of incoming) {
                  const idx = next.findIndex((item) => item.id === msg.id);
                  if (idx >= 0) next[idx] = msg;
                  else next.push(msg);
                }
                return next;
              });
              if (done.memoryStats) setMemoryStats(done.memoryStats);
              if (done.memoryUpdated) {
                flashMemoryUpdated();
                void loadMemories({ silent: true });
              }
              setStreamingContent("");
              setStreamingReasoning("");
              setLiveTools([]);
              setLiveTasks([]);
            },
          },
          controller.signal,
        );
      } catch (err) {
        const isAbort =
          controller.signal.aborted || (err instanceof Error && err.name === "AbortError");
        if (isAbort) {
          if (userMsgPersisted) {
            void loadStream({ silent: true });
          }
        } else {
          if (!userMsgPersisted) {
            setMessages((prev) => prev.filter((item) => item.id !== optimisticId));
            if (rawText === undefined) setInput(text);
          }
          setError(err instanceof Error ? err.message : "发送失败");
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        setStreaming(false);
        if (!receivedDone) {
          setStreamingContent("");
          setStreamingReasoning("");
          setLiveTools([]);
          setLiveTasks([]);
        }
        onStreamSettled();
      }
    },
    [
      flashMemoryUpdated,
      input,
      loadMemories,
      loadStream,
      models.length,
      onNeedModelConfig,
      onSendStarted,
      onStreamSettled,
      selectedModel,
      streaming,
      username,
    ],
  );

  // 流式结束后自动衔接「插话」或「待发送队列」里的消息
  useEffect(() => {
    if (streaming) return;
    const pendingSteer = steerTextRef.current;
    if (pendingSteer) {
      steerTextRef.current = null;
      void handleSend(pendingSteer, { steer: true });
      return;
    }
    if (queuedMessages.length > 0) {
      const combined = queuedMessages.map((q) => q.text).join("\n");
      setQueuedMessages([]);
      void handleSend(combined);
    }
  }, [streaming, queuedMessages, handleSend]);

  const handleSteerQueued = useCallback(
    (itemId?: string) => {
      if (itemId) {
        const target = queuedMessages.find((q) => q.id === itemId);
        if (!target) return;
        setQueuedMessages((prev) => prev.filter((q) => q.id !== itemId));
        void handleSend(target.text, { steer: true });
        return;
      }
      if (queuedMessages.length > 0) {
        const combined = queuedMessages.map((q) => q.text).join("\n");
        setQueuedMessages([]);
        void handleSend(combined, { steer: true });
      }
    },
    [queuedMessages, handleSend],
  );

  const handleRemoveQueued = useCallback((itemId: string) => {
    setQueuedMessages((prev) => prev.filter((item) => item.id !== itemId));
  }, []);

  const handleClear = useCallback(
    async (kind: "messages" | "memory") => {
      if (clearing) return false;
      setClearing(true);
      setError("");
      try {
        if (kind === "memory") {
          const res = await clearBotMemory();
          setSummary(res.summary);
          setCompactedCount(res.compactedCount);
          setLastCompactedAt(res.lastCompactedAt);
          setCompactedUntilAt(res.compactedUntilAt ?? null);
          setMemoryItems([]);
          setArchivedMemories([]);
          setMemoryEpisodes([]);
          if (res.memoryStats) {
            setMemoryStats(res.memoryStats);
          } else {
            setMemoryStats((prev) => ({
              ...prev,
              activeCount: 0,
              pinnedCount: 0,
              episodeCount: 0,
            }));
          }
          onMemoryCleared();
        } else {
          const res = await clearBotMessages(false);
          setMessages([]);
          setQueuedMessages([]);
          setSummary(res.summary);
          setCompactedCount(res.compactedCount);
          setLastCompactedAt(res.lastCompactedAt);
          setCompactedUntilAt(res.compactedUntilAt ?? null);
          onMessagesCleared();
        }
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : "清理失败");
        return false;
      } finally {
        setClearing(false);
      }
    },
    [clearing, onMemoryCleared, onMessagesCleared],
  );

  const handleCreateCron = useCallback(
    async (inputCron: { name: string; cronExpr: string; prompt: string }) => {
      if (cronBusy) return false;
      setCronBusy(true);
      setCronError("");
      try {
        const { job } = await createBotCron({
          ...inputCron,
          enabled: true,
        });
        setCrons((prev) => [job, ...prev.filter((item) => item.id !== job.id)]);
        return true;
      } catch (err) {
        setCronError(err instanceof Error ? err.message : "创建定时任务失败");
        return false;
      } finally {
        setCronBusy(false);
      }
    },
    [cronBusy],
  );

  const handleToggleCron = useCallback(async (job: BotCronJob) => {
    setCronError("");
    try {
      const { job: updated } = await updateBotCron(job.id, { enabled: !job.enabled });
      setCrons((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    } catch (err) {
      setCronError(err instanceof Error ? err.message : "更新定时任务失败");
    }
  }, []);

  const handleDeleteCron = useCallback(async (jobId: string) => {
    setCronError("");
    try {
      await deleteBotCron(jobId);
      setCrons((prev) => prev.filter((item) => item.id !== jobId));
    } catch (err) {
      setCronError(err instanceof Error ? err.message : "删除定时任务失败");
    }
  }, []);

  const handleRunCronNow = useCallback(
    async (jobId: string) => {
      if (runningCronId) return;
      setRunningCronId(jobId);
      setCronError("");
      try {
        const { job: updated } = await runBotCronNow(jobId);
        setCrons((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      } catch (err) {
        setCronError(err instanceof Error ? err.message : "立即运行失败");
      } finally {
        setRunningCronId(null);
      }
    },
    [runningCronId],
  );

  const handleConsolidateMemories = useCallback(async () => {
    if (consolidating) return;
    setConsolidating(true);
    setMemoryError("");
    setConsolidateNotice("");
    try {
      const res = await consolidateBotMemories();
      setMemoryStats(res.stats);
      if (typeof res.compactedCount === "number") setCompactedCount(res.compactedCount);
      if (res.lastCompactedAt !== undefined) setLastCompactedAt(res.lastCompactedAt ?? null);
      if (res.compactedUntilAt !== undefined) setCompactedUntilAt(res.compactedUntilAt ?? null);
      const { added, updated, invalidated, processedMessages, error: cErr } = res.consolidation;
      if (cErr) {
        setMemoryError(`整理失败：${cErr}`);
      } else {
        const parts: string[] = [];
        if (added > 0) parts.push(`新增 ${added} 条`);
        if (updated > 0) parts.push(`更新 ${updated} 条`);
        if (invalidated > 0) parts.push(`归档 ${invalidated} 条`);
        if (res.compaction.compactedCount > 0) {
          parts.push(`归档 ${res.compaction.compactedCount} 条 48h 历史消息`);
        }
        setConsolidateNotice(
          parts.length > 0
            ? `整理完成：${parts.join("，")}`
            : processedMessages > 0
              ? `已检查 ${processedMessages} 条近期消息，暂无需新增记忆`
              : "近期消息均已整理完毕",
        );
      }
      await loadMemories({ silent: true });
    } catch (err) {
      setMemoryError(err instanceof Error ? err.message : "整理记忆失败");
    } finally {
      setConsolidating(false);
    }
  }, [consolidating, loadMemories]);

  const handleToggleAutoExtract = useCallback(async (next: boolean) => {
    setMemoryError("");
    setMemoryStats((prev) => ({ ...prev, autoExtract: next }));
    try {
      const res = await updateBotMemorySettings(next);
      setMemoryStats(res.stats);
    } catch (err) {
      setMemoryStats((prev) => ({ ...prev, autoExtract: !next }));
      setMemoryError(err instanceof Error ? err.message : "更新设置失败");
    }
  }, []);

  const handleCreateMemoryItem = useCallback(
    async (inputItem: {
      content: string;
      category: BotMemoryCategory;
      scopeProjectId?: string | null;
      tags?: string[];
      pinned?: boolean;
      expiresDate?: string | null;
    }) => {
      setMemoryError("");
      try {
        const res = await createBotMemory(inputItem);
        setMemoryItems((prev) => [res.memory, ...prev.filter((m) => m.id !== res.memory.id)]);
        setMemoryStats(res.stats);
      } catch (err) {
        setMemoryError(err instanceof Error ? err.message : "添加记忆失败");
        throw err;
      }
    },
    [],
  );

  const handleUpdateMemoryItem = useCallback(
    async (
      id: string,
      patch: {
        content?: string;
        category?: BotMemoryCategory;
        scopeProjectId?: string | null;
        clearScopeProject?: boolean;
        tags?: string[];
        pinned?: boolean;
        expiresDate?: string | null;
        clearExpiresAt?: boolean;
      },
    ) => {
      setMemoryError("");
      try {
        const res = await updateBotMemory(id, patch);
        setMemoryItems((prev) => prev.map((m) => (m.id === res.memory.id ? res.memory : m)));
        setMemoryStats(res.stats);
      } catch (err) {
        setMemoryError(err instanceof Error ? err.message : "更新记忆失败");
        throw err;
      }
    },
    [],
  );

  const handleDeleteMemoryItem = useCallback(
    async (id: string) => {
      setMemoryError("");
      try {
        await deleteBotMemory(id);
        setMemoryItems((prev) => prev.filter((m) => m.id !== id));
        await loadMemories({ silent: true });
      } catch (err) {
        setMemoryError(err instanceof Error ? err.message : "删除记忆失败");
      }
    },
    [loadMemories],
  );

  const handleRestoreMemoryItem = useCallback(
    async (id: string) => {
      setMemoryError("");
      try {
        const res = await restoreBotMemory(id);
        setArchivedMemories((prev) => prev.filter((m) => m.id !== id));
        setMemoryItems((prev) => [res.memory, ...prev.filter((m) => m.id !== res.memory.id)]);
        setMemoryStats(res.stats);
        await loadMemories({ silent: true });
      } catch (err) {
        setMemoryError(err instanceof Error ? err.message : "恢复记忆失败");
      }
    },
    [loadMemories],
  );

  const handleDeleteMemoryEpisode = useCallback(
    async (id: string) => {
      setMemoryError("");
      try {
        await deleteBotMemoryEpisode(id);
        setMemoryEpisodes((prev) => prev.filter((ep) => ep.id !== id));
        await loadMemories({ silent: true });
      } catch (err) {
        setMemoryError(err instanceof Error ? err.message : "删除归档失败");
      }
    },
    [loadMemories],
  );

  const selectedModelOption = useMemo(
    () =>
      models.find(
        (m) =>
          selectedModel &&
          m.providerId === selectedModel.providerId &&
          m.modelId === selectedModel.modelId,
      ) ?? null,
    [models, selectedModel],
  );

  const currentModelValue = modelKey(selectedModel);
  const hasMemory =
    memoryStats.activeCount > 0 || memoryStats.episodeCount > 0 || Boolean(summary.trim());
  const hasStructuredMemory = memoryStats.activeCount > 0 || memoryStats.episodeCount > 0;
  const activeCronCount = crons.filter((c) => c.enabled).length;

  const compactedBoundaryIndex = useMemo(() => {
    if (compactedUntilAt == null || messages.length === 0) return -1;
    let lastIdx = -1;
    for (let i = 0; i < messages.length; i += 1) {
      if (messages[i]!.createdAt <= compactedUntilAt) {
        lastIdx = i;
      } else {
        break;
      }
    }
    return lastIdx;
  }, [messages, compactedUntilAt]);

  const showTopCompactedDivider =
    compactedBoundaryIndex === -1 && compactedCount > 0 && messages.length > 0;

  const { dispatchedCardThreadIds, latestTaskStatusByThreadId } = useMemo(() => {
    const dispatchedIds = new Set<string>();
    const statusMap = new Map<string, BotDispatchedTaskRef["status"]>();
    for (const msg of messages) {
      const tasks = msg.meta?.tasks;
      if (!tasks || tasks.length === 0) continue;
      if (msg.meta?.kind === "task_dispatched") {
        for (const t of tasks) {
          dispatchedIds.add(t.threadId);
          if (!statusMap.has(t.threadId)) statusMap.set(t.threadId, t.status);
        }
      } else if (msg.meta?.kind === "task_result") {
        for (const t of tasks) {
          statusMap.set(t.threadId, t.status);
        }
      }
    }
    return {
      dispatchedCardThreadIds: dispatchedIds,
      latestTaskStatusByThreadId: statusMap,
    };
  }, [messages]);

  const pendingLiveTasks = useMemo(
    () => liveTasks.filter((task) => !dispatchedCardThreadIds.has(task.threadId)),
    [liveTasks, dispatchedCardThreadIds],
  );

  const lastMessageIsNormalAssistant = useMemo(() => {
    const last = messages.at(-1);
    if (!last || last.role !== "assistant") return false;
    const kind = last.meta?.kind;
    return kind !== "cron" && kind !== "task_dispatched" && kind !== "task_result";
  }, [messages]);

  const messageRows = useMemo(
    () => buildMessageRows(messages, compactedBoundaryIndex),
    [messages, compactedBoundaryIndex],
  );

  return {
    loading,
    refreshing,
    error,
    setError,
    messages,
    messageRows,
    summary,
    compactedCount,
    lastCompactedAt,
    retentionHours,
    models,
    selectedModelOption,
    currentModelValue,
    persona,
    personaSaving,
    personaError,
    setPersonaError,
    crons,
    activeCronCount,
    cronBusy,
    runningCronId,
    cronError,
    memoryStats,
    memoryItems,
    archivedMemories,
    memoryEpisodes,
    memoriesLoading,
    consolidating,
    consolidateNotice,
    memoryError,
    memoryFlash,
    hasMemory,
    hasStructuredMemory,
    showTopCompactedDivider,
    dispatchedCardThreadIds,
    latestTaskStatusByThreadId,
    pendingLiveTasks,
    lastMessageIsNormalAssistant,
    input,
    setInput,
    streaming,
    streamingContent,
    streamingReasoning,
    liveTools,
    queuedMessages,
    clearing,
    loadStream,
    handleModelChange,
    handleSavePersona,
    handleStop,
    handleSend,
    handleSteerQueued,
    handleRemoveQueued,
    handleClear,
    handleCreateCron,
    handleToggleCron,
    handleDeleteCron,
    handleRunCronNow,
    handleConsolidateMemories,
    handleToggleAutoExtract,
    handleCreateMemoryItem,
    handleUpdateMemoryItem,
    handleDeleteMemoryItem,
    handleRestoreMemoryItem,
    handleDeleteMemoryEpisode,
  };
}
