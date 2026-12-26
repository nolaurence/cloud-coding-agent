package cn.nolaurence.proxy.agent.runtime.codex;

import cn.nolaurence.proxy.agent.config.CcaProperties;
import cn.nolaurence.proxy.agent.git.AuthenticatedGitService;
import cn.nolaurence.proxy.agent.persistence.entity.ThreadRuntimeStateEntity;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.runtime.AgentSession;
import cn.nolaurence.proxy.agent.runtime.RuntimeStateSnapshotService;
import cn.nolaurence.proxy.agent.runtime.SessionEventProjector;
import cn.nolaurence.proxy.agent.runtime.gateway.LlmGatewayService;
import cn.nolaurence.proxy.agent.runtime.render.HtmlRenderService;
import cn.nolaurence.proxy.agent.workspace.UploadService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;

/**
 * 对应 apps/server/src/codex.ts，实现基于 Codex app-server 的 AgentSession 生命周期与事件投影。
 */
@Service
public class CodexEngineService {

    private static final Logger log = LoggerFactory.getLogger(CodexEngineService.class);
    private static final int MAX_CONTEXT_OUTPUT_RESERVE_TOKENS = 16_000;
    private static final Pattern LOCAL_IMAGE_PATH_PATTERN = Pattern.compile("\\.(?:png|jpe?g|gif|webp)$", Pattern.CASE_INSENSITIVE);

    private final ObjectMapper objectMapper;
    private final LlmGatewayService gatewayService;
    private final RuntimeStateSnapshotService snapshotService;
    private final HtmlRenderService htmlRenderService;
    private final AuthenticatedGitService authenticatedGitService;
    private final CcaProperties properties;

    public CodexEngineService(
            ObjectMapper objectMapper,
            LlmGatewayService gatewayService,
            RuntimeStateSnapshotService snapshotService,
            HtmlRenderService htmlRenderService,
            AuthenticatedGitService authenticatedGitService,
            CcaProperties properties
    ) {
        this.objectMapper = objectMapper;
        this.gatewayService = gatewayService;
        this.snapshotService = snapshotService;
        this.htmlRenderService = htmlRenderService;
        this.authenticatedGitService = authenticatedGitService;
        this.properties = properties;
    }

    public AgentSession openSession(AgentSession.SessionStartOptions options) {
        return new CodexSession(options);
    }

    static String codexConfigToml(LlmGatewayService.GatewayHandle gateway) {
        StringBuilder sb = new StringBuilder();
        if (gateway != null) {
            sb.append("model_provider = \"cca\"\n\n");
        }
        sb.append("[features]\n");
        sb.append("plugins = false\n");
        sb.append("remote_plugin = false\n");
        sb.append("plugin_sharing = false\n");
        if (gateway != null) {
            sb.append("\n[model_providers.cca]\n");
            sb.append("name = \"CCA\"\n");
            sb.append("base_url = ").append(tomlString(gateway.baseUrl())).append('\n');
            sb.append("wire_api = \"responses\"\n");
            sb.append("experimental_bearer_token = ").append(tomlString(gateway.token())).append('\n');
            sb.append("supports_websockets = false\n");
            sb.append("request_max_retries = 0\n");
            sb.append("stream_max_retries = 0\n");
        }
        return sb.toString();
    }

    private static String tomlString(String value) {
        String escaped = value
                .replace("\\", "\\\\")
                .replace("\"", "\\\"")
                .replace("\n", "\\n")
                .replace("\r", "\\r");
        return "\"" + escaped + "\"";
    }

    private static String normalizeEffort(String effort, String agentMode) {
        if ("ultra".equals(agentMode)) {
            return "xhigh";
        }
        if (effort == null || effort.isBlank()) {
            return null;
        }
        return "max".equals(effort) ? "xhigh" : effort;
    }

