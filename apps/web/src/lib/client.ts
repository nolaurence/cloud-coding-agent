import type {
  ClientMessage,
  McpAppCallToolResult,
  McpAppReadResourceResult,
  McpAppToolInfo,
  ServerMessage,
} from "@cca/protocol";

type EventHandler = (msg: ServerMessage) => void;

let socket: WebSocket | null = null;
let seq = 0;
let currentToken: string | null = null;
const pending = new Map<
  string,
  { resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: ReturnType<typeof setTimeout> }
>();
const handlers = new Set<EventHandler>();
const reconnectListeners = new Set<() => void>();
const authFailListeners = new Set<() => void>();
const connectionListeners = new Set<(connected: boolean) => void>();
let reconnectDelay = 500;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let lifecycleBound = false;
let closed = false;

function clearReconnectTimer() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function bindLifecycleReconnect() {
  if (lifecycleBound) return;
  if (
    typeof window === "undefined" ||
    typeof document === "undefined" ||
    typeof window.addEventListener !== "function" ||
    typeof document.addEventListener !== "function"
  ) {
    return;
  }
  lifecycleBound = true;
  const resumeIfDisconnected = () => {
    if (closed || !currentToken) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (!socket || socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
      clearReconnectTimer();
      reconnectDelay = 500;
      connect(currentToken);
    }
  };
  document.addEventListener("visibilitychange", resumeIfDisconnected);
  window.addEventListener("online", resumeIfDisconnected);
}

export function connect(token: string) {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) && currentToken === token) {
    return;
  }
  clearReconnectTimer();
  if (socket) {
    try { socket.close(); } catch { /* ignore */ }
    socket = null;
  }
  closed = false;
  currentToken = token;
  bindLifecycleReconnect();
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const url = `${proto}://${location.host}/ws?token=${encodeURIComponent(token)}`;
  const ws = new WebSocket(url);
  socket = ws;

  ws.onopen = () => {
    if (socket !== ws) return;
    reconnectDelay = 500;
    connectionListeners.forEach((fn) => fn(true));
    reconnectListeners.forEach((fn) => fn());
  };
  ws.onmessage = (ev) => {
    if (socket !== ws) return;
    let msg: ServerMessage;
    try {
      msg = JSON.parse(ev.data as string) as ServerMessage;
    } catch {
      return;
    }
    if (msg.type === "auth.error") {
      authFailListeners.forEach((fn) => fn());
      return;
    }
    if (msg.type === "reply") {
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        if (entry.timer) clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg.data);
        else entry.reject(new Error(msg.error));
      }
      return;
    }
    handlers.forEach((h) => h(msg));
  };
  ws.onclose = (ev) => {
    if (socket !== ws) return;
    socket = null;
    connectionListeners.forEach((fn) => fn(false));
    for (const [, entry] of pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error("连接已断开"));
    }
    pending.clear();
    if (ev.code === 4401) {
      authFailListeners.forEach((fn) => fn());
      return;
    }
    if (!closed && currentToken) {
      clearReconnectTimer();
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!closed && currentToken) connect(currentToken);
      }, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 8000);
    }
  };
  ws.onerror = () => {
    ws.close();
  };
}

export function disconnect() {
  closed = true;
  currentToken = null;
  clearReconnectTimer();
  const active = socket;
  socket = null;
  active?.close();
  connectionListeners.forEach((fn) => fn(false));
}

export function onAuthFail(fn: () => void) {
  authFailListeners.add(fn);
  return () => authFailListeners.delete(fn);
}

export function onReconnect(fn: () => void) {
  reconnectListeners.add(fn);
  return () => reconnectListeners.delete(fn);
}

export function onConnectionChange(fn: (connected: boolean) => void) {
  connectionListeners.add(fn);
  return () => connectionListeners.delete(fn);
}

export function onEvent(handler: EventHandler) {
  handlers.add(handler);
  return () => handlers.delete(handler);
}

type ClientMessageNoId = ClientMessage extends infer T
  ? T extends { id: string }
    ? Omit<T, "id">
    : never
  : never;

// 首次进入或断线重连时 socket 可能仍在 CONNECTING,此时不应立即报错,而是等待连接建立
const CONNECT_TIMEOUT_MS = 15_000;

function waitForConnection(timeoutMs: number): Promise<void> {
  if (socket && socket.readyState === WebSocket.OPEN) return Promise.resolve();
  if (!closed && currentToken && (!socket || socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING)) {
    clearReconnectTimer();
    reconnectDelay = 500;
    connect(currentToken);
  }
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      connectionListeners.delete(listener);
      if (error) reject(error);
      else resolve();
    };
    const listener = (connected: boolean) => {
      if (connected) finish();
    };
    const timer = setTimeout(() => finish(new Error("未连接到服务器")), timeoutMs);
    connectionListeners.add(listener);
  });
}

