import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { MCPServerConfig } from "@github/copilot-sdk";
import {
  injectMcpAppCsp,
  MCP_APP_MAX_HTML_BYTES,
  MCP_APP_MIME_TYPE,
  MCP_APP_PROTOCOL_VERSION,
  MCP_APP_RESOURCE_SCHEME,
  mcpAppToolResourceUri,
  readMcpAppCsp,
  readMcpAppPermissions,
  type McpAppCallToolResult,
  type McpAppReadResourceResult,
  type McpAppReference,
} from "@cca/protocol";
import { createHtmlRenderId, saveHtmlRenderDocument, saveHtmlRenderDocumentAsync } from "./htmlRender.js";

const MCP_REQUEST_TIMEOUT_MS = 30_000;
const MCP_APP_MODEL_CONTEXT_MAX_ITEM_BYTES = 16 * 1024;
const MCP_APP_MODEL_CONTEXT_MAX_THREAD_BYTES = 64 * 1024;

export interface AgentMcpAppTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly annotations?: Record<string, unknown>;
  readonly _meta?: Record<string, unknown>;
}

export interface AgentMcpAppsBridge {
  listTools(server: string): Promise<AgentMcpAppTool[]>;
  callTool(
    server: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<McpAppCallToolResult>;
  readResource(server: string, uri: string): Promise<McpAppReadResourceResult>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readMcpAppDocument(
  contents: ReadonlyArray<unknown>,
  uri: string,
): { readonly html: string; readonly meta: unknown } | undefined {
  for (const content of contents) {
    if (!isObject(content)) continue;
    if (content.uri !== undefined && content.uri !== uri) continue;
    const mimeType = typeof content.mimeType === "string" ? content.mimeType : "";
    if (mimeType.replace(/\s+/g, "").toLowerCase() !== MCP_APP_MIME_TYPE) continue;

    let html: string | undefined;
    if (typeof content.text === "string") {
      if (Buffer.byteLength(content.text, "utf8") > MCP_APP_MAX_HTML_BYTES) return undefined;
      html = content.text;
    } else if (typeof content.blob === "string") {
      if (content.blob.length > Math.ceil(MCP_APP_MAX_HTML_BYTES / 3) * 4) return undefined;
      const decoded = Buffer.from(content.blob, "base64").toString("utf8");
      if (Buffer.byteLength(decoded, "utf8") > MCP_APP_MAX_HTML_BYTES) return undefined;
      html = decoded;
    }
    if (!html || !html.trim()) continue;
    const meta = isObject(content._meta) ? content._meta.ui : undefined;
    return { html, meta };
  }
  return undefined;
}

export function snapshotMcpAppDocument(input: {
  readonly threadId: string;
  readonly server: string;
  readonly tool: string;
  readonly resourceUri: string;
  readonly contents: ReadonlyArray<unknown>;
}): McpAppReference | undefined {
  if (!input.resourceUri.startsWith(MCP_APP_RESOURCE_SCHEME)) return undefined;
  const document = readMcpAppDocument(input.contents, input.resourceUri);
  if (!document) return undefined;
  const ui = isObject(document.meta) ? document.meta : {};
  const csp = readMcpAppCsp(ui.csp);
  const permissions = readMcpAppPermissions(ui.permissions);
  const id = createHtmlRenderId("mcpapp");
  saveHtmlRenderDocument(input.threadId, injectMcpAppCsp(document.html, csp), id);
  return {
    id,
    server: input.server,
    tool: input.tool,
    resourceUri: input.resourceUri,
    ...(csp ? { csp } : {}),
    ...(permissions ? { permissions } : {}),
    ...(typeof ui.prefersBorder === "boolean" ? { prefersBorder: ui.prefersBorder } : {}),
  };
}

export async function snapshotMcpAppDocumentAsync(input: {
  readonly threadId: string;
  readonly server: string;
  readonly tool: string;
  readonly resourceUri: string;
  readonly contents: ReadonlyArray<unknown>;
}): Promise<McpAppReference | undefined> {
  if (!input.resourceUri.startsWith(MCP_APP_RESOURCE_SCHEME)) return undefined;
  const document = readMcpAppDocument(input.contents, input.resourceUri);
  if (!document) return undefined;
  const ui = isObject(document.meta) ? document.meta : {};
  const csp = readMcpAppCsp(ui.csp);
  const permissions = readMcpAppPermissions(ui.permissions);
  const id = createHtmlRenderId("mcpapp");
  await saveHtmlRenderDocumentAsync(input.threadId, injectMcpAppCsp(document.html, csp), id);
  return {
    id,
    server: input.server,
    tool: input.tool,
    resourceUri: input.resourceUri,
    ...(csp ? { csp } : {}),
    ...(permissions ? { permissions } : {}),
    ...(typeof ui.prefersBorder === "boolean" ? { prefersBorder: ui.prefersBorder } : {}),
  };
}

// --- Per-thread MCP App model context store ---

interface StoredModelContext {
  readonly server: string;
  readonly tool: string;
  readonly text: string;
  readonly updatedAt: number;
}

export class McpAppModelContextStore {
  private readonly threads = new Map<string, Map<string, StoredModelContext>>();

  set(input: {
    readonly threadId: string;
    readonly activityId: string;
    readonly server: string;
    readonly tool: string;
    readonly content?: ReadonlyArray<unknown>;
    readonly structuredContent?: Record<string, unknown>;
  }): void {
    const parts: string[] = [];
    for (const block of input.content ?? []) {
      if (!isObject(block) || block.type !== "text" || typeof block.text !== "string") {
        throw new Error("模型上下文仅支持文本内容块或结构化对象");
      }
      parts.push(block.text);
    }
    if (input.structuredContent !== undefined) {
      parts.push(JSON.stringify(input.structuredContent));
    }
    const text = parts.join("\n").trim();
    const entries = this.threads.get(input.threadId) ?? new Map<string, StoredModelContext>();
    if (!text) {
      entries.delete(input.activityId);
      if (entries.size === 0) this.threads.delete(input.threadId);
      return;
    }
    if (Buffer.byteLength(text, "utf8") > MCP_APP_MODEL_CONTEXT_MAX_ITEM_BYTES) {
      throw new Error("MCP 应用上下文超过 16 KiB 上限");
    }
    entries.set(input.activityId, {
      server: input.server,
      tool: input.tool,
      text,
      updatedAt: Date.now(),
    });
    let totalBytes = 0;
    for (const entry of entries.values()) totalBytes += Buffer.byteLength(entry.text, "utf8");
    if (totalBytes > MCP_APP_MODEL_CONTEXT_MAX_THREAD_BYTES) {
      entries.delete(input.activityId);
      throw new Error("当前会话的 MCP 应用上下文总量超过 64 KiB 上限");
    }
    this.threads.set(input.threadId, entries);
  }

  formatForPrompt(threadId: string): string | undefined {
    const entries = this.threads.get(threadId);
    if (!entries || entries.size === 0) return undefined;
    const blocks = [...entries.values()]
      .sort((left, right) => left.updatedAt - right.updatedAt)
      .map(
        (entry) =>
          `<app server=${JSON.stringify(entry.server)} tool=${JSON.stringify(entry.tool)}>\n${entry.text}\n</app>`,
      );
    return `<mcp_app_context>\n${blocks.join("\n")}\n</mcp_app_context>`;
  }

  clearThread(threadId: string): void {
    this.threads.delete(threadId);
  }
}

// --- Direct MCP JSON-RPC Client (HTTP + Stdio) for DSH & fallback ---

interface DirectMcpClient {
  listTools(): Promise<AgentMcpAppTool[]>;
  callTool(tool: string, args: Record<string, unknown>): Promise<McpAppCallToolResult>;
  readResource(uri: string): Promise<McpAppReadResourceResult>;
  close(): Promise<void>;
}

function parseSseJsonRpc(body: string, requestId: number): Record<string, unknown> | undefined {
  let fallback: Record<string, unknown> | undefined;
  for (const chunk of body.split(/\r?\n\r?\n/)) {
    const dataLines = chunk
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    if (dataLines.length === 0) continue;
    try {
      const parsed = JSON.parse(dataLines.join("\n")) as unknown;
      if (isObject(parsed)) {
        if (parsed.id === requestId) return parsed;
        if ("result" in parsed || "error" in parsed) fallback = parsed;
      }
    } catch {
      // skip non-JSON SSE events
    }
  }
  return fallback;
}

function normalizeToolsList(raw: unknown): AgentMcpAppTool[] {
  if (!isObject(raw) || !Array.isArray(raw.tools)) return [];
  const tools: AgentMcpAppTool[] = [];
  for (const item of raw.tools) {
    if (!isObject(item) || typeof item.name !== "string") continue;
    tools.push({
      name: item.name,
      ...(typeof item.description === "string" ? { description: item.description } : {}),
      ...(item.inputSchema !== undefined ? { inputSchema: item.inputSchema } : {}),
      ...(isObject(item.annotations) ? { annotations: item.annotations } : {}),
      ...(isObject(item._meta) ? { _meta: item._meta } : {}),
    });
  }
  return tools;
}

function normalizeCallToolResult(raw: unknown): McpAppCallToolResult {
  if (!isObject(raw)) return { content: [] };
  return {
    content: Array.isArray(raw.content) ? raw.content : [],
    ...(raw.structuredContent !== undefined ? { structuredContent: raw.structuredContent } : {}),
    ...(raw.isError === true ? { isError: true } : {}),
    ...(raw._meta !== undefined ? { _meta: raw._meta } : {}),
  };
}

function normalizeReadResourceResult(raw: unknown): McpAppReadResourceResult {
  if (!isObject(raw) || !Array.isArray(raw.contents)) return { contents: [] };
  return { contents: raw.contents };
}

class HttpMcpClient implements DirectMcpClient {
  private nextId = 1;
  private sessionId: string | undefined;
  private initialized = false;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly timeoutMs: number,
  ) {}

  private async rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    const response = await fetch(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...this.headers,
        ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const nextSessionId = response.headers.get("mcp-session-id");
    if (nextSessionId) this.sessionId = nextSessionId;
    if (!response.ok) {
      throw new Error(`MCP HTTP 请求失败 (${response.status})`);
    }
    const contentType = response.headers.get("content-type") ?? "";
    const text = await response.text();
    const message = contentType.includes("text/event-stream")
      ? parseSseJsonRpc(text, id)
      : (() => {
          const parsed = JSON.parse(text) as unknown;
          return isObject(parsed) ? parsed : undefined;
        })();
    if (!message) throw new Error("MCP 服务器返回了无法解析的响应");
    if (isObject(message.error)) {
      throw new Error(
        typeof message.error.message === "string" ? message.error.message : "MCP 请求失败",
      );
    }
    return message.result;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    await this.rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {
        extensions: {
          "io.modelcontextprotocol/ui": { mimeTypes: [MCP_APP_MIME_TYPE] },
        },
      },
      clientInfo: { name: "cloud-coding-agent", version: "0.1.0" },
    });
    await fetch(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...this.headers,
        ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});
    this.initialized = true;
  }

  async listTools(): Promise<AgentMcpAppTool[]> {
    await this.ensureInitialized();
    return normalizeToolsList(await this.rpc("tools/list", {}));
  }

  async callTool(tool: string, args: Record<string, unknown>): Promise<McpAppCallToolResult> {
    await this.ensureInitialized();
    return normalizeCallToolResult(await this.rpc("tools/call", { name: tool, arguments: args }));
  }

  async readResource(uri: string): Promise<McpAppReadResourceResult> {
    await this.ensureInitialized();
    return normalizeReadResourceResult(await this.rpc("resources/read", { uri }));
  }

  async close(): Promise<void> {
    this.initialized = false;
    this.sessionId = undefined;
  }
}