    private final class CodexSession implements AgentSession {
        private final SessionStartOptions options;
        private final Path tempHome;
        private final Path cwdPath;
        private final AtomicBoolean running = new AtomicBoolean(false);
        private final CodexRpcClient rpc;
        private final Map<String, RuntimeModels.ToolActivity> activeToolsById = new ConcurrentHashMap<>();
        private final java.util.Set<String> interruptedNativeTurnIds = ConcurrentHashMap.newKeySet();
        private LlmGatewayService.GatewayHandle gateway;
        private HtmlRenderService.McpServerHandle htmlRenderServer;
        private AuthenticatedGitService.McpServerHandle gitMcpServer;
        private volatile String nativeThreadId;
        private volatile String nativeTurnId;
        private volatile CompletableFuture<String> startingNativeTurnId;
        private volatile String activeTurnId;
        private volatile String activeMessageId;
        private volatile SettingsModels.ModelRef currentModel;
        private volatile String permissionMode;

        CodexSession(SessionStartOptions options) {
            this.options = options;
            this.tempHome = snapshotService.tempHome("codex", options.threadId());
            this.cwdPath = Path.of(options.cwd()).toAbsolutePath().normalize();
            this.currentModel = options.model();
            this.permissionMode = options.permissionMode() != null ? options.permissionMode() : "full";
            this.rpc = new CodexRpcClient(objectMapper);
            initializeProcess();
        }

        private void initializeProcess() {
            try {
                Files.createDirectories(tempHome);
                Files.createDirectories(cwdPath);
                copyNativeAuthIfPresent();

                ThreadRuntimeStateEntity saved = snapshotService.readState(options.threadId());
                if (saved != null && "codex".equals(saved.getRuntime())) {
                    if (saved.getSnapshot() != null && saved.getSnapshot().length > 0) {
                        Path unpackTarget = snapshotService.hasTopLevelEntry(saved.getSnapshot(), "sessions")
                                ? tempHome
                                : tempHome.resolve("sessions");
                        snapshotService.unpackDirectory(saved.getSnapshot(), unpackTarget);
                    }
                    this.nativeThreadId = saved.getNativeThreadId();
                }

                SettingsModels.ModelProviderConfig provider = options.provider();
                if (provider != null) {
                    if ("anthropic".equalsIgnoreCase(provider.type())) {
                        throw new IllegalArgumentException(
                                "Codex 引擎需要 OpenAI 兼容的 Responses 或 Chat Completions 接口，暂不支持原生 Anthropic 提供方；请改用 DSH 引擎"
                        );
                    }
                    if (provider.baseUrl() != null && !provider.baseUrl().isBlank()) {
                        this.gateway = gatewayService.startGateway(provider);
                    }
                }

                this.htmlRenderServer = htmlRenderService.startHtmlRenderMcpServer(
                        options.threadId(),
                        cwdPath,
                        () -> "full".equals(this.permissionMode)
                );
                if (options.ownerUserId() != null && !options.ownerUserId().isBlank()) {
                    this.gitMcpServer = authenticatedGitService.startAuthenticatedGitMcpServer(
                            options.threadId(),
                            options.ownerUserId(),
                            cwdPath
                    );
                }

                // 必须写入 $CODEX_HOME/config.toml，Codex 0.167+ 按此选择 model_provider 与本地网关，不会读取 OPENAI_BASE_URL
                Files.writeString(tempHome.resolve("config.toml"), codexConfigToml(this.gateway), StandardCharsets.UTF_8);

                Map<String, String> env = new LinkedHashMap<>();
                env.put("CODEX_HOME", tempHome.toString());
                env.put("HOME", tempHome.toString());
                env.put("USERPROFILE", tempHome.toString());

                rpc.onNotification(this::handleNotification);
                rpc.onRequest(this::handleServerRequest);
                rpc.onFailure(err -> {
                    running.set(false);
                    nativeTurnId = null;
                    CompletableFuture<String> pendingStart = startingNativeTurnId;
                    startingNativeTurnId = null;
                    if (pendingStart != null && !pendingStart.isDone()) {
                        pendingStart.completeExceptionally(err);
                    }
                    emit(Map.of("kind", "error", "message", err.getMessage() != null ? err.getMessage() : "Codex 运行异常"));
                    if (activeTurnId != null) {
                        String ended = activeTurnId;
                        activeTurnId = null;
                        emit(Map.of("kind", "turn.end", "turnId", ended));
                    }
                });

                rpc.start(cwdPath, env);

                ObjectNode common = buildCommonThreadParams();
                JsonNode resp;
                if (nativeThreadId != null && !nativeThreadId.isBlank()) {
                    ObjectNode resumeParams = common.deepCopy();
                    resumeParams.put("threadId", nativeThreadId);
                    try {
                        resp = rpc.request("thread/resume", resumeParams).get(30, TimeUnit.SECONDS);
                    } catch (Exception resumeEx) {
                        String msg = unwrapMessage(resumeEx);
                        if (msg != null && msg.contains("no rollout found")) {
                            ObjectNode startParams = common.deepCopy();
                            startParams.put("experimentalRawEvents", false);
                            resp = rpc.request("thread/start", startParams).get(30, TimeUnit.SECONDS);
                        } else {
                            throw resumeEx;
                        }
                    }
                } else {
                    ObjectNode startParams = common.deepCopy();
                    startParams.put("experimentalRawEvents", false);
                    resp = rpc.request("thread/start", startParams).get(30, TimeUnit.SECONDS);
                }
                this.nativeThreadId = resp.path("thread").path("id")
                        .asText(resp.path("threadId").asText(UUID.randomUUID().toString()));
                persistSnapshot();
            } catch (Exception ex) {
                log.error("Codex session startup failed for thread {}", options.threadId(), ex);
                close();
                String msg = unwrapMessage(ex);
                throw new IllegalStateException("启动 Codex 会话失败: " + (msg != null && !msg.isBlank() ? msg : ex.getClass().getSimpleName()), ex);
            }
        }

