package cn.nolaurence.proxy.agent.runtime.dsh;

import cn.nolaurence.proxy.agent.git.AuthenticatedGitService;
import cn.nolaurence.proxy.agent.persistence.entity.ThreadRuntimeStateEntity;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.runtime.AgentSession;
import cn.nolaurence.proxy.agent.runtime.RuntimeStateSnapshotService;
import cn.nolaurence.proxy.agent.runtime.SessionEventProjector;
import cn.nolaurence.proxy.agent.runtime.ThreadEventStoreService;
import cn.nolaurence.proxy.agent.runtime.render.HtmlRenderService;
import cn.nolaurence.proxy.agent.workspace.UploadService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.Stream;

/**
 * 对应 apps/server/src/dsh/dshClient.ts + dshEvents.ts + dshTrajectory.ts，
 * 驱动 `dsh --profile sdk` 子进程 stdio JSON-RPC，并将原生事件投影为应用 ThreadEvent 契约。
 */
@Service
public class DshEngineService {

    private static final Logger log = LoggerFactory.getLogger(DshEngineService.class);
    private static final int STDERR_TAIL_LINES = 20;

    private final ObjectMapper objectMapper;
    private final DshConfigGenerator configGenerator;
    private final RuntimeStateSnapshotService snapshotService;
    private final ThreadEventStoreService eventStoreService;
    private final HtmlRenderService htmlRenderService;
    private final AuthenticatedGitService authenticatedGitService;

    public DshEngineService(
            ObjectMapper objectMapper,
            DshConfigGenerator configGenerator,
            RuntimeStateSnapshotService snapshotService,
            ThreadEventStoreService eventStoreService,
            HtmlRenderService htmlRenderService,
            AuthenticatedGitService authenticatedGitService
    ) {
        this.objectMapper = objectMapper;
        this.configGenerator = configGenerator;
        this.snapshotService = snapshotService;
        this.eventStoreService = eventStoreService;
        this.htmlRenderService = htmlRenderService;
        this.authenticatedGitService = authenticatedGitService;
    }

    public AgentSession openSession(AgentSession.SessionStartOptions options) {
        return new DshSession(options);
    }

    public RuntimeModels.DshTrajectoryPage readTrajectoryPage(
            String threadId,
            Long beforeSeq,
            Long afterSeq,
            Integer limit,
            String knownRevision
    ) {
        List<JsonNode> rawEvents = eventStoreService.readEvents(threadId);
        int maxLimit = limit == null ? 200 : Math.max(1, Math.min(1000, limit));
        String revision = "v-" + rawEvents.size();
        if (knownRevision != null && knownRevision.equals(revision) && beforeSeq == null && afterSeq == null) {
            return new RuntimeModels.DshTrajectoryPage(List.of(), false, false, revision, Boolean.TRUE);
        }

        List<RuntimeModels.DshTrajectoryEvent> all = SessionEventProjector.projectCodexTrajectoryEvents(rawEvents, objectMapper);

        List<RuntimeModels.DshTrajectoryEvent> filtered = new ArrayList<>();
        for (RuntimeModels.DshTrajectoryEvent ev : all) {
            if (beforeSeq != null && ev.seq() >= beforeSeq) {
                continue;
            }
            if (afterSeq != null && ev.seq() <= afterSeq) {
                continue;
            }
            filtered.add(ev);
        }

        boolean hasMoreBefore = false;
        boolean hasMoreAfter = false;
        List<RuntimeModels.DshTrajectoryEvent> page;
        if (filtered.size() > maxLimit) {
            if (afterSeq != null) {
                page = filtered.subList(0, maxLimit);
                hasMoreAfter = true;
            } else {
                page = filtered.subList(filtered.size() - maxLimit, filtered.size());
                hasMoreBefore = true;
            }
        } else {
            page = filtered;
        }
        return new RuntimeModels.DshTrajectoryPage(page, hasMoreBefore, hasMoreAfter, revision, null);
    }

