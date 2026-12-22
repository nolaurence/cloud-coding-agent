import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import {
  AUTHENTICATED_GIT_TOOL_DESCRIPTION,
  AUTHENTICATED_GIT_TOOL_PARAMETERS,
  runAuthenticatedGit,
  type AuthenticatedGitArgs,
  type GitOperationDependencies,
} from "./gitOperations.js";

export const CCA_GIT_MCP_SERVER_NAME = "cca_git";
export const AUTHENTICATED_GIT_TOOL_NAME = "authenticated_git";

const MAX_MCP_REQUEST_BYTES = 1 * 1024 * 1024;

export interface AuthenticatedGitMcpServerHandle {
  readonly url: string;
  readonly token: string;
  close(): Promise<void>;
}

const AUTHENTICATED_GIT_MCP_TOOLS = [
  {
    name: AUTHENTICATED_GIT_TOOL_NAME,
    description: AUTHENTICATED_GIT_TOOL_DESCRIPTION,
    inputSchema: AUTHENTICATED_GIT_TOOL_PARAMETERS,
    annotations: {
      title: "Authenticated Git",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
] as const;

export async function startAuthenticatedGitMcpServer(options: {
  ownerId: string;
  cwd: string;
  deps?: GitOperationDependencies;
}): Promise<AuthenticatedGitMcpServerHandle> {
  const token = randomBytes(32).toString("hex");
  const { ownerId, cwd, deps } = options;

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
          serverInfo: { name: CCA_GIT_MCP_SERVER_NAME, version: "1.0.0" },
        });
        return;
      }
      if (request.method === "ping") {
        reply({});
        return;
      }
      if (request.method === "tools/list") {
        reply({ tools: AUTHENTICATED_GIT_MCP_TOOLS });
        return;
      }
      if (request.method === "tools/call") {
        const toolName = typeof request.params?.name === "string" ? request.params.name : "";
        const args =
          request.params?.arguments &&
          typeof request.params.arguments === "object" &&
          !Array.isArray(request.params.arguments)
            ? (request.params.arguments as unknown as AuthenticatedGitArgs)
            : ({} as AuthenticatedGitArgs);

        try {
          if (toolName !== AUTHENTICATED_GIT_TOOL_NAME) {
            throw new Error(`未知 Git 工具: ${toolName}`);
          }
          const output = await runAuthenticatedGit(ownerId, cwd, args, deps);
          reply({
            content: [{ type: "text", text: output }],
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
      console.error("[cca] authenticated git MCP request error", error);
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
    throw new Error("无法获取 Git 认证 MCP 服务端口");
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
