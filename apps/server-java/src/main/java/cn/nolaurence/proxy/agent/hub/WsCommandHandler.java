package cn.nolaurence.proxy.agent.hub;

import com.fasterxml.jackson.databind.JsonNode;

import java.util.Set;

/**
 * 模块化 WebSocket 指令处理器接口，按业务域解耦 71 个指令。
 */
public interface WsCommandHandler {

    Set<String> supportedTypes();

    /**
     * 处理单条 WS 指令，返回值将作为 reply.data（可为 null）。
     */
    Object handle(WsClientSession conn, String type, JsonNode msg, AgentWebSocketHub hub) throws Exception;
}