    private static boolean hasDshSession(Path homeDir, String sessionId) {
        Path sessionsRoot = homeDir.resolve("sessions");
        if (!Files.isDirectory(sessionsRoot)) {
            return false;
        }
        try (Stream<Path> workspaces = Files.list(sessionsRoot)) {
            return workspaces.anyMatch(dir -> Files.isDirectory(dir) && Files.exists(dir.resolve(sessionId)));
        } catch (IOException ignored) {
            return false;
        }
    }

    private static String extractTextBlocks(JsonNode contentNode) {
        if (contentNode == null || !contentNode.isArray()) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        for (JsonNode block : contentNode) {
            if ("text".equals(block.path("type").asText(""))) {
                sb.append(block.path("text").asText(""));
            }
        }
        return sb.toString();
    }

    private static String extractReasoningBlocks(JsonNode contentNode) {
        if (contentNode == null || !contentNode.isArray()) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        for (JsonNode block : contentNode) {
            if ("reasoning".equals(block.path("type").asText(""))) {
                sb.append(block.path("text").asText(""));
            }
        }
        return sb.toString();
    }

    private final class DshSession implements AgentSession {
        private final SessionStartOptions options;
        private final Path tempHome;
        private final Path cwdPath;
        private final AtomicBoolean running = new AtomicBoolean(false);
        private final AtomicBoolean closing = new AtomicBoolean(false);
        private final AtomicLong rpcId = new AtomicLong(0);
        private final Map<Long, CompletableFuture<JsonNode>> pending = new ConcurrentHashMap<>();
        private final Deque<String> stderrTail = new ArrayDeque<>();
        private final Map<String, RuntimeModels.ToolActivity> activeToolsByCallId = new ConcurrentHashMap<>();

        private volatile Process process;
        private volatile BufferedWriter stdin;
        private volatile HtmlRenderService.McpServerHandle htmlRenderServer;
        private volatile AuthenticatedGitService.McpServerHandle gitMcpServer;
        private volatile String activeTurnId;
        private volatile String activeMessageId;
        private volatile SettingsModels.ModelRef currentModel;
        private volatile String permissionMode;
        private volatile boolean snapshotLoaded = false;

        DshSession(SessionStartOptions options) {
            this.options = options;
            this.tempHome = snapshotService.tempHome("dsh", options.threadId());
            this.cwdPath = Path.of(options.cwd()).toAbsolutePath().normalize();
            this.currentModel = options.model();
            this.permissionMode = options.permissionMode() != null ? options.permissionMode() : "full";
            spawnRuntime();
        }

