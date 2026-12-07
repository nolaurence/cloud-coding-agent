package cn.nolaurence.proxy.agent.runtime.codex;

import cn.nolaurence.proxy.agent.persistence.entity.ThreadRuntimeStateEntity;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.runtime.AgentSession;
import cn.nolaurence.proxy.agent.runtime.RuntimeStateSnapshotService;
import cn.nolaurence.proxy.agent.runtime.gateway.LlmGatewayService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 对应 apps/server/src/codex.ts，实现基于 Codex app-server 的 AgentSession 生命周期与事件投影。
 */
@Service
public class CodexEngineService {

    private static final Logger log = LoggerFactory.getLogger(CodexEngineService.class);

    private final ObjectMapper objectMapper;
    private final LlmGatewayService gatewayService;
    private final RuntimeStateSnapshotService snapshotService;

    public CodexEngineService(
            ObjectMapper objectMapper,
            LlmGatewayService gatewayService,
            RuntimeStateSnapshotService snapshotService
    ) {
        this.objectMapper = objectMapper;
        this.gatewayService = gatewayService;
        this.snapshotService = snapshotService;
    }

    public AgentSession openSession(AgentSession.SessionStartOptions options) {
        return new CodexSession(options);
    }

    private final class CodexSession implements AgentSession {
        private final SessionStartOptions options;
        private final Path tempHome;
        private final AtomicBoolean running = new AtomicBoolean(false);
        private final CodexRpcClient rpc;
        private LlmGatewayService.GatewayHandle gateway;
        private volatile String nativeThreadId;
        private volatile String activeTurnId;
        private volatile String activeMessageId;
        private volatile SettingsModels.ModelRef currentModel;
        private volatile String permissionMode;

        CodexSession(SessionStartOptions options) {
            this.options = options;
            this.tempHome = snapshotService.tempHome("codex", options.threadId());
            this.currentModel = options.model();
            this.permissionMode = options.permissionMode() != null ? options.permissionMode() : "auto";
            this.rpc = new CodexRpcClient(objectMapper);
            initializeProcess();
        }

        private void initializeProcess() {
            try {
                Files.createDirectories(tempHome);
                ThreadRuntimeStateEntity saved = snapshotService.readState(options.threadId());
                if (saved != null && "codex".equals(saved.getRuntime())) {
                    snapshotService.unpackDirectory(saved.getSnapshot(), tempHome);
                    this.nativeThreadId = saved.getNativeThreadId();
                }

                Map<String, String> env = new LinkedHashMap<>();
                env.put("CODEX_HOME", tempHome.toString());
                if (options.provider() != null && options.provider().baseUrl() != null && !options.provider().baseUrl().isBlank()) {
                    this.gateway = gatewayService.startGateway(options.provider());
                    env.put("OPENAI_BASE_URL", gateway.baseUrl());
                    env.put("OPENAI_API_KEY", gateway.token());
                }

                rpc.onNotification(this::handleNotification);
                rpc.onRequest(this::handleServerRequest);
                rpc.onFailure(err -> {
                    running.set(false);
                    emit(Map.of("kind", "error", "message", err.getMessage() != null ? err.getMessage() : "Codex 运行异常"));
                });

                rpc.start(Path.of(options.cwd()), env);

                if (nativeThreadId != null && !nativeThreadId.isBlank()) {
                    ObjectNode resumeParams = objectMapper.createObjectNode();
                    resumeParams.put("threadId", nativeThreadId);
                    resumeParams.put("cwd", options.cwd());
                    applyPermissionSettings(resumeParams);
                    rpc.request("thread/resume", resumeParams).get();
                } else {
                    ObjectNode startParams = objectMapper.createObjectNode();
                    startParams.put("cwd", options.cwd());
                    if (currentModel != null && currentModel.modelId() != null) {
                        startParams.put("model", currentModel.modelId());
                    }
                    applyPermissionSettings(startParams);
                    JsonNode resp = rpc.request("thread/start", startParams).get();
                    this.nativeThreadId = resp.path("thread").path("id").asText(resp.path("threadId").asText(UUID.randomUUID().toString()));
                }
            } catch (Exception ex) {
                close();
                throw new IllegalStateException("启动 Codex 会话失败: " + ex.getMessage(), ex);
            }
        }

        private void applyPermissionSettings(ObjectNode target) {
            switch (permissionMode) {
                case "full" -> {
                    target.put("approvalPolicy", "never");
                    target.put("sandbox", "danger-full-access");
                }
                case "request" -> {
                    target.put("approvalPolicy", "on-request");
                    target.put("sandbox", "workspace-write");
                }
                default -> {
                    target.put("approvalPolicy", "on-request");
                    target.put("sandbox", "workspace-write");
                }
            }
        }

        private CompletableFuture<JsonNode> handleServerRequest(String method, JsonNode params) {
            if (method.contains("Approval") || method.contains("approval") || method.contains("permission")) {
                String reqId = UUID.randomUUID().toString();
                String kind = method.toLowerCase().contains("file") ? "file" : "command";
                String command = params.path("command").asText(params.path("parsedCmd").asText(""));
                String reason = params.path("reason").asText("");
                RuntimeModels.PermissionRequest req = new RuntimeModels.PermissionRequest(
                        reqId, kind, command.isEmpty() ? null : command, options.cwd(), reason.isEmpty() ? null : reason
                );
                return options.permissionHandler().apply(req).thenApply(decision -> {
                    ObjectNode res = objectMapper.createObjectNode();
                    res.put("decision", "accept".equals(decision) ? "accept" : "decline");
                    return res;
                });
            }
            return CompletableFuture.completedFuture(objectMapper.createObjectNode());
        }

