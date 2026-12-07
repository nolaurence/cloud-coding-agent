package cn.nolaurence.proxy.agent.hub;

import cn.nolaurence.proxy.agent.connector.ConnectorManagerService;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.stereotype.Component;

import java.util.Set;

/**
 * M5 WebSocket 指令处理器：连接器状态查询（connectors.status）。
 */
@Component
public class ConnectorWsHandler implements WsCommandHandler {

    private final ConnectorManagerService connectorManager;

    public ConnectorWsHandler(ConnectorManagerService connectorManager) {
        this.connectorManager = connectorManager;
    }

    @Override
    public Set<String> supportedTypes() {
        return Set.of("connectors.status");
    }

    @Override
    public Object handle(WsClientSession conn, String type, JsonNode msg, AgentWebSocketHub hub) {
        AgentWebSocketHub.requireAdmin(conn);
        return connectorManager.getStatusesForOwner(conn.getUser().username());
    }
}