        private synchronized void spawnRuntime() {
            SettingsModels.ModelProviderConfig provider = options.provider();
            if (provider == null || provider.baseUrl() == null || provider.baseUrl().isBlank()) {
                throw new IllegalArgumentException("DSH 引擎需要选择已配置的自定义模型服务，不能使用 Codex 内置模型");
            }
            if ("azure".equalsIgnoreCase(provider.type())) {
                throw new IllegalArgumentException("DSH 引擎暂不支持 Azure 模型提供方，请改用 OpenAI 兼容或 Anthropic 提供方");
            }
            if (currentModel == null || currentModel.modelId() == null || currentModel.modelId().isBlank()) {
                throw new IllegalArgumentException("DSH 会话需要指定模型");
            }

            try {
                Files.createDirectories(tempHome);
                Files.createDirectories(cwdPath);
                if (!snapshotLoaded) {
                    ThreadRuntimeStateEntity saved = snapshotService.readState(options.threadId());
                    if (saved != null && "dsh".equals(saved.getRuntime())
                            && saved.getSnapshot() != null && saved.getSnapshot().length > 0) {
                        Path unpackTarget = snapshotService.hasTopLevelEntry(saved.getSnapshot(), "sessions")
                                ? tempHome
                                : tempHome.resolve("sessions");
                        snapshotService.unpackDirectory(saved.getSnapshot(), unpackTarget);
                    }
                    snapshotLoaded = true;
                }

                if (this.htmlRenderServer == null) {
                    this.htmlRenderServer = htmlRenderService.startHtmlRenderMcpServer(
                            options.threadId(),
                            cwdPath,
                            () -> "full".equals(this.permissionMode)
                    );
                }
                if (this.gitMcpServer == null && options.ownerUserId() != null && !options.ownerUserId().isBlank()) {
                    this.gitMcpServer = authenticatedGitService.startAuthenticatedGitMcpServer(
                            options.threadId(),
                            options.ownerUserId(),
                            cwdPath
                    );
                }

                List<SettingsModels.McpServerConfig> mcpServers = new ArrayList<>();
                mcpServers.add(new SettingsModels.McpServerConfig(
                        "cca-ui-render",
                        HtmlRenderService.CCA_UI_MCP_SERVER_NAME,
                        true,
                        "http",
                        null,
                        null,
                        null,
                        null,
                        this.htmlRenderServer.url(),
                        Map.of("Authorization", "Bearer " + this.htmlRenderServer.token()),
                        null,
                        120_000
                ));
                if (this.gitMcpServer != null) {
                    mcpServers.add(new SettingsModels.McpServerConfig(
                            "cca-authenticated-git",
                            AuthenticatedGitService.CCA_GIT_MCP_SERVER_NAME,
                            true,
                            "http",
                            null,
                            null,
                            null,
                            null,
                            this.gitMcpServer.url(),
                            Map.of("Authorization", "Bearer " + this.gitMcpServer.token()),
                            null,
                            130_000
                    ));
                }
                if (options.settings() != null && options.settings().getMcpServers() != null) {
                    mcpServers.addAll(options.settings().getMcpServers());
                }

                String systemInstructions = AuthenticatedGitService.AUTHENTICATED_GIT_SYSTEM_INSTRUCTIONS
                        + "\n"
                        + HtmlRenderService.HTML_RENDER_SYSTEM_INSTRUCTIONS;
                Path patchFile = configGenerator.prepareHomeAndPatch(
                        tempHome,
                        cwdPath.toString(),
                        permissionMode,
                        provider,
                        currentModel,
                        mcpServers,
                        systemInstructions
                );

                List<String> cmd = new ArrayList<>(DshConfigGenerator.resolveDshCommand());
                cmd.add("--profile");
                cmd.add("sdk");
                cmd.add("--patch");
                cmd.add(patchFile.toString());

                ProcessBuilder pb = new ProcessBuilder(cmd);
                pb.directory(cwdPath.toFile());
                Map<String, String> env = pb.environment();
                env.put("DSH_HOME", tempHome.toString());
                env.put("HOME", tempHome.toString());
                env.put("USERPROFILE", tempHome.toString());
                env.putAll(configGenerator.buildRuntimeCredentials(provider));

                synchronized (stderrTail) {
                    stderrTail.clear();
                }
                this.closing.set(false);
                Process started = pb.start();
                this.process = started;
                this.stdin = new BufferedWriter(new OutputStreamWriter(started.getOutputStream(), StandardCharsets.UTF_8));
                startStderrLoop(started);
                startReadLoop(started);
                startExitWatcher(started);

                ObjectNode initParams = objectMapper.createObjectNode();
                initParams.put("cwd", cwdPath.toString());
                initParams.put("provider", DshConfigGenerator.ROUTE_ID);
                initParams.put("model", currentModel.modelId());
                rpcRequest("initialize", initParams).get(30, TimeUnit.SECONDS);

                // 只有 DSH 原生会话目录真正落盘时才发 session/resume；首次会话由 session/prompt 创建
                if (hasDshSession(tempHome, options.threadId())) {
                    ObjectNode resumeParams = objectMapper.createObjectNode();
                    resumeParams.put("sessionId", options.threadId());
                    rpcRequest("session/resume", resumeParams).get(15, TimeUnit.SECONDS);
                }
            } catch (Exception ex) {
                log.error("DSH runtime startup failed for thread {}", options.threadId(), ex);
                destroyProcess();
                closeHtmlRenderServer();
                closeGitMcpServer();
                String detail = unwrapMessage(ex);
                throw new IllegalStateException("启动 DSH 运行时失败: " + (detail != null && !detail.isBlank() ? detail : ex.getClass().getSimpleName()), ex);
            }
        }

