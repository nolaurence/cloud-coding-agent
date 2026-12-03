import type { FastifyInstance } from "fastify";
import {
  injectMcpAppCookieBootstrap,
  injectMcpAppDocumentBootstrap,
  injectMcpAppThemeBootstrap,
  isHtmlRenderId,
  type AuthUser,
} from "@cca/protocol";
import { store } from "./store.js";
import { getThreadAccess } from "./threadAccess.js";
import { validateThreadShareToken } from "./threadShares.js";
import {
  hasStoredHtmlRenderAsync,
  issueHtmlRenderTicket,
  readStoredHtmlRenderAsync,
  verifyHtmlRenderTicket,
  type HtmlRenderIntent,
} from "./htmlRender.js";

type Authenticate = (header: string | undefined) => AuthUser | null;

// Opaque origin isolates rendered HTML from the host app's localStorage/cookies/API.
const HTML_SANDBOX_CSP = "sandbox allow-scripts allow-forms allow-popups allow-downloads";

export function registerHtmlRenderRoutes(app: FastifyInstance, authenticate: Authenticate) {
  app.post("/api/html-renders/:id/ticket", async (req, reply) => {
    const user = authenticate(req.headers.authorization);
    if (!user) return reply.code(401).send({ error: "未授权" });

    const { id } = req.params as { id: string };
    if (!isHtmlRenderId(id)) {
      return reply.code(400).send({ error: "渲染页面标识无效" });
    }

    const body = (req.body ?? {}) as {
      threadId?: string;
      shareToken?: string;
      renderIntent?: string;
    };
    const threadId = typeof body.threadId === "string" ? body.threadId.trim() : "";
    if (!threadId) {
      return reply.code(400).send({ error: "缺少会话标识" });
    }

    const thread = store.getThread(threadId);
    const rawShareHeader = req.headers["x-thread-share-token"];
    const shareToken = typeof rawShareHeader === "string" ? rawShareHeader : body.shareToken;
    if (
      !thread ||
      (getThreadAccess(user, thread) === null && validateThreadShareToken(threadId, shareToken) === null)
    ) {
      return reply.code(403).send({ error: "无权访问该可视化页面" });
    }

    if (!(await hasStoredHtmlRenderAsync(threadId, id))) {
      return reply.code(404).send({ error: "可视化页面不存在或已清理" });
    }

    const intent: HtmlRenderIntent = body.renderIntent === "mcp-app" ? "mcp-app" : "html-render";
    const { ticket, expiresAt } = issueHtmlRenderTicket(threadId, id, intent);
    return {
      ticket,
      url: `/api/html-renders/${encodeURIComponent(id)}?ticket=${encodeURIComponent(ticket)}`,
      expiresAt,
    };
  });

  app.get("/api/html-renders/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { ticket } = req.query as { ticket?: string };
    if (!isHtmlRenderId(id) || typeof ticket !== "string" || !ticket) {
      return reply.code(400).send({ error: "渲染链接无效" });
    }

    const record = verifyHtmlRenderTicket(ticket, id);
    if (!record) {
      return reply.code(401).send({ error: "渲染链接已失效，请刷新重试" });
    }

    const stored = await readStoredHtmlRenderAsync(record.threadId, record.id);
    if (stored === null) {
      return reply.code(404).send({ error: "可视化页面不存在" });
    }

    const html =
      record.intent === "mcp-app"
        ? injectMcpAppDocumentBootstrap(
            injectMcpAppCookieBootstrap(injectMcpAppThemeBootstrap(stored)),
          )
        : stored;

    reply.header("Content-Security-Policy", HTML_SANDBOX_CSP);
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cache-Control", "private, max-age=300");
    return reply.type("text/html; charset=utf-8").send(html);
  });
}