        private void copyNativeAuthIfPresent() throws IOException {
            Path authSrc = properties.dataDirPath().resolve("codex-home").resolve("auth.json");
            Path authDst = tempHome.resolve("auth.json");
            if (Files.isRegularFile(authSrc)) {
                Files.copy(authSrc, authDst, StandardCopyOption.REPLACE_EXISTING);
            } else {
                Files.deleteIfExists(authDst);
            }
        }

        private ObjectNode buildCommonThreadParams() {
            String approvalPolicy;
            String sandbox;
            String approvalsReviewer;
            switch (permissionMode != null ? permissionMode : "full") {
                case "request" -> {
                    approvalPolicy = "on-request";
                    sandbox = "workspace-write";
                    approvalsReviewer = "user";
                }
                case "auto" -> {
                    approvalPolicy = "on-request";
                    sandbox = "workspace-write";
                    approvalsReviewer = "auto_review";
                }
                default -> {
                    approvalPolicy = "never";
                    sandbox = "danger-full-access";
                    approvalsReviewer = "user";
                }
            }

            ObjectNode overrides = objectMapper.createObjectNode();
            overrides.put("approval_policy", approvalPolicy);
            overrides.put("sandbox_mode", sandbox);
            overrides.put("approvals_reviewer", approvalsReviewer);
            overrides.put("web_search", "disabled");
            overrides.put("show_raw_agent_reasoning", true);

            ObjectNode features = overrides.putObject("features");
            features.put("multi_agent", false);
            features.put("image_generation", false);
            features.put("plugins", false);
            features.put("remote_plugin", false);
            features.put("plugin_sharing", false);

            ObjectNode projects = overrides.putObject("projects");
            projects.putObject(cwdPath.toString()).put("trust_level", "untrusted");

            ObjectNode mcpServers = overrides.putObject("mcp_servers");
            if (options.settings() != null && options.settings().getMcpServers() != null) {
                for (SettingsModels.McpServerConfig server : options.settings().getMcpServers()) {
                    if (!server.enabled()) {
                        continue;
                    }
                    String key = server.name() != null && !server.name().isBlank() ? server.name() : server.id();
                    ObjectNode entry = mcpServers.putObject(key);
                    entry.put("enabled", true);
                    if (server.timeout() != null && server.timeout() > 0) {
                        entry.put("tool_timeout_sec", server.timeout() / 1000.0);
                    }
                    if ("http".equals(server.type())) {
                        entry.put("url", server.url() != null ? server.url() : "");
                        ObjectNode headers = entry.putObject("http_headers");
                        if (server.headers() != null) {
                            server.headers().forEach(headers::put);
                        }
                    } else {
                        entry.put("command", server.command() != null ? server.command() : "");
                        ArrayNode args = entry.putArray("args");
                        if (server.args() != null) {
                            server.args().forEach(args::add);
                        }
                        ObjectNode envNode = entry.putObject("env");
                        if (server.env() != null) {
                            server.env().forEach(envNode::put);
                        }
                        if (server.cwd() != null && !server.cwd().isBlank()) {
                            entry.put("cwd", server.cwd());
                        }
                    }
                }
            }

            if (htmlRenderServer != null) {
                ObjectNode ccaUi = mcpServers.putObject(HtmlRenderService.CCA_UI_MCP_SERVER_NAME);
                ccaUi.put("enabled", true);
                ccaUi.put("url", htmlRenderServer.url());
                ccaUi.put("tool_timeout_sec", 120.0);
                ccaUi.putObject("http_headers").put("Authorization", "Bearer " + htmlRenderServer.token());
            }
            if (gitMcpServer != null) {
                ObjectNode ccaGit = mcpServers.putObject(AuthenticatedGitService.CCA_GIT_MCP_SERVER_NAME);
                ccaGit.put("enabled", true);
                ccaGit.put("url", gitMcpServer.url());
                ccaGit.put("tool_timeout_sec", 130.0);
                ccaGit.putObject("http_headers").put("Authorization", "Bearer " + gitMcpServer.token());
            }

            if (gateway != null) {
                overrides.put("model_provider", "cca");
                ObjectNode ccaProvider = overrides.putObject("model_providers").putObject("cca");
                ccaProvider.put("name", "CCA");
                ccaProvider.put("base_url", gateway.baseUrl());
                ccaProvider.put("wire_api", "responses");
                ccaProvider.put("experimental_bearer_token", gateway.token());
                ccaProvider.put("supports_websockets", false);
                ccaProvider.put("request_max_retries", 0);
                ccaProvider.put("stream_max_retries", 0);
            }

            Integer contextWindow = resolveContextWindow();
            if (contextWindow != null && contextWindow > 0) {
                overrides.put("model_context_window", contextWindow);
                int reserve = Math.min(MAX_CONTEXT_OUTPUT_RESERVE_TOKENS, contextWindow / 10);
                overrides.put("model_auto_compact_token_limit", Math.max(1, contextWindow - reserve));
            }

            String effort = normalizeEffort(currentModel != null ? currentModel.reasoningEffort() : null, options.agentMode());
            if (effort != null) {
                overrides.put("model_reasoning_effort", effort);
            }

            ObjectNode common = objectMapper.createObjectNode();
            common.put("cwd", cwdPath.toString());
            if (currentModel != null && currentModel.modelId() != null && !currentModel.modelId().isBlank()) {
                common.put("model", currentModel.modelId());
            }
            common.put("approvalPolicy", approvalPolicy);
            common.put("sandbox", sandbox);
            common.put("approvalsReviewer", approvalsReviewer);
            common.set("config", overrides);
            common.put(
                    "developerInstructions",
                    AuthenticatedGitService.AUTHENTICATED_GIT_SYSTEM_INSTRUCTIONS
                            + "\n"
                            + HtmlRenderService.HTML_RENDER_SYSTEM_INSTRUCTIONS
            );
            if (gateway != null) {
                common.put("modelProvider", "cca");
            }
            return common;
        }

