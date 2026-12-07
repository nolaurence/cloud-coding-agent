package cn.nolaurence.proxy.agent.runtime.mcp;

import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Service;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 对应 apps/server/src/mcpApps.ts，提供 MCP Apps 工具元数据查询、工具调用、ui:// 资源读取与模型上下文同步。
 */
@Service
public class McpAppsBridgeService {

    private final AppStoreService store;
    private final ObjectMapper objectMapper;
    private final HttpClient httpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(15)).build();
    private final AtomicLong rpcId = new AtomicLong(0);
    private final Map<String, Map<String, Object>> modelContexts = new ConcurrentHashMap<>();

    public McpAppsBridgeService(AppStoreService store, ObjectMapper objectMapper) {
        this.store = store;
        this.objectMapper = objectMapper;
    }

    public Map<String, Object> toolInfo(String serverName, String toolName) {
        SettingsModels.McpServerConfig server = findServer(serverName);
        if (server == null || !"http".equals(server.type()) || server.url() == null) {
            return Map.of("callable", false, "readOnly", true);
        }
        JsonNode result = callHttpMcp(server, "tools/list", Map.of());
        if (result != null && result.path("tools").isArray()) {
            for (JsonNode tool : result.path("tools")) {
                if (toolName.equals(tool.path("name").asText())) {
                    boolean readOnly = tool.path("annotations").path("readOnlyHint").asBoolean(false);
                    Map<String, Object> info = new LinkedHashMap<>();
                    info.put("callable", true);
                    info.put("readOnly", readOnly);
                    if (tool.has("title")) {
                        info.put("title", tool.get("title").asText());
                    }
                    info.put("tool", tool);
                    return info;
                }
            }
        }
        return Map.of("callable", false, "readOnly", true);
    }

    public Map<String, Object> callTool(String serverName, String toolName, Map<String, Object> args) {
        SettingsModels.McpServerConfig server = requireHttpServer(serverName);
        JsonNode result = callHttpMcp(server, "tools/call", Map.of("name", toolName, "arguments", args != null ? args : Map.of()));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("content", result != null && result.has("content") ? result.get("content") : List.of());
        if (result != null && result.has("structuredContent")) {
            out.put("structuredContent", result.get("structuredContent"));
        }
        if (result != null && result.has("isError")) {
            out.put("isError", result.get("isError").asBoolean());
        }
        return out;
    }

    public Map<String, Object> readResource(String serverName, String uri) {
        SettingsModels.McpServerConfig server = requireHttpServer(serverName);
        JsonNode result = callHttpMcp(server, "resources/read", Map.of("uri", uri));
        return Map.of("contents", result != null && result.has("contents") ? result.get("contents") : List.of());
    }

    public void updateModelContext(String threadId, String activityId, Object content, Object structuredContent) {
        Map<String, Object> ctx = new LinkedHashMap<>();
        if (content != null) {
            ctx.put("content", content);
        }
        if (structuredContent != null) {
            ctx.put("structuredContent", structuredContent);
        }
        modelContexts.put(threadId + ":" + activityId, ctx);
    }

    public Map<String, Object> getModelContext(String threadId, String activityId) {
        return modelContexts.get(threadId + ":" + activityId);
    }

    private SettingsModels.McpServerConfig findServer(String name) {
        return store.getSettings().getMcpServers().stream()
                .filter(s -> s.enabled() && (s.name().equals(name) || s.id().equals(name)))
                .findFirst()
                .orElse(null);
    }

    private SettingsModels.McpServerConfig requireHttpServer(String name) {
        SettingsModels.McpServerConfig server = findServer(name);
        if (server == null || !"http".equals(server.type()) || server.url() == null || server.url().isBlank()) {
            throw new IllegalArgumentException("未找到可用的 HTTP MCP 服务器: " + name);
        }
        return server;
    }

    private JsonNode callHttpMcp(SettingsModels.McpServerConfig server, String method, Map<String, Object> params) {
        try {
            Map<String, Object> body = Map.of(
                    "jsonrpc", "2.0",
                    "id", rpcId.incrementAndGet(),
                    "method", method,
                    "params", params
            );
            HttpRequest.Builder req = HttpRequest.newBuilder(URI.create(server.url()))
                    .timeout(Duration.ofSeconds(30))
                    .header("Content-Type", "application/json")
                    .header("Accept", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(objectMapper.writeValueAsString(body), StandardCharsets.UTF_8));
            if (server.headers() != null) {
                server.headers().forEach(req::header);
            }
            HttpResponse<String> resp = httpClient.send(req.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
                throw new IllegalStateException("MCP 请求失败 (HTTP " + resp.statusCode() + ")");
            }
            JsonNode tree = objectMapper.readTree(resp.body());
            if (tree.has("error") && !tree.get("error").isNull()) {
                throw new IllegalStateException(tree.path("error").path("message").asText("MCP 调用失败"));
            }
            return tree.get("result");
        } catch (IllegalStateException ex) {
            throw ex;
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("MCP 调用被中断");
        } catch (Exception ex) {
            throw new IllegalStateException("MCP 通信异常: " + ex.getMessage());
        }
    }
}
