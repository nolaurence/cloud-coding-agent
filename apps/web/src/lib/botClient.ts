import type { Mem0Config, Mem0Mode } from "@cca/protocol";

const TOKEN_KEY = "cca-token";

export interface BotModelSelection {
  providerId: string;
  modelId: string;
}

export interface BotModelOption {
  providerId: string;
  providerName: string;
  modelId: string;
  label: string;
}

export interface BotDispatchedTaskRef {
  threadId: string;
  projectId: string;
  projectName: string;
  title: string;
  link: string;
  runtime: string;
  status: "running" | "completed" | "failed";
}

export interface BotToolTrace {
  name: string;
  label: string;
  summary: string;
  ok: boolean;
}

export type BotPersonaPreset = "grok" | "concise" | "sharp" | "custom";

export interface BotPersonaConfig {
  preset: BotPersonaPreset;
  customPrompt: string;
  multiBubble: boolean;
}

export interface BotQuickReply {
  label: string;
  value: string;
  description?: string;
}

export interface BotMessageMeta {
  kind?: "chat" | "cron" | "task_dispatched" | "task_result";
  turnId?: string;
  bubbleIndex?: number;
  cron?: {
    jobId: string;
    jobName: string;
  };
  tasks?: BotDispatchedTaskRef[];
  tools?: BotToolTrace[];
  choices?: BotQuickReply[];
}

export interface BotMessage {
  id: string;
  userId: string;
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  modelLabel?: string;
  meta?: BotMessageMeta;
  createdAt: number;
}

