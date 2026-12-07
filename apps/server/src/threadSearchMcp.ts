import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import {
  listAccessibleThreads,
  listAccessibleWorkspaces,
  readAccessibleThread,
  searchAccessibleThreads,
  type ThreadSearchDependencies,
} from "./threadSearch.js";

export const CCA_THREAD_SEARCH_MCP_SERVER_NAME = "cca_threads";
export const CCA_THREAD_SEARCH_TOOL_NAME = "cca_thread_search";
export const CCA_THREAD_LIST_TOOL_NAME = "cca_thread_list";
export const CCA_THREAD_READ_TOOL_NAME = "cca_thread_read";

const MAX_MCP_REQUEST_BYTES = 1 * 1024 * 1024;

export interface ThreadSearchMcpServerHandle {
  readonly url: string;
  readonly token: string;
  close(): Promise<void>;
}

const THREAD_SEARCH_MCP_TOOLS = [
  {
    name: CCA_THREAD_SEARCH_TOOL_NAME,
    description:
      "跨工作区搜索当前用户可访问的 Coding Agent 会话（按标题、工作区名称及用户/助手历史消息内容匹配）。不传 projectId 时默认搜索所有可访问工作区；返回匹配会话列表与上下文摘要片段。",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          description: "搜索关键词或短语（支持多词空格分隔，中英文均可）。",
        },
        projectId: {
          type: "string",
          description: "可选，仅限定在某个工作区 ID 内搜索；省略则搜索所有可访问工作区。",
        },
        includeArchived: {
          type: "boolean",
          description: "可选，是否包含已归档会话（默认 false）。",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 30,
          description: "最多返回条数（默认 12，最大 30）。",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: {
      title: "Search Threads",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: CCA_THREAD_LIST_TOOL_NAME,
    description:
      "列出当前用户可访问的工作区及最近的 Coding Agent 会话列表，用于了解工作区 ID 或定位历史会话。",
    inputSchema: {
      type: "object",
      properties: {
        projectId: {
          type: "string",
          description: "可选，仅列出指定工作区下的会话。",
        },
        includeArchived: {
          type: "boolean",
          description: "可选，是否包含已归档会话（默认 false）。",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "最多返回会话数（默认 20，最大 50）。",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "List Threads",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: CCA_THREAD_READ_TOOL_NAME,
    description:
      "分页读取指定 Coding Agent 会话的用户与助手消息内容。可配合 cca_thread_search 返回的 threadId 使用。",
    inputSchema: {
      type: "object",
      properties: {
        threadId: {
          type: "string",
          minLength: 1,
          description: "目标会话 ID。",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "起始消息索引（默认 0）。",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "本次读取消息条数（默认 20，最大 50）。",
        },
        maxCharsPerMessage: {
          type: "integer",
          minimum: 200,
          maximum: 8000,
          description: "单条消息最大返回字符数（默认 2000）。",
        },
      },
      required: ["threadId"],
      additionalProperties: false,
    },
    annotations: {
      title: "Read Thread",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
] as const;

export async function startThreadSearchMcpServer(options: {
  userId: string;
  currentThreadId?: string;
  deps?: ThreadSearchDependencies;
}): Promise<ThreadSearchMcpServerHandle> {
  const token = randomBytes(32).toString("hex");
  const { userId, currentThreadId, deps } = options;

  const server: Server = createServer((req, res) => {
    void (async () => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end();
        return;
      }
      if (req.url !== "/mcp" || req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      let totalLength = 0;
      for await (const chunk of req) {
        totalLength += chunk.length;
        if (totalLength > MAX_MCP_REQUEST_BYTES) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      let request: {
        id?: string | number;
        method?: string;
        params?: Record<string, unknown>;
      };
      try {
        request = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof request;
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (request.id === undefined) {
        res.writeHead(202).end();
        return;
      }

      const reply = (result: object) =>
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));

      if (request.method === "initialize") {
        const requested =
          typeof request.params?.protocolVersion === "string"
            ? request.params.protocolVersion
            : "";
        reply({
          protocolVersion: ["2025-11-25", "2025-06-18", "2025-03-26"].includes(requested)
            ? requested
            : "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: CCA_THREAD_SEARCH_MCP_SERVER_NAME, version: "1.0.0" },
        });
        return;
      }
      if (request.method === "ping") {
        reply({});
        return;
      }
      if (request.method === "tools/list") {
        reply({ tools: THREAD_SEARCH_MCP_TOOLS });
        return;
      }
      if (request.method === "tools/call") {
        const toolName = typeof request.params?.name === "string" ? request.params.name : "";
        const args =
          request.params?.arguments &&
          typeof request.params.arguments === "object" &&
          !Array.isArray(request.params.arguments)
            ? (request.params.arguments as Record<string, unknown>)
            : {};

        try {
          let payload: unknown;
          if (toolName === CCA_THREAD_SEARCH_TOOL_NAME) {
            const q = typeof args.query === "string" ? args.query.trim() : "";
            if (!q) throw new Error("query 不能为空");
            const result = await searchAccessibleThreads(
              userId,
              {
                query: q,
                projectId: typeof args.projectId === "string" ? args.projectId : undefined,
                includeArchived: args.includeArchived === true,
                limit: typeof args.limit === "number" ? args.limit : undefined,
              },
              deps,
            );
            payload = {
              ...(currentThreadId ? { currentThreadId } : {}),
              ...result,
            };
          } else if (toolName === CCA_THREAD_LIST_TOOL_NAME) {
            payload = {
              ...(currentThreadId ? { currentThreadId } : {}),
              workspaces: listAccessibleWorkspaces(userId, deps),
              threads: listAccessibleThreads(
                userId,
                {
                  projectId: typeof args.projectId === "string" ? args.projectId : undefined,
                  includeArchived: args.includeArchived === true,
                  limit: typeof args.limit === "number" ? args.limit : undefined,
                },
                deps,
              ),
            };
          } else if (toolName === CCA_THREAD_READ_TOOL_NAME) {
            const threadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
            if (!threadId) throw new Error("threadId 不能为空");
            payload = await readAccessibleThread(
              userId,
              {
                threadId,
                offset: typeof args.offset === "number" ? args.offset : undefined,
                limit: typeof args.limit === "number" ? args.limit : undefined,
                maxCharsPerMessage:
                  typeof args.maxCharsPerMessage === "number" ? args.maxCharsPerMessage : undefined,
              },
              deps,
            );
          } else {
            throw new Error(`未知工具: ${toolName}`);
          }

          reply({
            content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            isError: false,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          reply({
            content: [{ type: "text", text: message }],
            isError: true,
          });
        }
        return;
      }

      res
        .writeHead(200, { "content-type": "application/json" })
        .end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            error: { code: -32601, message: `Method not found: ${String(request.method)}` },
          }),
        );
    })().catch((error) => {
      console.error("[cca] thread search MCP request error", error);
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("无法获取线程搜索 MCP 服务端口");
  }

  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
