package cn.nolaurence.proxy.agent.hub;

import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.ThreadEventStoreService;
import cn.nolaurence.proxy.agent.runtime.mcp.McpAppsBridgeService;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Component;

import java.util.Map;
import java.util.Set;

/**
 * M4 WebSocket 指令处理器：MCP Apps 交互式代理（4 个指令）。
 */
@Component
public class McpAppWsHandler implements WsCommandHandler {

    private static final Set<String> TYPES = Set.of(
            "mcpApp.toolInfo",
            "mcpApp.callTool",
            "mcpApp.readResource",
            "mcpApp.updateModelContext"
    );

    private final AppStoreService store;
    private final ThreadEventStoreService eventStore;
    private final McpAppsBridgeService bridge;
    private final ObjectMapper objectMapper;

    public McpAppWsHandler(
            AppStoreService store,
            ThreadEventStoreService eventStore,
            McpAppsBridgeService bridge,
            ObjectMapper objectMapper
    ) {
        this.store = store;
        this.eventStore = eventStore;
        this.bridge = bridge;
        this.objectMapper = objectMapper;
    }

    @Override
    public Set<String> supportedTypes() {
        return TYPES;
    }

    @Override
    public Object handle(WsClientSession conn, String type, JsonNode msg, AgentWebSocketHub hub) {
        String threadId = msg.path("threadId").asText("");
        String activityId = msg.path("activityId").asText("");
        WorkspaceModels.ThreadMeta thread = store.findThread(threadId)
                .orElseThrow(() -> new IllegalArgumentException("会话不存在"));
        if (store.getThreadAccess(conn.getUser().username(), thread) == null) {
            throw new IllegalArgumentException("无权访问该会话");
        }
        String serverName = resolveActivityServer(threadId, activityId);

        return switch (type) {
            case "mcpApp.toolInfo" -> bridge.toolInfo(serverName, msg.path("name").asText(""));
            case "mcpApp.callTool" -> {
                Map<String, Object> args = msg.has("arguments") && msg.get("arguments").isObject()
                        ? objectMapper.convertValue(msg.get("arguments"), new TypeReference<>() {})
                        : Map.of();
                yield bridge.callTool(serverName, msg.path("name").asText(""), args);
            }
            case "mcpApp.readResource" -> bridge.readResource(serverName, msg.path("uri").asText(""));
            case "mcpApp.updateModelContext" -> {
                bridge.updateModelContext(
                        threadId,
                        activityId,
                        msg.has("content") ? msg.get("content") : null,
                        msg.has("structuredContent") ? msg.get("structuredContent") : null
                );
                yield null;
            }
            default -> throw new IllegalArgumentException("不支持的指令: " + type);
        };
    }

    private String resolveActivityServer(String threadId, String activityId) {
        for (JsonNode ev : eventStore.readEvents(threadId)) {
            JsonNode data = ev.path("data");
            if (activityId.equals(data.path("id").asText(""))) {
                String server = data.path("mcpApp").path("server").asText("");
                if (!server.isEmpty()) {
                    return server;
                }
            }
        }
        throw new IllegalArgumentException("未找到对应的 MCP App 工具活动");
    }
}