export interface BotCronJob {
  id: string;
  userId: string;
  name: string;
  cronExpr: string;
  prompt: string;
  enabled: boolean;
  lastRunAt: number | null;
  lastStatus: "ok" | "error" | null;
  lastError: string | null;
  nextRunAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type BotMemoryCategory = "profile" | "preference" | "project" | "fact" | "task";
export type BotMemorySource = "explicit" | "extracted" | "compaction" | "manual" | "mem0";
export type BotMemoryStatus = "active" | "superseded" | "archived";

export interface BotMemoryItem {
  id: string;
  userId: string;
  category: BotMemoryCategory;
  scopeProjectId?: string | null;
  scopeProjectName?: string | null;
  content: string;
  tags: string[];
  source: BotMemorySource;
  importance: number;
  pinned: boolean;
  status: BotMemoryStatus;
  supersededBy?: string | null;
  expiresAt?: number | null;
  accessCount: number;
  lastAccessedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface BotMemoryEpisode {
  id: string;
  userId: string;
  periodStart: number;
  periodEnd: number;
  title: string;
  summary: string;
  messageCount: number;
  relatedProjectIds: string[];
  relatedThreadIds: string[];
  createdAt: number;
}

export interface BotMem0Status {
  enabled: boolean;
  mode: Mem0Mode;
  configured: boolean;
  fromEnv: boolean;
  memoryCount?: number;
  error?: string;
}

export interface BotMem0TestResult {
  ok: boolean;
  mode: Mem0Mode;
  baseUrl: string;
  latencyMs: number;
  memoryCount?: number;
  message: string;
}

export interface BotMemoryStats {
  activeCount: number;
  pinnedCount: number;
  episodeCount: number;
  autoExtract: boolean;
  mem0?: BotMem0Status;
}

export interface BotMemoriesSnapshot {
  memories: BotMemoryItem[];
  archivedMemories?: BotMemoryItem[];
  episodes: BotMemoryEpisode[];
  stats: BotMemoryStats;
  legacySummary: string;
}

export interface BotConsolidateResponse {
  compaction: {
    compactedCount: number;
    episode?: BotMemoryEpisode | null;
    usedFallback: boolean;
  };
  consolidation: {
    processedMessages: number;
    added: number;
    updated: number;
    invalidated: number;
    noop: number;
    error?: string | null;
  };
  compactedCount?: number;
  lastCompactedAt?: number | null;
  compactedUntilAt?: number | null;
  stats: BotMemoryStats;
}

export interface BotStreamSnapshot {
  summary: string;
  compactedCount: number;
  lastCompactedAt: number | null;
  compactedUntilAt?: number | null;
  retentionHours: number;
  model: BotModelSelection | null;
  persona?: BotPersonaConfig;
  models: BotModelOption[];
  messages: BotMessage[];
  crons: BotCronJob[];
  memoryStats?: BotMemoryStats;
}

export interface BotStreamInitEvent {
  userMessage: BotMessage;
  model: BotModelSelection;
  modelLabel: string;
  summary: string;
  compactedCount: number;
  lastCompactedAt: number | null;
  compactedUntilAt?: number | null;
  compactedNow: number;
  memoryStats?: BotMemoryStats;
}

export interface BotStreamToolStartEvent {
  callId: string;
  name: string;
  label: string;
  activity?: string;
}

export interface BotStreamToolEndEvent {
  callId: string;
  name: string;
  label: string;
  ok: boolean;
  summary: string;
  dispatchedTask?: BotDispatchedTaskRef;
}

export interface BotStreamMessageCommitEvent {
  message: BotMessage;
}

export interface BotStreamDoneEvent {
  assistantMessage: BotMessage;
  assistantMessages?: BotMessage[];
  aborted?: boolean;
  memoryUpdated?: boolean;
  memoryStats?: BotMemoryStats;
}

export interface SendBotMessageCallbacks {
  onInit?: (event: BotStreamInitEvent) => void;
  onReasoning?: (delta: string) => void;
  onDelta: (delta: string) => void;
  onMessageCommit?: (event: BotStreamMessageCommitEvent) => void;
  onToolStart?: (event: BotStreamToolStartEvent) => void;
  onToolEnd?: (event: BotStreamToolEndEvent) => void;
  onDone?: (event: BotStreamDoneEvent) => void;
}

function getToken(): string {
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) throw new Error("未登录");
  return token;
}

function authHeader(): Record<string, string> {
  return { Authorization: `Bearer ${getToken()}` };
}

async function botJsonFetch<T>(
  path: string,
  options: {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    body?: unknown;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const res = await fetch(path, {
    method: options.method ?? "GET",
    headers: {
      ...authHeader(),
      ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    signal: options.signal,
  });
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(data.error ?? `请求失败 (${res.status})`);
  return data as T;
}

export function fetchBotStream(signal?: AbortSignal): Promise<BotStreamSnapshot> {
  return botJsonFetch<BotStreamSnapshot>("/api/bot/stream", { signal });
}

export function updateBotModel(
  model: BotModelSelection,
): Promise<{ model: BotModelSelection | null }> {
  return botJsonFetch<{ model: BotModelSelection | null }>("/api/bot/model", {
    method: "PUT",
    body: model,
  });
}

export function updateBotPersona(
  persona: BotPersonaConfig,
): Promise<{ persona: BotPersonaConfig }> {
  return botJsonFetch<{ persona: BotPersonaConfig }>("/api/bot/persona", {
    method: "PUT",
    body: persona,
  });
}

export function clearBotMemory(): Promise<{
  summary: string;
  compactedCount: number;
  lastCompactedAt: number | null;
  compactedUntilAt?: number | null;
  memoryStats?: BotMemoryStats;
}> {
  return botJsonFetch("/api/bot/memory", { method: "DELETE" });
}

export function fetchBotMemories(params?: {
  category?: string;
  status?: string;
  projectId?: string;
  q?: string;
  includeExpired?: boolean;
}): Promise<BotMemoriesSnapshot> {
  const qs = new URLSearchParams();
  if (params?.category) qs.set("category", params.category);
  if (params?.status) qs.set("status", params.status);
  if (params?.projectId) qs.set("projectId", params.projectId);
  if (params?.q) qs.set("q", params.q);
  if (params?.includeExpired) qs.set("includeExpired", "true");
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return botJsonFetch<BotMemoriesSnapshot>(`/api/bot/memories${suffix}`);
}

export function createBotMemory(input: {
  content: string;
  category: BotMemoryCategory;
  scopeProjectId?: string | null;
  tags?: string[];
  importance?: number;
  pinned?: boolean;
  expiresDate?: string | null;
}): Promise<{ memory: BotMemoryItem; stats: BotMemoryStats }> {
  return botJsonFetch("/api/bot/memories", {
    method: "POST",
    body: input,
  });
}

export function updateBotMemory(
  id: string,
  patch: {
    content?: string;
    category?: BotMemoryCategory;
    scopeProjectId?: string | null;
    clearScopeProject?: boolean;
    tags?: string[];
    importance?: number;
    pinned?: boolean;
    status?: BotMemoryStatus;
    expiresDate?: string | null;
    clearExpiresAt?: boolean;
  },
): Promise<{ memory: BotMemoryItem; stats: BotMemoryStats }> {
  return botJsonFetch(`/api/bot/memories/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: patch,
  });
}

export function deleteBotMemory(id: string, hard = false): Promise<void> {
  const suffix = hard ? "?hard=1" : "";
  return botJsonFetch<void>(`/api/bot/memories/${encodeURIComponent(id)}${suffix}`, {
    method: "DELETE",
  });
}

export function restoreBotMemory(
  id: string,
): Promise<{ memory: BotMemoryItem; stats: BotMemoryStats }> {
  return botJsonFetch(`/api/bot/memories/${encodeURIComponent(id)}/restore`, {
    method: "POST",
  });
}

export function deleteBotMemoryEpisode(id: string): Promise<void> {
  return botJsonFetch<void>(`/api/bot/memories/episodes/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function consolidateBotMemories(): Promise<BotConsolidateResponse> {
  return botJsonFetch<BotConsolidateResponse>("/api/bot/memories/consolidate", {
    method: "POST",
  });
}

export function updateBotMemorySettings(autoExtract: boolean): Promise<{
  autoExtract: boolean;
  stats: BotMemoryStats;
}> {
  return botJsonFetch("/api/bot/memory/settings", {
    method: "PUT",
    body: { autoExtract },
  });
}

export function testBotMem0Connection(config?: Mem0Config): Promise<BotMem0TestResult> {
  return botJsonFetch<BotMem0TestResult>("/api/bot/memory/mem0/test", {
    method: "POST",
    ...(config ? { body: config } : {}),
  });
}

export function clearBotMessages(includeMemory = false): Promise<{
  summary: string;
  compactedCount: number;
  lastCompactedAt: number | null;
  compactedUntilAt?: number | null;
}> {
  const suffix = includeMemory ? "?includeMemory=1" : "";
  return botJsonFetch(`/api/bot/messages${suffix}`, { method: "DELETE" });
}

export function createBotCron(input: {
  name: string;
  cronExpr: string;
  prompt: string;
  enabled?: boolean;
}): Promise<{ job: BotCronJob }> {
  return botJsonFetch<{ job: BotCronJob }>("/api/bot/crons", {
    method: "POST",
    body: input,
  });
}

export function updateBotCron(
  id: string,
  patch: { name?: string; cronExpr?: string; prompt?: string; enabled?: boolean },
): Promise<{ job: BotCronJob }> {
  return botJsonFetch<{ job: BotCronJob }>(`/api/bot/crons/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: patch,
  });
}

export function deleteBotCron(id: string): Promise<void> {
  return botJsonFetch<void>(`/api/bot/crons/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function runBotCronNow(id: string): Promise<{ job: BotCronJob }> {
  return botJsonFetch<{ job: BotCronJob }>(`/api/bot/crons/${encodeURIComponent(id)}/run`, {
    method: "POST",
  });
}

export function subscribeBotEvents(handlers: {
  onMessageAppended?: (message: BotMessage) => void;
  onCronsChanged?: (crons: BotCronJob[]) => void;
  onMemoryUpdated?: () => void;
}): () => void {
  let token: string;
  try {
    token = getToken();
  } catch {
    return () => {};
  }

  const es = new EventSource(`/api/bot/events?token=${encodeURIComponent(token)}`);
  const handleMessage = (event: MessageEvent<string>) => {
    try {
      const payload = JSON.parse(event.data) as { message?: BotMessage };
      if (payload.message) handlers.onMessageAppended?.(payload.message);
    } catch {
      // ignore malformed event
    }
  };
  const handleCrons = (event: MessageEvent<string>) => {
    try {
      const payload = JSON.parse(event.data) as { crons?: BotCronJob[] };
      if (Array.isArray(payload.crons)) handlers.onCronsChanged?.(payload.crons);
    } catch {
      // ignore malformed event
    }
  };
  const handleMemoryUpdated = () => {
    handlers.onMemoryUpdated?.();
  };

  es.addEventListener("message_appended", handleMessage);
  es.addEventListener("crons_changed", handleCrons);
  es.addEventListener("memory_updated", handleMemoryUpdated);

  return () => {
    es.removeEventListener("message_appended", handleMessage);
    es.removeEventListener("crons_changed", handleCrons);
    es.removeEventListener("memory_updated", handleMemoryUpdated);
    es.close();
  };
}

export async function sendBotMessage(
  input: { content: string; model?: BotModelSelection | null; steer?: boolean },
  callbacks: SendBotMessageCallbacks,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch("/api/bot/messages", {
    method: "POST",
    headers: {
      ...authHeader(),
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify({
      content: input.content,
      ...(input.model ? { model: input.model } : {}),
      ...(input.steer ? { steer: true } : {}),
    }),
    signal,
  });

  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error ?? `发送失败 (${res.status})`);
  }
  if (!res.body) throw new Error("服务端未返回流式响应");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let streamError: string | null = null;

  const dispatchBlock = (rawBlock: string) => {
    if (!rawBlock.trim()) return;
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of rawBlock.split("\n")) {
      const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (!clean || clean.startsWith(":")) continue;
      if (clean.startsWith("event:")) {
        eventName = clean.slice(6).trim() || "message";
      } else if (clean.startsWith("data:")) {
        const value = clean.slice(5);
        dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
      }
    }
    if (dataLines.length === 0) return;

    let payload: unknown;
    try {
      payload = JSON.parse(dataLines.join("\n"));
    } catch {
      return;
    }

    if (eventName === "init") {
      callbacks.onInit?.(payload as BotStreamInitEvent);
    } else if (eventName === "reasoning") {
      const delta = (payload as { delta?: string }).delta;
      if (typeof delta === "string" && delta) callbacks.onReasoning?.(delta);
    } else if (eventName === "delta") {
      const delta = (payload as { delta?: string }).delta;
      if (typeof delta === "string" && delta) callbacks.onDelta(delta);
    } else if (eventName === "message_commit") {
      callbacks.onMessageCommit?.(payload as BotStreamMessageCommitEvent);
    } else if (eventName === "tool_start") {
      callbacks.onToolStart?.(payload as BotStreamToolStartEvent);
    } else if (eventName === "tool_end") {
      callbacks.onToolEnd?.(payload as BotStreamToolEndEvent);
    } else if (eventName === "done") {
      callbacks.onDone?.(payload as BotStreamDoneEvent);
    } else if (eventName === "error") {
      const message = (payload as { error?: string }).error;
      streamError = typeof message === "string" && message ? message : "生成回复失败";
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let idx = buffer.indexOf("\n\n");
      while (idx !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        dispatchBlock(block);
        idx = buffer.indexOf("\n\n");
      }
    }
    buffer += decoder.decode().replace(/\r\n/g, "\n");
    if (buffer.trim()) dispatchBlock(buffer);
  } finally {
    reader.releaseLock();
  }

  if (streamError) throw new Error(streamError);
}