        private void startStderrLoop(Process proc) {
            Thread stderrReader = new Thread(() -> {
                try (BufferedReader br = new BufferedReader(new InputStreamReader(proc.getErrorStream(), StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = br.readLine()) != null) {
                        if (line.isBlank()) {
                            continue;
                        }
                        synchronized (stderrTail) {
                            if (stderrTail.size() >= STDERR_TAIL_LINES) {
                                stderrTail.removeFirst();
                            }
                            stderrTail.addLast(line);
                        }
                        log.debug("[dsh:{} stderr] {}", options.threadId(), line);
                    }
                } catch (IOException ignored) {
                    // process exited
                }
            }, "cca-dsh-stderr-" + options.threadId());
            stderrReader.setDaemon(true);
            stderrReader.start();
        }

        private void startReadLoop(Process proc) {
            Thread stdoutReader = new Thread(() -> {
                try (BufferedReader br = new BufferedReader(new InputStreamReader(proc.getInputStream(), StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = br.readLine()) != null) {
                        if (closing.get() || line.isBlank()) {
                            continue;
                        }
                        JsonNode msg = objectMapper.readTree(line);
                        handleMessage(msg);
                    }
                } catch (Exception ex) {
                    if (!closing.get()) {
                        failTransport("DSH 运行时断开: " + unwrapMessage(ex));
                    }
                }
            }, "cca-dsh-stdout-" + options.threadId());
            stdoutReader.setDaemon(true);
            stdoutReader.start();
        }

        private void startExitWatcher(Process proc) {
            Thread watcher = new Thread(() -> {
                try {
                    int code = proc.waitFor();
                    if (!closing.get() && proc == this.process) {
                        String tail = readStderrSummary();
                        String msg = "DSH 运行时进程已退出 (code=" + code + ")" + (tail.isEmpty() ? "" : ": " + tail);
                        failTransport(msg);
                    }
                } catch (InterruptedException ex) {
                    Thread.currentThread().interrupt();
                }
            }, "cca-dsh-exit-" + options.threadId());
            watcher.setDaemon(true);
            watcher.start();
        }

        private String readStderrSummary() {
            synchronized (stderrTail) {
                if (stderrTail.isEmpty()) {
                    return "";
                }
                // 优先取最后 5 行，便于定位报错
                List<String> lines = new ArrayList<>(stderrTail);
                int from = Math.max(0, lines.size() - 5);
                return String.join(" | ", lines.subList(from, lines.size()));
            }
        }

        private void failTransport(String message) {
            IllegalStateException err = new IllegalStateException(message);
            for (CompletableFuture<JsonNode> fut : pending.values()) {
                fut.completeExceptionally(err);
            }
            pending.clear();
            if (running.compareAndSet(true, false)) {
                String endedTurn = activeTurnId != null ? activeTurnId : "turn";
                activeTurnId = null;
                options.eventSink().accept(Map.of("kind", "error", "message", message));
                options.eventSink().accept(Map.of("kind", "turn.end", "turnId", endedTurn));
            }
        }

        private void handleMessage(JsonNode msg) {
            if (msg.has("method") && msg.get("method").isTextual()) {
                String method = msg.get("method").asText();
                JsonNode params = msg.path("params");
                if ("session.event".equals(method)) {
                    String notifSessionId = params.path("sessionId").asText("");
                    if (notifSessionId.isEmpty() || options.threadId().equals(notifSessionId)) {
                        JsonNode ev = params.has("event") && params.get("event").isObject()
                                ? params.get("event")
                                : params;
                        projectDshEvent(ev);
                    }
                } else if ("session.status".equals(method)) {
                    String notifSessionId = params.path("sessionId").asText("");
                    String status = params.path("status").asText("");
                    if ((notifSessionId.isEmpty() || options.threadId().equals(notifSessionId))
                            && "idle".equals(status)
                            && running.compareAndSet(true, false)) {
                        String endedTurn = activeTurnId != null ? activeTurnId : "turn";
                        activeTurnId = null;
                        persistSnapshot();
                        options.eventSink().accept(Map.of("kind", "turn.end", "turnId", endedTurn));
                    }
                }
                return;
            }
            if (msg.has("id") && msg.get("id").isIntegralNumber()) {
                CompletableFuture<JsonNode> fut = pending.remove(msg.get("id").asLong());
                if (fut != null) {
                    if (msg.has("error") && !msg.get("error").isNull()) {
                        fut.completeExceptionally(new IllegalStateException(
                                msg.path("error").path("message").asText("DSH RPC error")));
                    } else {
                        fut.complete(msg.path("result"));
                    }
                }
            }
        }