        private void handleNotification(String method, JsonNode params) {
            String turnId = activeTurnId != null ? activeTurnId : "turn";
            switch (method) {
                case "item/agentMessage/delta" -> {
                    String delta = params.path("delta").asText("");
                    if (!delta.isEmpty()) {
                        String msgId = ensureMessageId();
                        emit(Map.of("kind", "assistant.delta", "messageId", msgId, "turnId", turnId, "delta", delta));
                    }
                }
                case "item/reasoning/summaryTextDelta", "item/reasoning/textDelta" -> {
                    String delta = params.path("delta").asText("");
                    if (!delta.isEmpty()) {
                        String msgId = ensureMessageId();
                        emit(Map.of("kind", "assistant.reasoning_delta", "messageId", msgId, "turnId", turnId, "delta", delta));
                    }
                }
                case "item/started" -> {
                    JsonNode item = params.path("item");
                    String itemType = item.path("type").asText("");
                    if (!"agentMessage".equals(itemType) && !"reasoning".equals(itemType) && !itemType.isEmpty()) {
                        String id = item.path("id").asText(UUID.randomUUID().toString());
                        RuntimeModels.ToolActivity act = new RuntimeModels.ToolActivity(
                                id, turnId, itemType, "running", item.toString(), null, null, null, System.currentTimeMillis(), null
                        );
                        emit(Map.of("kind", "tool.start", "activity", act));
                    }
                }
                case "item/completed" -> {
                    JsonNode item = params.path("item");
                    String itemType = item.path("type").asText("");
                    if ("agentMessage".equals(itemType)) {
                        String msgId = ensureMessageId();
                        String text = item.path("text").asText("");
                        RuntimeModels.ChatMessage message = new RuntimeModels.ChatMessage(
                                msgId, "assistant", text, null, null, null, false, turnId, System.currentTimeMillis()
                        );
                        emit(Map.of("kind", "assistant.message", "message", message));
                        activeMessageId = null;
                    } else if (!"reasoning".equals(itemType) && !itemType.isEmpty()) {
                        String id = item.path("id").asText(UUID.randomUUID().toString());
                        RuntimeModels.ToolActivity act = new RuntimeModels.ToolActivity(
                                id, turnId, itemType, "complete", null, item.toString(), null, null, System.currentTimeMillis(), System.currentTimeMillis()
                        );
                        emit(Map.of("kind", "tool.complete", "activity", act));
                    }
                }
                case "turn/completed" -> {
                    running.set(false);
                    persistSnapshot();
                    emit(Map.of("kind", "turn.end", "turnId", turnId));
                }
                default -> log.trace("Unhandled Codex notification: {}", method);
            }
        }

        private String ensureMessageId() {
            if (activeMessageId == null) {
                activeMessageId = UUID.randomUUID().toString();
            }
            return activeMessageId;
        }

        private void emit(Map<String, Object> event) {
            options.eventSink().accept(event);
        }

        private void persistSnapshot() {
            if (nativeThreadId != null) {
                try {
                    snapshotService.saveState(options.threadId(), "codex", nativeThreadId, options.cwd(), tempHome);
                } catch (Exception ex) {
                    log.warn("Codex snapshot save failed for {}: {}", options.threadId(), ex.getMessage());
                }
            }
        }

        @Override
        public String threadId() {
            return options.threadId();
        }

        @Override
        public String runtime() {
            return "codex";
        }

        @Override
        public boolean isRunning() {
            return running.get();
        }

        @Override
        public CompletableFuture<Void> sendTurn(String turnId, RuntimeModels.TurnInput input) {
            this.activeTurnId = turnId;
            this.activeMessageId = null;
            this.running.set(true);
            ObjectNode params = objectMapper.createObjectNode();
            params.put("threadId", nativeThreadId);
            if (currentModel != null && currentModel.modelId() != null) {
                params.put("model", currentModel.modelId());
                if (currentModel.reasoningEffort() != null) {
                    params.put("effort", currentModel.reasoningEffort());
                }
            }
            ArrayNode items = params.putArray("input");
            ObjectNode textItem = items.addObject();
            textItem.put("type", "text");
            textItem.put("text", input.text() != null ? input.text() : "");
            return rpc.request("turn/start", params).thenApply(ignored -> null);
        }

        @Override
        public CompletableFuture<Void> interrupt() {
            if (nativeThreadId == null) {
                running.set(false);
                return CompletableFuture.completedFuture(null);
            }
            ObjectNode params = objectMapper.createObjectNode();
            params.put("threadId", nativeThreadId);
            return rpc.request("turn/interrupt", params).handle((res, err) -> {
                running.set(false);
                return null;
            });
        }

        @Override
        public CompletableFuture<RuntimeModels.ContextCompactionResult> compact() {
            ObjectNode params = objectMapper.createObjectNode();
            params.put("threadId", nativeThreadId);
            return rpc.request("thread/compact/start", params)
                    .thenApply(res -> new RuntimeModels.ContextCompactionResult(
                            res.path("tokensRemoved").asInt(0),
                            res.path("messagesRemoved").asInt(0),
                            null
                    ));
        }

        @Override
        public void updateModel(SettingsModels.ModelRef model) {
            this.currentModel = model;
        }

        @Override
        public void updatePermissionMode(String permissionMode) {
            this.permissionMode = permissionMode;
        }

        @Override
        public void close() {
            running.set(false);
            persistSnapshot();
            rpc.close();
            if (gateway != null) {
                gateway.close();
            }
        }
    }
}
