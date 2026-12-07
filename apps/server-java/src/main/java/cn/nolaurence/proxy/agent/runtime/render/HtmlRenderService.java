package cn.nolaurence.proxy.agent.runtime.render;

import cn.nolaurence.proxy.agent.persistence.entity.HtmlRenderEntity;
import cn.nolaurence.proxy.agent.persistence.mapper.HtmlRenderMapper;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

/**
 * 对应 apps/server/src/htmlRender.ts，管理可视化 HTML 页面持久化、票据签发校验与本地 cca_ui MCP Server。
 */
@Service
public class HtmlRenderService {

    public static final String HTML_SANDBOX_CSP = "sandbox allow-scripts allow-forms allow-popups allow-downloads";
    private static final Pattern RENDER_ID_PATTERN = Pattern.compile("^[A-Za-z0-9_-]{8,128}$");
    private static final long TICKET_TTL_MS = 15L * 60 * 1000;
    private static final int MAX_TICKETS = 4096;
    private static final SecureRandom RANDOM = new SecureRandom();

    private final HtmlRenderMapper mapper;
    private final ObjectMapper objectMapper;
    private final Map<String, TicketRecord> tickets = new ConcurrentHashMap<>();

    public record TicketRecord(String threadId, String renderId, String intent, long expiresAt) {
    }

    public record IssuedTicket(String ticket, String url, long expiresAt) {
    }

    public HtmlRenderService(HtmlRenderMapper mapper, ObjectMapper objectMapper) {
        this.mapper = mapper;
        this.objectMapper = objectMapper;
    }

    public static boolean isValidRenderId(String id) {
        return id != null && RENDER_ID_PATTERN.matcher(id).matches();
    }

    public String createRenderId() {
        byte[] raw = new byte[12];
        RANDOM.nextBytes(raw);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(raw);
    }

    public String saveHtmlRender(String threadId, String renderId, String html) {
        String id = isValidRenderId(renderId) ? renderId : createRenderId();
        mapper.upsert(new HtmlRenderEntity(threadId, id, html, System.currentTimeMillis()));
        return id;
    }

    public boolean hasHtmlRender(String threadId, String renderId) {
        return mapper.countById(threadId, renderId) > 0;
    }

    public String readHtmlRender(String threadId, String renderId) {
        HtmlRenderEntity entity = mapper.selectById(threadId, renderId);
        return entity != null ? entity.getHtml() : null;
    }

    public IssuedTicket issueTicket(String threadId, String renderId, String intent) {
        long now = System.currentTimeMillis();
        if (tickets.size() >= MAX_TICKETS) {
            tickets.entrySet().removeIf(e -> e.getValue().expiresAt() <= now);
        }
        byte[] raw = new byte[24];
        RANDOM.nextBytes(raw);
        String ticket = Base64.getUrlEncoder().withoutPadding().encodeToString(raw);
        long expiresAt = now + TICKET_TTL_MS;
        String effectiveIntent = "mcp-app".equals(intent) ? "mcp-app" : "html-render";
        tickets.put(ticket, new TicketRecord(threadId, renderId, effectiveIntent, expiresAt));
        String url = "/api/html-renders/" + renderId + "?ticket=" + ticket;
        return new IssuedTicket(ticket, url, expiresAt);
    }

    public TicketRecord verifyTicket(String ticket, String renderId) {
        if (ticket == null || ticket.isBlank()) {
            return null;
        }
        TicketRecord record = tickets.get(ticket);
        if (record == null) {
            return null;
        }
        if (record.expiresAt() < System.currentTimeMillis()) {
            tickets.remove(ticket);
            return null;
        }
        return record.renderId().equals(renderId) ? record : null;
    }

    public String applyMcpAppBootstrap(String rawHtml) {
        String bootstrap = "<script>window.__CCA_MCP_APP__=true;</script>";
        int headIdx = rawHtml.toLowerCase().indexOf("<head>");
        if (headIdx >= 0) {
            return rawHtml.substring(0, headIdx + 6) + bootstrap + rawHtml.substring(headIdx + 6);
        }
        return bootstrap + rawHtml;
    }

    /**
     * 启动会话专属本地 cca_ui MCP Server，暴露 html_render / html_preview 工具。
     */
    public HttpServer startLocalMcpServer(String threadId) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.setExecutor(Executors.newCachedThreadPool());
        server.createContext("/mcp", exchange -> {
            try {
                byte[] body = exchange.getRequestBody().readAllBytes();
                JsonNode req = objectMapper.readTree(body);
                JsonNode idNode = req.get("id");
                String method = req.path("method").asText("");
                Object result;
                if ("initialize".equals(method)) {
                    result = Map.of(
                            "protocolVersion", "2025-03-26",
                            "serverInfo", Map.of("name", "cca_ui", "version", "1.0.0"),
                            "capabilities", Map.of("tools", Map.of())
                    );
                } else if ("tools/list".equals(method)) {
                    result = Map.of("tools", List.of(
                            Map.of("name", "html_render", "description", "Render interactive HTML visualization"),
                            Map.of("name", "html_preview", "description", "Preview HTML document")
                    ));
                } else if ("tools/call".equals(method)) {
                    JsonNode args = req.path("params").path("arguments");
                    String html = args.path("html").asText("");
                    String title = args.path("title").asText("可视化页面");
                    String renderId = saveHtmlRender(threadId, null, html);
                    result = Map.of(
                            "content", List.of(Map.of("type", "text", "text", "Rendered: " + renderId)),
                            "structuredContent", Map.of("id", renderId, "title", title, "height", 420)
                    );
                } else {
                    result = Map.of();
                }
                Map<String, Object> resp = Map.of("jsonrpc", "2.0", "id", idNode != null ? idNode : 1, "result", result);
                byte[] out = objectMapper.writeValueAsBytes(resp);
                exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
                exchange.sendResponseHeaders(200, out.length);
                try (OutputStream os = exchange.getResponseBody()) {
                    os.write(out);
                }
            } catch (Exception ex) {
                byte[] err = ("{\"error\":\"" + ex.getMessage() + "\"}").getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(500, err.length);
                try (OutputStream os = exchange.getResponseBody()) {
                    os.write(err);
                }
            } finally {
                exchange.close();
            }
        });
        server.start();
        return server;
    }
}
