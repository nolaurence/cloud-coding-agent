import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import {
  extractMcpAppFromToolOutput,
  MCP_APP_MIME_TYPE,
  MCP_APP_OUTPUT_KEY,
  mcpAppToolCallableByApp,
  mcpAppToolResourceUri,
} from "@cca/protocol";
import { hasStoredHtmlRender, readStoredHtmlRender, removeThreadHtmlRenders } from "./htmlRender.js";
import { McpAppModelContextStore, McpAppsClientPool, snapshotMcpAppDocument } from "./mcpApps.js";

test("snapshotMcpAppDocument validates ui:// resource, injects CSP, and persists HTML", () => {
  const threadId = `test-mcpapp-${Date.now()}`;
  try {
    const ref = snapshotMcpAppDocument({
      threadId,
      server: "demo",
      tool: "show_board",
      resourceUri: "ui://demo/board",
      contents: [
        {
          uri: "ui://demo/board",
          mimeType: MCP_APP_MIME_TYPE,
          text: "<!doctype html><html><body><div>Board</div></body></html>",
          _meta: {
            ui: {
              prefersBorder: true,
              csp: {
                connectDomains: ["https://api.example.com", "javascript:alert(1)"],
              },
              permissions: { clipboardWrite: {} },
            },
          },
        },
      ],
    });
    assert.ok(ref);
    assert.equal(ref.server, "demo");
    assert.equal(ref.tool, "show_board");
    assert.equal(ref.prefersBorder, true);
    assert.deepEqual(ref.csp?.connectDomains, ["https://api.example.com"]);
    assert.deepEqual(ref.permissions, { clipboardWrite: {} });
    assert.equal(hasStoredHtmlRender(threadId, ref.id), true);

    const saved = readStoredHtmlRender(threadId, ref.id) ?? "";
    assert.match(saved, /Content-Security-Policy/);
    assert.match(saved, /connect-src https:\/\/api\.example\.com/);

    const envelope = JSON.stringify({
      [MCP_APP_OUTPUT_KEY]: ref,
      result: { content: [{ type: "text", text: "ok" }] },
    });
    const parsed = extractMcpAppFromToolOutput(envelope);
    assert.equal(parsed?.mcpApp.id, ref.id);
    assert.equal(parsed?.toolResult?.content.length, 1);
  } finally {
    removeThreadHtmlRenders(threadId);
  }
});

test("McpAppModelContextStore formats and clears per-thread app context", () => {
  const store = new McpAppModelContextStore();
  store.set({
    threadId: "t1",
    activityId: "a1",
    server: "linear",
    tool: "board",
    content: [{ type: "text", text: "Selected issue ENG-42" }],
    structuredContent: { selectedId: "ENG-42" },
  });
  const formatted = store.formatForPrompt("t1") ?? "";
  assert.match(formatted, /<mcp_app_context>/);
  assert.match(formatted, /ENG-42/);
  store.clearThread("t1");
  assert.equal(store.formatForPrompt("t1"), undefined);
});

test("McpAppsClientPool talks to a Streamable HTTP MCP server for tools, callTool, and ui:// resources", async () => {
  const mockServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: number;
        method: string;
        params?: Record<string, unknown>;
      };
      if (body.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const reply = (result: object) =>
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      if (body.method === "initialize") {
        reply({ protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "mock", version: "1.0.0" } });
      } else if (body.method === "tools/list") {
        reply({
          tools: [
            {
              name: "open_dashboard",
              annotations: { readOnlyHint: true, title: "Open Dashboard" },
              _meta: { ui: { resourceUri: "ui://mock/dashboard", visibility: ["model", "app"] } },
            },
          ],
        });
      } else if (body.method === "tools/call") {
        reply({ content: [{ type: "text", text: "dashboard-data" }], structuredContent: { count: 3 } });
      } else if (body.method === "resources/read") {
        reply({
          contents: [
            {
              uri: "ui://mock/dashboard",
              mimeType: MCP_APP_MIME_TYPE,
              text: "<!doctype html><html><body>Dashboard</body></html>",
            },
          ],
        });
      }
    });
  });

  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const address = mockServer.address();
  assert.ok(address && typeof address !== "string");
  const pool = new McpAppsClientPool(
    { mock: { type: "http", url: `http://127.0.0.1:${address.port}/mcp`, tools: ["*"] } },
    process.cwd(),
  );
  try {
    const tools = await pool.listTools("mock");
    assert.equal(tools.length, 1);
    assert.equal(mcpAppToolResourceUri(tools[0]?._meta), "ui://mock/dashboard");
    assert.equal(mcpAppToolCallableByApp(tools[0]?._meta), true);
    assert.equal(await pool.resolveToolResourceUri("mock", "open_dashboard"), "ui://mock/dashboard");

    const called = await pool.callTool("mock", "open_dashboard", { range: "7d" });
    assert.deepEqual(called.structuredContent, { count: 3 });

    const res = await pool.readResource("mock", "ui://mock/dashboard");
    assert.equal(res.contents.length, 1);
  } finally {
    await pool.close();
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  }
});