        private void projectDshEvent(JsonNode ev) {
            String type = ev.path("type").asText("");
            JsonNode data = ev.path("data");
            String turnId = activeTurnId != null ? activeTurnId : "turn";
            switch (type) {
                case "assistant/chunk" -> {
                    JsonNode chunk = data.path("chunk");
                    String chunkType = chunk.path("type").asText("");
                    String msgId = "step-" + data.path("turn").asText("0") + "-" + data.path("step").asText("0");
                    activeMessageId = msgId;
                    if ("text-delta".equals(chunkType)) {
                        String delta = chunk.path("text").asText("");
                        if (!delta.isEmpty()) {
                            options.eventSink().accept(Map.of(
                                    "kind", "assistant.delta", "messageId", msgId, "turnId", turnId, "delta", delta
                            ));
                        }
                    } else if ("reasoning-delta".equals(chunkType)) {
                        String delta = chunk.path("text").asText("");
                        if (!delta.isEmpty()) {
                            options.eventSink().accept(Map.of(
                                    "kind", "assistant.reasoning_delta", "messageId", msgId, "turnId", turnId, "delta", delta
                            ));
                        }
                    }
                }
                case "assistant/delta", "assistant.delta" -> {
                    String delta = data.path("delta").asText(data.path("text").asText(""));
                    if (!delta.isEmpty()) {
                        options.eventSink().accept(Map.of(
                                "kind", "assistant.delta", "messageId", ensureMessageId(), "turnId", turnId, "delta", delta
                        ));
                    }
                }
                case "reasoning/delta", "assistant.reasoning_delta" -> {
                    String delta = data.path("delta").asText(data.path("text").asText(""));
                    if (!delta.isEmpty()) {
                        options.eventSink().accept(Map.of(
                                "kind", "assistant.reasoning_delta", "messageId", ensureMessageId(), "turnId", turnId, "delta", delta
                        ));
                    }
                }
                case "assistant/message", "assistant.message" -> {
                    String content;
                    String reasoning = null;
                    String msgId;
                    if (data.has("message") && data.get("message").isObject()) {
                        JsonNode messageNode = data.get("message");
                        content = extractTextBlocks(messageNode.path("content"));
                        String r = extractReasoningBlocks(messageNode.path("content"));
                        if (!r.isEmpty()) {
                            reasoning = r;
                        }
                        msgId = "step-" + data.path("turn").asText("0") + "-" + data.path("step").asText("0");
                    } else {
                        content = data.path("content").asText(data.path("text").asText(""));
                        msgId = ensureMessageId();
                    }
                    if (!content.isEmpty() || (reasoning != null && !reasoning.isEmpty())) {
                        RuntimeModels.ChatMessage msg = new RuntimeModels.ChatMessage(
                                msgId, "assistant", content, null, null, reasoning, false, turnId, System.currentTimeMillis()
                        );
                        options.eventSink().accept(Map.of("kind", "assistant.message", "message", msg));
                    }
                    activeMessageId = null;
                }
                case "tool/call" -> {
                    String callId = data.path("callId").asText(UUID.randomUUID().toString());
                    String name = data.path("name").asText("tool");
                    String rawArgs = data.path("arguments").isTextual()
                            ? data.path("arguments").asText()
                            : data.path("arguments").toString();
                    long startedAt = System.currentTimeMillis();
                    RuntimeModels.ToolActivity act = new RuntimeModels.ToolActivity(
                            callId, turnId, name, "running", rawArgs, null, null, null, startedAt, null
                    );
                    activeToolsByCallId.put(callId, act);
                    options.eventSink().accept(Map.of("kind", "tool.start", "activity", act));
                }
                case "tool/result" -> {
                    JsonNode message = data.path("message");
                    String callId = message.path("toolCallId").asText("");
                    if (callId.isEmpty()) {
                        callId = message.path("source").path("callId").asText("");
                    }
                    JsonNode toolResultBlock = null;
                    if (message.path("content").isArray()) {
                        for (JsonNode block : message.path("content")) {
                            if ("tool-result".equals(block.path("type").asText(""))) {
                                toolResultBlock = block;
                                if (callId.isEmpty()) {
                                    callId = block.path("toolCallId").asText("");
                                }
                                break;
                            }
                        }
                    }
                    if (callId.isEmpty()) {
                        callId = data.path("callId").asText(UUID.randomUUID().toString());
                    }
                    RuntimeModels.ToolActivity started = activeToolsByCallId.remove(callId);
                    String name = started != null && started.toolName() != null && !started.toolName().isBlank()
                            ? started.toolName()
                            : data.path("name").asText("tool");
                    boolean isError = message.path("isError").asBoolean(false)
                            || data.path("isError").asBoolean(false)
                            || (data.has("error") && !data.get("error").isNull());
                    String output;
                    if (toolResultBlock != null) {
                        output = extractTextBlocks(toolResultBlock.path("content"));
                    } else if (message.isObject()) {
                        output = extractTextBlocks(message.path("content"));
                    } else {
                        output = data.path("output").asText(data.toString());
                    }
                    if (isError && output.isEmpty() && data.has("error") && data.get("error").isObject()) {
                        output = data.path("error").path("name").asText("Error")
                                + ": " + data.path("error").path("code").asText("failed");
                    }
                    RuntimeModels.HtmlRenderReference htmlRender = isError
                            ? null
                            : SessionEventProjector.extractHtmlRenderFromToolOutput(name, output, objectMapper);
                    long now = System.currentTimeMillis();
                    RuntimeModels.ToolActivity act = new RuntimeModels.ToolActivity(
                            callId,
                            turnId,
                            name,
                            isError ? "error" : "complete",
                            started != null ? started.args() : null,
                            output,
                            htmlRender,
                            null,
                            started != null ? started.startedAt() : now,
                            now
                    );
                    options.eventSink().accept(Map.of("kind", "tool.complete", "activity", act));
                }
                case "turn/end" -> {
                    JsonNode reason = data.path("reason");
                    if ("error".equals(reason.path("kind").asText(""))) {
                        String errMsg = reason.path("error").path("message").asText("DeepSeek Harness 回合失败");
                        options.eventSink().accept(Map.of("kind", "error", "message", errMsg));
                    }
                }
                default -> log.trace("DSH event: {}", type);
            }
        }