        private Integer resolveContextWindow() {
            if (options.provider() == null || options.provider().models() == null || currentModel == null) {
                return null;
            }
            for (SettingsModels.ModelEntry entry : options.provider().models()) {
                if (entry.id().equals(currentModel.modelId()) && entry.contextWindowTokens() != null && entry.contextWindowTokens() > 0) {
                    return entry.contextWindowTokens();
                }
            }
            return null;
        }

        private CompletableFuture<JsonNode> handleServerRequest(String method, JsonNode params) {
            if ("item/permissions/requestApproval".equals(method)) {
                if ("full".equals(permissionMode)) {
                    ObjectNode res = objectMapper.createObjectNode();
                    res.set("permissions", params.has("permissions") ? params.get("permissions") : objectMapper.createObjectNode());
                    res.put("scope", "turn");
                    return CompletableFuture.completedFuture(res);
                }
                String reqId = params.path("approvalId").asText(UUID.randomUUID().toString());
                String reason = params.path("reason").asText("");
                RuntimeModels.PermissionRequest req = new RuntimeModels.PermissionRequest(
                        reqId, "permissions", null, params.path("cwd").asText(cwdPath.toString()), reason.isEmpty() ? null : reason
                );
                return options.permissionHandler().apply(req).thenApply(decision -> {
                    ObjectNode res = objectMapper.createObjectNode();
                    res.set("permissions", "accept".equals(decision) && params.has("permissions")
                            ? params.get("permissions") : objectMapper.createObjectNode());
                    res.put("scope", "turn");
                    return res;
                });
            }
            if (method.contains("Approval") || method.contains("approval") || method.contains("permission")) {
                if ("full".equals(permissionMode)) {
                    ObjectNode res = objectMapper.createObjectNode();
                    res.put("decision", "accept");
                    return CompletableFuture.completedFuture(res);
                }
                String reqId = params.path("approvalId").asText(UUID.randomUUID().toString());
                String kind = method.toLowerCase().contains("file") ? "file" : "command";
                String command = params.path("command").asText(params.path("parsedCmd").asText(""));
                String reason = params.path("reason").asText("");
                RuntimeModels.PermissionRequest req = new RuntimeModels.PermissionRequest(
                        reqId, kind, command.isEmpty() ? null : command, params.path("cwd").asText(cwdPath.toString()), reason.isEmpty() ? null : reason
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
            String notifThreadId = params.path("threadId").asText("");
            if (!notifThreadId.isEmpty() && nativeThreadId != null && !nativeThreadId.equals(notifThreadId)) {
                return;
            }
            String turnId = activeTurnId != null ? activeTurnId : "turn";
            switch (method) {
                case "turn/started" -> {
                    String startedNativeTurnId = params.path("turn").path("id").asText("");
                    if (!startedNativeTurnId.isEmpty()) {
                        this.nativeTurnId = startedNativeTurnId;
                        CompletableFuture<String> pendingStart = this.startingNativeTurnId;
                        if (pendingStart != null && !pendingStart.isDone()) {
                            pendingStart.complete(startedNativeTurnId);
                        }
                    }
                }
                case "item/agentMessage/delta" -> {
                    String delta = params.path("delta").asText("");
                    if (!delta.isEmpty()) {
                        String msgId = params.path("itemId").asText("");
                        if (msgId.isEmpty()) {
                            msgId = ensureMessageId();
                        } else {
                            activeMessageId = msgId;
                        }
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
                case "item/started" -> handleItem(params.path("item"), false, turnId);
                case "item/completed" -> handleItem(params.path("item"), true, turnId);
                case "error" -> {
                    if (!params.path("willRetry").asBoolean(false)) {
                        String message = params.path("error").path("message").asText(
                                params.path("message").asText("Codex 执行出错"));
                        emit(Map.of("kind", "error", "message", message));
                    }
                }
                case "turn/completed" -> {
                    JsonNode turn = params.path("turn");
                    String completedNativeTurnId = turn.path("id").asText("");
                    if (!completedNativeTurnId.isEmpty() && interruptedNativeTurnIds.remove(completedNativeTurnId)) {
                        log.debug("Ignoring stale turn/completed for interrupted Codex turn {}", completedNativeTurnId);
                        break;
                    }
                    String expectedNative = this.nativeTurnId;
                    if (!completedNativeTurnId.isEmpty()
                            && expectedNative != null
                            && !expectedNative.isBlank()
                            && !expectedNative.equals(completedNativeTurnId)) {
                        log.debug("Ignoring mismatched turn/completed {} while active native turn is {}",
                                completedNativeTurnId, expectedNative);
                        break;
                    }
                    if (!running.compareAndSet(true, false)) {
                        break;
                    }
                    if ("failed".equals(turn.path("status").asText(""))) {
                        String errMsg = turn.path("error").path("message").asText("Codex 回合执行失败");
                        emit(Map.of("kind", "error", "message", errMsg));
                    }
                    activeTurnId = null;
                    nativeTurnId = null;
                    CompletableFuture<String> pendingStart = startingNativeTurnId;
                    startingNativeTurnId = null;
                    if (pendingStart != null && !pendingStart.isDone()) {
                        pendingStart.complete(null);
                    }
                    persistSnapshot();
                    emit(Map.of("kind", "turn.end", "turnId", turnId));
                }
                default -> log.trace("Unhandled Codex notification: {}", method);
            }
        }

        private void handleItem(JsonNode item, boolean done, String turnId) {
            if (item == null || !item.isObject()) {
                return;
            }
            String itemType = item.path("type").asText("");
            if (itemType.isEmpty() || "userMessage".equals(itemType) || "contextCompaction".equals(itemType) || "reasoning".equals(itemType)) {
                return;
            }
            if ("agentMessage".equals(itemType)) {
                if (done) {
                    String msgId = item.path("id").asText("");
                    if (msgId.isEmpty()) {
                        msgId = ensureMessageId();
                    }
                    String text = item.path("text").asText("");
                    RuntimeModels.ChatMessage message = new RuntimeModels.ChatMessage(
                            msgId, "assistant", text, null, null, null, false, turnId, System.currentTimeMillis()
                    );
                    emit(Map.of("kind", "assistant.message", "message", message));
                    activeMessageId = null;
                }
                return;
            }

            String toolName = mapCodexToolName(itemType, item);
            if (toolName == null) {
                return;
            }
            String id = item.path("id").asText(UUID.randomUUID().toString());
            if (!done) {
                long startedAt = System.currentTimeMillis();
                String startArgs = "mcpToolCall".equals(itemType) && item.has("arguments")
                        ? item.get("arguments").toString()
                        : item.toString();
                RuntimeModels.ToolActivity act = new RuntimeModels.ToolActivity(
                        id, turnId, toolName, "running", startArgs, null, null, null, startedAt, null
                );
                activeToolsById.put(id, act);
                emit(Map.of("kind", "tool.start", "activity", act));
            } else {
                String statusStr = item.path("status").asText("");
                boolean failed = "failed".equals(statusStr) || "declined".equals(statusStr)
                        || (item.has("success") && !item.get("success").asBoolean(true))
                        || (item.has("exitCode") && item.get("exitCode").isNumber() && item.get("exitCode").asInt(0) != 0);
                String output = extractCodexToolOutput(itemType, item, failed);
                if (output.length() > 16_000) {
                    output = output.substring(0, 16_000);
                }
                RuntimeModels.HtmlRenderReference htmlRender = failed
                        ? null
                        : SessionEventProjector.extractHtmlRenderFromToolOutput(toolName, output, objectMapper);
                RuntimeModels.ToolActivity started = activeToolsById.remove(id);
                String args = started != null && started.args() != null ? started.args() : item.toString();
                long now = System.currentTimeMillis();
                RuntimeModels.ToolActivity act = new RuntimeModels.ToolActivity(
                        id,
                        turnId,
                        toolName,
                        failed ? "error" : "complete",
                        args,
                        output,
                        htmlRender,
                        null,
                        started != null ? started.startedAt() : now,
                        now
                );
                emit(Map.of("kind", "tool.complete", "activity", act));
            }
        }

        private String extractCodexToolOutput(String itemType, JsonNode item, boolean failed) {
            if (item.has("aggregatedOutput") && item.get("aggregatedOutput").isTextual()) {
                return item.get("aggregatedOutput").asText();
            }
            if ("mcpToolCall".equals(itemType)) {
                if (!failed && item.has("result") && !item.get("result").isNull()) {
                    JsonNode res = item.get("result");
                    return res.isTextual() ? res.asText() : res.toString();
                }
                if (failed && item.has("error") && !item.get("error").isNull()) {
                    JsonNode err = item.get("error");
                    return err.isObject() && err.has("message") ? err.path("message").asText() : err.toString();
                }
            }
            return item.toString();
        }

        private String mapCodexToolName(String itemType, JsonNode item) {
            return switch (itemType) {
                case "commandExecution" -> "bash";
                case "fileChange" -> "apply_patch";
                case "mcpToolCall" -> {
                    String server = item.path("server").asText("");
                    String tool = item.path("tool").asText(itemType);
                    yield server.isEmpty() ? tool : (server + "/" + tool);
                }
                case "dynamicToolCall", "collabAgentToolCall" -> item.path("tool").asText(itemType);
                case "webSearch" -> "web_search";
                case "imageView" -> "view_image";
                case "imageGeneration" -> "image_generation";
                default -> null;
            };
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
                    snapshotService.saveState(options.threadId(), "codex", nativeThreadId, cwdPath.toString(), tempHome.resolve("sessions"));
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

        private ArrayNode buildInputItems(RuntimeModels.TurnInput input) {
            ArrayNode items = objectMapper.createArrayNode();
            ObjectNode textItem = items.addObject();
            textItem.put("type", "text");
            textItem.put("text", input.text() != null ? input.text() : "");
            textItem.putArray("text_elements");
            if (input.attachments() != null) {
                for (RuntimeModels.TurnAttachment attachment : input.attachments()) {
                    if (attachment == null || attachment.path() == null || attachment.path().isBlank()) {
                        continue;
                    }
                    if (LOCAL_IMAGE_PATH_PATTERN.matcher(attachment.path()).find()) {
                        ObjectNode imgItem = items.addObject();
                        imgItem.put("type", "localImage");
                        imgItem.put("path", attachment.path());
                    } else {
                        Path fileName = Path.of(attachment.path()).getFileName();
                        String mentionName = attachment.displayName() != null && !attachment.displayName().isBlank()
                                ? attachment.displayName()
                                : (fileName != null ? fileName.toString() : "附件");
                        ObjectNode mentionItem = items.addObject();
                        mentionItem.put("type", "mention");
                        mentionItem.put("name", mentionName);
                        mentionItem.put("path", attachment.path());

                        ObjectNode refItem = items.addObject();
                        refItem.put("type", "text");
                        refItem.put("text", UploadService.attachmentReferenceText(attachment.displayName(), attachment.path()));
                        refItem.putArray("text_elements");
                    }
                }
            }
            return items;
        }

        @Override
        public CompletableFuture<Void> sendTurn(String turnId, RuntimeModels.TurnInput input) {
            this.activeTurnId = turnId;
            this.activeMessageId = null;
            this.nativeTurnId = null;
            CompletableFuture<String> startFuture = new CompletableFuture<>();
            this.startingNativeTurnId = startFuture;
            this.running.set(true);
            ObjectNode params = objectMapper.createObjectNode();
            params.put("threadId", nativeThreadId);
            if (currentModel != null && currentModel.modelId() != null && !currentModel.modelId().isBlank()) {
                params.put("model", currentModel.modelId());
                String effort = normalizeEffort(currentModel.reasoningEffort(), options.agentMode());
                if (effort != null) {
                    params.put("effort", effort);
                }
            }
            params.set("input", buildInputItems(input));
            return rpc.request("turn/start", params)
                    .handle((res, err) -> {
                        if (err != null) {
                            running.set(false);
                            activeTurnId = null;
                            nativeTurnId = null;
                            startingNativeTurnId = null;
                            startFuture.completeExceptionally(err);
                            if (err instanceof RuntimeException re) {
                                throw re;
                            }
                            throw new IllegalStateException(unwrapMessage(err), err);
                        }
                        if (res != null) {
                            String startedId = res.path("turn").path("id").asText(res.path("turnId").asText(""));
                            if (!startedId.isEmpty()) {
                                this.nativeTurnId = startedId;
                                startFuture.complete(startedId);
                            }
                        }
                        return (Void) null;
                    });
        }

        @Override
        public boolean supportsNativeSteer() {
            return true;
        }

        @Override
        public CompletableFuture<Void> steerTurn(RuntimeModels.TurnInput input) {
            if (!running.get() || nativeThreadId == null) {
                return CompletableFuture.failedFuture(new IllegalStateException("NO_ACTIVE_TURN"));
            }
            String currentNative = this.nativeTurnId;
            CompletableFuture<String> turnIdFuture;
            if (currentNative != null && !currentNative.isBlank()) {
                turnIdFuture = CompletableFuture.completedFuture(currentNative);
            } else if (this.startingNativeTurnId != null) {
                turnIdFuture = this.startingNativeTurnId.orTimeout(5, TimeUnit.SECONDS);
            } else {
                return CompletableFuture.failedFuture(new IllegalStateException("NO_ACTIVE_TURN"));
            }
            return turnIdFuture.thenCompose(expectedTurnId -> {
                if (!running.get() || expectedTurnId == null || expectedTurnId.isBlank()) {
                    return CompletableFuture.failedFuture(new IllegalStateException("NO_ACTIVE_TURN"));
                }
                ObjectNode params = objectMapper.createObjectNode();
                params.put("threadId", nativeThreadId);
                params.put("expectedTurnId", expectedTurnId);
                params.set("input", buildInputItems(input));
                return rpc.request("turn/steer", params).thenApply(res -> (Void) null);
            });
        }

        @Override
        public CompletableFuture<Void> interrupt() {
            String endedTurnId = this.activeTurnId;
            String currentNative = this.nativeTurnId;
            boolean wasRunning = running.compareAndSet(true, false);
            this.activeTurnId = null;
            this.nativeTurnId = null;
            CompletableFuture<String> pendingStart = this.startingNativeTurnId;
            this.startingNativeTurnId = null;
            if (pendingStart != null && !pendingStart.isDone()) {
                pendingStart.complete(null);
            }
            if (currentNative != null && !currentNative.isBlank()) {
                interruptedNativeTurnIds.add(currentNative);
            }
            if (nativeThreadId == null) {
                if (wasRunning) {
                    emit(Map.of("kind", "turn.end", "turnId", endedTurnId != null ? endedTurnId : "turn"));
                }
                return CompletableFuture.completedFuture(null);
            }
            ObjectNode params = objectMapper.createObjectNode();
            params.put("threadId", nativeThreadId);
            if (currentNative != null && !currentNative.isBlank()) {
                params.put("turnId", currentNative);
            }
            return rpc.request("turn/interrupt", params).handle((res, err) -> {
                if (wasRunning) {
                    emit(Map.of("kind", "turn.end", "turnId", endedTurnId != null ? endedTurnId : "turn"));
                }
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
            activeToolsById.clear();
            persistSnapshot();
            rpc.close();
            if (htmlRenderServer != null) {
                htmlRenderServer.close();
                htmlRenderServer = null;
            }
            if (gitMcpServer != null) {
                gitMcpServer.close();
                gitMcpServer = null;
            }
            if (gateway != null) {
                gateway.close();
                gateway = null;
            }
        }
    }

    private static String unwrapMessage(Throwable ex) {
        Throwable cur = ex;
        while (cur.getCause() != null && (cur instanceof java.util.concurrent.ExecutionException
                || cur instanceof java.util.concurrent.CompletionException)) {
            cur = cur.getCause();
        }
        return cur.getMessage() != null ? cur.getMessage() : cur.toString();
    }
}
