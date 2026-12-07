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

export interface BotMessage {
  id: string;
  userId: string;
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  modelLabel?: string;
  createdAt: number;
}

export interface BotStreamSnapshot {
  summary: string;
  compactedCount: number;
  lastCompactedAt: number | null;
  retentionHours: number;
  model: BotModelSelection | null;
  models: BotModelOption[];
  messages: BotMessage[];
}

export interface BotStreamInitEvent {
  userMessage: BotMessage;
  model: BotModelSelection;
  modelLabel: string;
  summary: string;
  compactedCount: number;
  lastCompactedAt: number | null;
  compactedNow: number;
}

export interface BotStreamDoneEvent {
  assistantMessage: BotMessage;
  aborted?: boolean;
}

export interface SendBotMessageCallbacks {
  onInit?: (event: BotStreamInitEvent) => void;
  onReasoning?: (delta: string) => void;
  onDelta: (delta: string) => void;
  onDone?: (event: BotStreamDoneEvent) => void;
}

function authHeader(): Record<string, string> {
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) throw new Error("未登录");
  return { Authorization: `Bearer ${token}` };
}

async function botJsonFetch<T>(
  path: string,
  options: { method?: "GET" | "PUT" | "DELETE"; body?: unknown; signal?: AbortSignal } = {},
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
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(data.error ?? `请求失败 (${res.status})`);
  return data as T;
}

export function fetchBotStream(signal?: AbortSignal): Promise<BotStreamSnapshot> {
  return botJsonFetch<BotStreamSnapshot>("/api/bot/stream", { signal });
}

export function updateBotModel(model: BotModelSelection): Promise<{ model: BotModelSelection | null }> {
  return botJsonFetch<{ model: BotModelSelection | null }>("/api/bot/model", {
    method: "PUT",
    body: model,
  });
}

export function clearBotMemory(): Promise<{
  summary: string;
  compactedCount: number;
  lastCompactedAt: number | null;
}> {
  return botJsonFetch("/api/bot/memory", { method: "DELETE" });
}

export function clearBotMessages(includeMemory = false): Promise<{
  summary: string;
  compactedCount: number;
  lastCompactedAt: number | null;
}> {
  const suffix = includeMemory ? "?includeMemory=1" : "";
  return botJsonFetch(`/api/bot/messages${suffix}`, { method: "DELETE" });
}

export async function sendBotMessage(
  input: { content: string; model?: BotModelSelection | null },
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