        private CompletableFuture<JsonNode> rpcRequest(String method, JsonNode params) {
            long id = rpcId.incrementAndGet();
            CompletableFuture<JsonNode> future = new CompletableFuture<>();
            pending.put(id, future);
            ObjectNode req = objectMapper.createObjectNode();
            req.put("jsonrpc", "2.0");
            req.put("id", id);
            req.put("method", method);
            req.set("params", params != null ? params : objectMapper.createObjectNode());
            writeLine(req, id, future);
            return future;
        }

        private synchronized void writeLine(JsonNode node, long id, CompletableFuture<JsonNode> future) {
            if (closing.get() || stdin == null) {
                pending.remove(id);
                future.completeExceptionally(new IllegalStateException("DSH 运行时连接已关闭"));
                return;
            }
            try {
                stdin.write(objectMapper.writeValueAsString(node));
                stdin.write('\n');
                stdin.flush();
            } catch (IOException ex) {
                pending.remove(id);
                future.completeExceptionally(new IllegalStateException("DSH stdin 写入失败: " + ex.getMessage(), ex));
            }
        }

        private String ensureMessageId() {
            if (activeMessageId == null) {
                activeMessageId = UUID.randomUUID().toString();
            }
            return activeMessageId;
        }

        private void persistSnapshot() {
            try {
                snapshotService.saveState(options.threadId(), "dsh", options.threadId(), cwdPath.toString(), tempHome.resolve("sessions"));
            } catch (Exception ex) {
                log.warn("DSH snapshot save failed: {}", ex.getMessage());
            }
        }