class StdioMcpClient implements DirectMcpClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private buffer = "";
  private nextId = 1;
  private initialized = false;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly env: Record<string, string>,
    private readonly cwd: string,
    private readonly timeoutMs: number,
  ) {}

  private start(): ChildProcessWithoutNullStreams {
    if (this.child && !this.child.killed) return this.child;
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let index = this.buffer.indexOf("\n");
      while (index !== -1) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        index = this.buffer.indexOf("\n");
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as unknown;
          if (!isObject(parsed) || typeof parsed.id !== "number") continue;
          const waiter = this.pending.get(parsed.id);
          if (!waiter) continue;
          this.pending.delete(parsed.id);
          clearTimeout(waiter.timer);
          if (isObject(parsed.error)) {
            waiter.reject(
              new Error(
                typeof parsed.error.message === "string"
                  ? parsed.error.message
                  : "MCP stdio 请求失败",
              ),
            );
          } else {
            waiter.resolve(parsed.result);
          }
        } catch {
          // ignore non-JSON stdout lines
        }
      }
    });
    const failAll = (reason: string) => {
      for (const [id, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(reason));
        this.pending.delete(id);
      }
      if (this.child === child) {
        this.child = undefined;
        this.initialized = false;
      }
    };
    child.once("error", (error) => failAll(error.message));
    child.once("close", () => failAll("MCP stdio 进程已退出"));
    this.child = child;
    return child;
  }

  private rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    const child = this.start();
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error("MCP stdio 请求超时"));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", (error) => {
        if (error && this.pending.delete(id)) {
          clearTimeout(timer);
          reject(error);
        }
      });
    });
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    await this.rpc("initialize", {
      protocolVersion: MCP_APP_PROTOCOL_VERSION,
      capabilities: {
        extensions: {
          "io.modelcontextprotocol/ui": { mimeTypes: [MCP_APP_MIME_TYPE] },
        },
      },
      clientInfo: { name: "cloud-coding-agent", version: "0.1.0" },
    });
    this.child?.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
    );
    this.initialized = true;
  }

  async listTools(): Promise<AgentMcpAppTool[]> {
    await this.ensureInitialized();
    return normalizeToolsList(await this.rpc("tools/list", {}));
  }

  async callTool(tool: string, args: Record<string, unknown>): Promise<McpAppCallToolResult> {
    await this.ensureInitialized();
    return normalizeCallToolResult(await this.rpc("tools/call", { name: tool, arguments: args }));
  }

  async readResource(uri: string): Promise<McpAppReadResourceResult> {
    await this.ensureInitialized();
    return normalizeReadResourceResult(await this.rpc("resources/read", { uri }));
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.initialized = false;
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("MCP 客户端已关闭"));
      this.pending.delete(id);
    }
    if (child && !child.killed) {
      child.kill();
    }
  }
}