export async function request<T = unknown>(msg: ClientMessageNoId, timeoutMs?: number): Promise<T> {
  await waitForConnection(CONNECT_TIMEOUT_MS);
  return new Promise<T>((resolve, reject) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      reject(new Error("未连接到服务器"));
      return;
    }
    const id = `req-${++seq}`;
    const entry: { resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: ReturnType<typeof setTimeout> } = {
      resolve: resolve as (v: unknown) => void,
      reject,
    };
    if (timeoutMs && timeoutMs > 0) {
      entry.timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error("请求超时,请稍后重试"));
      }, timeoutMs);
    }
    pending.set(id, entry);
    socket.send(JSON.stringify({ ...msg, id }));
  });
}

const MAX_UPLOAD_NAME_CHARS = 200;
const UPLOAD_NETWORK_RETRY_DELAY_MS = 350;

export function safeUploadFileName(rawName: string, fallback = "附件"): string {
  const base = rawName.replaceAll("\\", "/").split("/").pop()?.replace(/[\x00-\x1f\x7f]/g, "").trim() ?? "";
  if (!base) return fallback;
  const chars = Array.from(base);
  if (chars.length <= MAX_UPLOAD_NAME_CHARS) return base;
  const dotIndex = base.lastIndexOf(".");
  const ext = dotIndex > 0 ? base.slice(dotIndex) : "";
  const extChars = Array.from(ext);
  if (extChars.length > 0 && extChars.length <= 17) {
    const stemChars = Array.from(base.slice(0, dotIndex));
    return stemChars.slice(0, MAX_UPLOAD_NAME_CHARS - extChars.length).join("") + ext;
  }
  return chars.slice(0, MAX_UPLOAD_NAME_CHARS).join("");
}

async function postUploadWithRetry(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    // 安卓系统文件选择器返回浏览器第一帧时网络栈可能仍在从后台挂起中恢复，对瞬时网络异常自动重试一次。
    if (!(error instanceof TypeError) || !currentToken) throw error;
    await new Promise((resolve) => setTimeout(resolve, UPLOAD_NETWORK_RETRY_DELAY_MS));
    if (!currentToken) throw new Error("未登录");
    try {
      return await fetch(url, init);
    } catch (retryError) {
      if (retryError instanceof TypeError) {
        throw new Error("网络连接异常，附件上传失败", { cause: retryError });
      }
      throw retryError;
    }
  }
}

async function uploadAttachment(file: File, kind: "images" | "files") {
  if (!currentToken) throw new Error("未登录");
  const normalizedName = safeUploadFileName(file.name, kind === "images" ? "图片" : "附件");
  const response = await postUploadWithRetry(`/api/uploads/${kind}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${currentToken}`,
      "Content-Type": kind === "images" ? file.type : "application/octet-stream",
      "X-File-Name": encodeURIComponent(normalizedName),
    },
    body: file,
  });
  const data = (await response.json().catch(() => ({}))) as {
    path?: string;
    displayName?: string;
    id?: string;
    error?: string;
  };
  if (!response.ok || !data.path || !data.id) {
    throw new Error(data.error ?? `附件上传失败 (${response.status})`);
  }
  return { path: data.path, displayName: data.displayName ?? normalizedName, id: data.id };
}

export async function uploadImage(file: File): Promise<{ path: string; displayName: string; imageId: string }> {
  const { id, ...attachment } = await uploadAttachment(file, "images");
  return { ...attachment, imageId: id };
}

export async function uploadFile(file: File): Promise<{ path: string; displayName: string; fileId: string }> {
  const { id, ...attachment } = await uploadAttachment(file, "files");
  return { ...attachment, fileId: id };
}

export async function discardUpload(attachment: { imageId?: string; fileId?: string }): Promise<void> {
  const id = attachment.imageId ?? attachment.fileId;
  if (!id || !currentToken) return;
  const kind = attachment.imageId ? "images" : "files";
  await fetch(`/api/uploads/${kind}/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${currentToken}` },
  });
}