        private synchronized void destroyProcess() {
            closing.set(true);
            for (CompletableFuture<JsonNode> fut : pending.values()) {
                fut.cancel(true);
            }
            pending.clear();
            activeToolsByCallId.clear();
            Process proc = this.process;
            this.process = null;
            this.stdin = null;
            if (proc != null && proc.isAlive()) {
                proc.destroy();
                try {
                    if (!proc.waitFor(3, TimeUnit.SECONDS)) {
                        proc.destroyForcibly();
                    }
                } catch (InterruptedException ex) {
                    Thread.currentThread().interrupt();
                    proc.destroyForcibly();
                }
            }
        }

        @Override
        public String threadId() {
            return options.threadId();
        }

        @Override
        public String runtime() {
            return "dsh";
        }

        @Override
        public boolean isRunning() {
            return running.get();
        }

        @Override
        public CompletableFuture<Void> sendTurn(String turnId, RuntimeModels.TurnInput input) {
            if (process == null || !process.isAlive()) {
                spawnRuntime();
            }
            this.activeTurnId = turnId;
            this.activeMessageId = null;
            this.running.set(true);

            ObjectNode params = objectMapper.createObjectNode();
            params.put("sessionId", options.threadId());
            ArrayNode blocks = params.putArray("contentBlocks");
            ObjectNode textBlock = blocks.addObject();
            textBlock.put("type", "text");
            textBlock.put("text", input.text() != null ? input.text() : "");
            if (input.attachments() != null) {
                for (RuntimeModels.TurnAttachment attachment : input.attachments()) {
                    if (attachment == null || attachment.path() == null || attachment.path().isBlank()) {
                        continue;
                    }
                    ObjectNode refBlock = blocks.addObject();
                    refBlock.put("type", "text");
                    refBlock.put("text", UploadService.attachmentReferenceText(attachment.displayName(), attachment.path()));
                }
            }

            return rpcRequest("session/prompt", params)
                    .handle((res, err) -> {
                        if (err != null) {
                            running.set(false);
                            activeTurnId = null;
                            if (err instanceof RuntimeException re) {
                                throw re;
                            }
                            throw new IllegalStateException(unwrapMessage(err), err);
                        }
                        return (Void) null;
                    });
        }

        @Override
        public CompletableFuture<Void> interrupt() {
            // DSH SDK 协议无在途取消：按原版设计回收运行时子进程并保留会话日志续跑
            running.set(false);
            String endedTurn = activeTurnId != null ? activeTurnId : "turn";
            activeTurnId = null;
            persistSnapshot();
            destroyProcess();
            options.eventSink().accept(Map.of("kind", "turn.end", "turnId", endedTurn));
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletableFuture<RuntimeModels.ContextCompactionResult> compact() {
            return CompletableFuture.failedFuture(
                    new IllegalStateException("DeepSeek Harness 运行时暂不支持手动上下文压缩；压缩会在接近上限时自动执行")
            );
        }

        @Override
        public void updateModel(SettingsModels.ModelRef model) {
            this.currentModel = model;
            // 模型写入 --patch，切模型需重建子进程（下次 sendTurn 自动拉起并 session/resume）
            if (!running.get()) {
                persistSnapshot();
                destroyProcess();
            }
        }

        @Override
        public void updatePermissionMode(String permissionMode) {
            this.permissionMode = permissionMode;
            if (!running.get()) {
                persistSnapshot();
                destroyProcess();
            }
        }

        private void closeHtmlRenderServer() {
            HtmlRenderService.McpServerHandle ui = this.htmlRenderServer;
            this.htmlRenderServer = null;
            if (ui != null) {
                ui.close();
            }
        }

        private void closeGitMcpServer() {
            AuthenticatedGitService.McpServerHandle git = this.gitMcpServer;
            this.gitMcpServer = null;
            if (git != null) {
                git.close();
            }
        }

        @Override
        public void close() {
            running.set(false);
            persistSnapshot();
            destroyProcess();
            closeHtmlRenderServer();
            closeGitMcpServer();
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