export class McpAppsClientPool implements AgentMcpAppsBridge {
  private readonly clients = new Map<string, DirectMcpClient>();
  private readonly toolsCache = new Map<string, AgentMcpAppTool[]>();

  constructor(
    private readonly servers: Readonly<Record<string, MCPServerConfig>>,
    private readonly cwd: string,
  ) {}

  private clientFor(server: string): DirectMcpClient {
    const existing = this.clients.get(server);
    if (existing) return existing;
    const config = this.servers[server];
    if (!config) throw new Error(`未找到 MCP 服务器：${server}`);
    const timeoutMs = config.timeout ?? MCP_REQUEST_TIMEOUT_MS;
    const created: DirectMcpClient =
      "command" in config
        ? new StdioMcpClient(
            config.command,
            config.args ?? [],
            config.env ?? {},
            config.workingDirectory ?? this.cwd,
            timeoutMs,
          )
        : new HttpMcpClient(config.url, config.headers ?? {}, timeoutMs);
    this.clients.set(server, created);
    return created;
  }

  async listTools(server: string): Promise<AgentMcpAppTool[]> {
    const cached = this.toolsCache.get(server);
    if (cached) return cached;
    const tools = await this.clientFor(server).listTools();
    this.toolsCache.set(server, tools);
    return tools;
  }

  async resolveToolResourceUri(server: string, toolName: string): Promise<string | undefined> {
    if (!this.servers[server]) return undefined;
    try {
      const tools = await this.listTools(server);
      const tool = tools.find((candidate) => candidate.name === toolName);
      return tool ? mcpAppToolResourceUri(tool._meta) : undefined;
    } catch {
      return undefined;
    }
  }

  async callTool(
    server: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<McpAppCallToolResult> {
    return this.clientFor(server).callTool(tool, args);
  }

  async readResource(server: string, uri: string): Promise<McpAppReadResourceResult> {
    return this.clientFor(server).readResource(uri);
  }

  async close(): Promise<void> {
    const all = [...this.clients.values()];
    this.clients.clear();
    this.toolsCache.clear();
    await Promise.allSettled(all.map((client) => client.close()));
  }
}