async function saveFileDownload(path: string, name: string, shareToken?: string): Promise<void> {
  if (!currentToken) throw new Error("未登录");
  const headers: Record<string, string> = { Authorization: `Bearer ${currentToken}` };
  if (shareToken) headers["X-Thread-Share-Token"] = shareToken;
  const response = await fetch(path, { headers });
  if (!response.ok) {
    const data = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(data.error ?? `文件下载失败 (${response.status})`);
  }
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function downloadFile(id: string, name: string, threadId: string, shareToken?: string): Promise<void> {
  return saveFileDownload(`/api/uploads/files/${encodeURIComponent(id)}?threadId=${encodeURIComponent(threadId)}`, name, shareToken);
}

export function downloadProjectFile(projectId: string, path: string): Promise<void> {
  return saveFileDownload(
    `/api/projects/${encodeURIComponent(projectId)}/files/download?path=${encodeURIComponent(path)}`,
    path.split("/").at(-1) ?? "download",
  );
}

export async function loadProjectImage(
  projectId: string,
  path: string,
  signal?: AbortSignal,
): Promise<Blob> {
  if (!currentToken) throw new Error("未登录");
  const init: { headers: Record<string, string>; signal?: AbortSignal } = {
    headers: { Authorization: `Bearer ${currentToken}` },
  };
  if (signal) init.signal = signal;
  const response = await fetch(
    `/api/projects/${encodeURIComponent(projectId)}/files/preview?path=${encodeURIComponent(path)}`,
    init,
  );
  if (!response.ok) {
    const data = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(data.error ?? `图片加载失败 (${response.status})`);
  }
  return response.blob();
}

export async function loadImage(
  id: string,
  threadId: string,
  signal?: AbortSignal,
  shareToken?: string,
): Promise<Blob> {
  if (!currentToken) throw new Error("未登录");
  const headers: Record<string, string> = { Authorization: `Bearer ${currentToken}` };
  if (shareToken) headers["X-Thread-Share-Token"] = shareToken;
  const response = await fetch(
    `/api/uploads/images/${encodeURIComponent(id)}?threadId=${encodeURIComponent(threadId)}`,
    { headers, signal },
  );
  if (!response.ok) throw new Error(`图片加载失败 (${response.status})`);
  return response.blob();
}

export interface HtmlRenderTicketResult {
  ticket: string;
  url: string;
  expiresAt: number;
}

export async function issueHtmlRenderTicket(
  id: string,
  threadId: string,
  options?: {
    shareToken?: string;
    renderIntent?: "html-render" | "mcp-app";
    signal?: AbortSignal;
  },
): Promise<HtmlRenderTicketResult> {
  if (!currentToken) throw new Error("未登录");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${currentToken}`,
    "Content-Type": "application/json",
  };
  if (options?.shareToken) headers["X-Thread-Share-Token"] = options.shareToken;
  const response = await fetch(`/api/html-renders/${encodeURIComponent(id)}/ticket`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      threadId,
      ...(options?.shareToken ? { shareToken: options.shareToken } : {}),
      ...(options?.renderIntent ? { renderIntent: options.renderIntent } : {}),
    }),
    signal: options?.signal,
  });
  const data = (await response.json().catch(() => ({}))) as Partial<HtmlRenderTicketResult> & {
    error?: string;
  };
  if (!response.ok || !data.ticket || !data.url || typeof data.expiresAt !== "number") {
    throw new Error(data.error ?? `可视化页面加载失败 (${response.status})`);
  }
  return { ticket: data.ticket, url: data.url, expiresAt: data.expiresAt };
}

export function mcpAppToolInfo(
  threadId: string,
  activityId: string,
  name: string,
): Promise<McpAppToolInfo> {
  return request<McpAppToolInfo>({ type: "mcpApp.toolInfo", threadId, activityId, name });
}

export function mcpAppCallTool(
  threadId: string,
  activityId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<McpAppCallToolResult> {
  return request<McpAppCallToolResult>({
    type: "mcpApp.callTool",
    threadId,
    activityId,
    name,
    arguments: args,
  });
}

export function mcpAppReadResource(
  threadId: string,
  activityId: string,
  uri: string,
): Promise<McpAppReadResourceResult> {
  return request<McpAppReadResourceResult>({
    type: "mcpApp.readResource",
    threadId,
    activityId,
    uri,
  });
}

export function mcpAppUpdateModelContext(
  threadId: string,
  activityId: string,
  context: { content?: unknown[]; structuredContent?: Record<string, unknown> },
): Promise<void> {
  return request<void>({
    type: "mcpApp.updateModelContext",
    threadId,
    activityId,
    ...(context.content !== undefined ? { content: context.content } : {}),
    ...(context.structuredContent !== undefined
      ? { structuredContent: context.structuredContent }
      : {}),
  });
}

export async function fetchBrowserStatus(
  threadId: string,
  signal?: AbortSignal,
  retry = false,
): Promise<{ enabled?: boolean; ready?: boolean; starting?: boolean; error?: string }> {
  if (!currentToken) throw new Error("未登录");
  const params = new URLSearchParams({ threadId });
  if (retry) params.set("retry", "1");
  const response = await fetch(`/api/browser/status?${params.toString()}`, {
    headers: { Authorization: `Bearer ${currentToken}` },
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as {
    enabled?: boolean;
    ready?: boolean;
    starting?: boolean;
    error?: string;
  };
  if (!response.ok) throw new Error(data.error || "无法获取浏览器状态");
  return data;
}

export async function issueBrowserTicket(
  threadId: string,
  signal?: AbortSignal,
): Promise<{ ticket: string }> {
  if (!currentToken) throw new Error("未登录");
  const response = await fetch("/api/browser/ticket", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${currentToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ threadId }),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as { ticket?: string; error?: string };
  if (!response.ok || !data.ticket) throw new Error(data.error || "无法连接浏览器");
  return { ticket: data.ticket };
}
