import type { BotMemoryStats, BotMessage } from "./botClient";

const TOKEN_KEY = "cca-token";

export type QqChatKind = "private" | "group" | "channel";

export interface QqBotThread {
  id: string;
  connectorId: string;
  connectorName: string;
  chatKind: QqChatKind;
  peerId: string;
  title: string;
  ownerId: string;
  lastSenderId?: string | null;
  lastMessagePreview?: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
  running: boolean;
}

export interface QqConnectorSummary {
  id: string;
  name: string;
  enabled: boolean;
  preRelease?: boolean;
}

export interface QqThreadsSnapshot {
  threads: QqBotThread[];
  runningThreadIds: string[];
  connectors: QqConnectorSummary[];
}

export interface QqThreadDetail {
  thread: QqBotThread;
  messages: BotMessage[];
  memoryStats?: BotMemoryStats;
}

export interface QqLiveToolEvent {
  threadId: string;
  callId: string;
  name: string;
  label: string;
  activity?: string;
  ok?: boolean;
  summary?: string;
}

function getToken(): string {
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) throw new Error("未登录");
  return token;
}

function authHeader(): Record<string, string> {
  return { Authorization: `Bearer ${getToken()}` };
}

async function qqJsonFetch<T>(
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

export function fetchQqThreads(
  params?: { kind?: string; q?: string },
  signal?: AbortSignal,
): Promise<QqThreadsSnapshot> {
  const qs = new URLSearchParams();
  if (params?.kind && params.kind !== "all") qs.set("kind", params.kind);
  if (params?.q?.trim()) qs.set("q", params.q.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return qqJsonFetch<QqThreadsSnapshot>(`/api/qq/threads${suffix}`, { signal });
}

export function fetchQqThreadDetail(id: string, signal?: AbortSignal): Promise<QqThreadDetail> {
  return qqJsonFetch<QqThreadDetail>(`/api/qq/threads/${encodeURIComponent(id)}`, { signal });
}

export function renameQqThread(id: string, title: string): Promise<{ thread: QqBotThread }> {
  return qqJsonFetch<{ thread: QqBotThread }>(`/api/qq/threads/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: { title },
  });
}

export function deleteQqThread(id: string): Promise<void> {
  return qqJsonFetch<void>(`/api/qq/threads/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function subscribeQqEvents(handlers: {
  onConnected?: () => void;
  onDisconnected?: () => void;
  onThreadUpdated?: (thread: QqBotThread) => void;
  onThreadDeleted?: (threadId: string) => void;
  onMessageAppended?: (payload: { threadId: string; message: BotMessage; thread?: QqBotThread }) => void;
  onTurnStart?: (threadId: string) => void;
  onTurnEnd?: (payload: { threadId: string; thread?: QqBotThread }) => void;
  onToolStart?: (ev: QqLiveToolEvent) => void;
  onToolEnd?: (ev: QqLiveToolEvent) => void;
}): () => void {
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) return () => {};

  const url = `/api/qq/events?token=${encodeURIComponent(token)}`;
  const source = new EventSource(url);

  source.addEventListener("connected", () => {
    handlers.onConnected?.();
  });
  source.addEventListener("thread_updated", (event) => {
    try {
      const data = JSON.parse((event as MessageEvent<string>).data) as { thread?: QqBotThread };
      if (data.thread) handlers.onThreadUpdated?.(data.thread);
    } catch {
      // ignore malformed
    }
  });
  source.addEventListener("thread_deleted", (event) => {
    try {
      const data = JSON.parse((event as MessageEvent<string>).data) as { threadId?: string };
      if (data.threadId) handlers.onThreadDeleted?.(data.threadId);
    } catch {
      // ignore malformed
    }
  });
  source.addEventListener("message_appended", (event) => {
    try {
      const data = JSON.parse((event as MessageEvent<string>).data) as {
        threadId?: string;
        message?: BotMessage;
        thread?: QqBotThread;
      };
      if (data.threadId && data.message) {
        handlers.onMessageAppended?.({
          threadId: data.threadId,
          message: data.message,
          thread: data.thread,
        });
      }
    } catch {
      // ignore malformed
    }
  });
  source.addEventListener("turn_start", (event) => {
    try {
      const data = JSON.parse((event as MessageEvent<string>).data) as { threadId?: string };
      if (data.threadId) handlers.onTurnStart?.(data.threadId);
    } catch {
      // ignore malformed
    }
  });
  source.addEventListener("turn_end", (event) => {
    try {
      const data = JSON.parse((event as MessageEvent<string>).data) as {
        threadId?: string;
        thread?: QqBotThread;
      };
      if (data.threadId) handlers.onTurnEnd?.({ threadId: data.threadId, thread: data.thread });
    } catch {
      // ignore malformed
    }
  });
  source.addEventListener("tool_start", (event) => {
    try {
      const data = JSON.parse((event as MessageEvent<string>).data) as QqLiveToolEvent;
      if (data.threadId) handlers.onToolStart?.(data);
    } catch {
      // ignore malformed
    }
  });
  source.addEventListener("tool_end", (event) => {
    try {
      const data = JSON.parse((event as MessageEvent<string>).data) as QqLiveToolEvent;
      if (data.threadId) handlers.onToolEnd?.(data);
    } catch {
      // ignore malformed
    }
  });
  source.onerror = () => {
    handlers.onDisconnected?.();
  };

  return () => {
    source.close();
  };
}
