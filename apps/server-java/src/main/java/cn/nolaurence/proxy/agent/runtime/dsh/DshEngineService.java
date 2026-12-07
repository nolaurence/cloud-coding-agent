package cn.nolaurence.proxy.agent.runtime.dsh;

import cn.nolaurence.proxy.agent.persistence.entity.ThreadRuntimeStateEntity;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.runtime.AgentSession;
import cn.nolaurence.proxy.agent.runtime.RuntimeStateSnapshotService;
import cn.nolaurence.proxy.agent.runtime.ThreadEventStoreService;
import cn.nolaurence.proxy.agent.runtime.gateway.LlmGatewayService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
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
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 对应 apps/server/src/dsh/dshClient.ts + dshEvents.ts + dshTrajectory.ts，
 * 驱动 `dsh --profile sdk` 子进程 stdio JSON-RPC，并将原生事件投影为应用 ThreadEvent 契约。
 */
@Service
public class DshEngineService {

    private static final Logger log = LoggerFactory.getLogger(DshEngineService.class);

    private final ObjectMapper objectMapper;
    private final DshConfigGenerator configGenerator;
    private final LlmGatewayService gatewayService;
    private final RuntimeStateSnapshotService snapshotService;
    private final ThreadEventStoreService eventStoreService;

    public DshEngineService(
            ObjectMapper objectMapper,
            DshConfigGenerator configGenerator,
            LlmGatewayService gatewayService,
            RuntimeStateSnapshotService snapshotService,
            ThreadEventStoreService eventStoreService
    ) {
        this.objectMapper = objectMapper;
        this.configGenerator = configGenerator;
        this.gatewayService = gatewayService;
        this.snapshotService = snapshotService;
        this.eventStoreService = eventStoreService;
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

        List<RuntimeModels.DshTrajectoryEvent> all = new ArrayList<>(rawEvents.size());
        long seq = 0;
        for (JsonNode ev : rawEvents) {
            seq++;
            all.add(new RuntimeModels.DshTrajectoryEvent(
                    seq,
                    System.currentTimeMillis(),
                    ev.path("type").asText("event"),
                    ev.get("data")
            ));
        }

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

    private final class DshSession implements AgentSession {
        private final SessionStartOptions options;
        private final Path tempHome;
        private final AtomicBoolean running = new AtomicBoolean(false);
        private final AtomicBoolean closing = new AtomicBoolean(false);
        private final AtomicLong rpcId = new AtomicLong(0);
        private final Map<Long, CompletableFuture<JsonNode>> pending = new ConcurrentHashMap<>();

        private volatile Process process;
        private volatile BufferedWriter stdin;
        private volatile LlmGatewayService.GatewayHandle gateway;
        private volatile String nativeSessionId;
        private volatile String activeTurnId;
        private volatile String activeMessageId;
        private volatile SettingsModels.ModelRef currentModel;
        private volatile String permissionMode;

        DshSession(SessionStartOptions options) {
            this.options = options;
            this.tempHome = snapshotService.tempHome("dsh", options.threadId());
            this.currentModel = options.model();
            this.permissionMode = options.permissionMode() != null ? options.permissionMode() : "auto";
            spawnRuntime();
        }

        private synchronized void spawnRuntime() {
            try {
                Files.createDirectories(tempHome);
                ThreadRuntimeStateEntity saved = snapshotService.readState(options.threadId());
                if (saved != null && "dsh".equals(saved.getRuntime())) {
                    snapshotService.unpackDirectory(saved.getSnapshot(), tempHome);
                    this.nativeSessionId = saved.getNativeThreadId();
                }

                String gwUrl = "";
                String gwToken = "";
                if (options.provider() != null && options.provider().baseUrl() != null && !options.provider().baseUrl().isBlank()) {
                    this.gateway = gatewayService.startGateway(options.provider());
                    gwUrl = gateway.baseUrl();
                    gwToken = gateway.token();
                }

                Path patchFile = configGenerator.prepareHomeAndPatch(
                        tempHome,
                        options.cwd(),
                        permissionMode,
                        options.provider(),
                        currentModel,
                        gwUrl,
                        gwToken,
                        options.settings() != null ? options.settings().getMcpServers() : List.of()
                );

                List<String> cmd = new ArrayList<>(DshConfigGenerator.resolveDshCommand());
                cmd.add("--profile");
                cmd.add("sdk");
                cmd.add("--patch");
                cmd.add(patchFile.toString());

                ProcessBuilder pb = new ProcessBuilder(cmd);
                pb.directory(Path.of(options.cwd()).toFile());
                pb.environment().put("DSH_HOME", tempHome.toString());

                this.closing.set(false);
                this.process = pb.start();
                this.stdin = new BufferedWriter(new OutputStreamWriter(process.getOutputStream(), StandardCharsets.UTF_8));
                startReadLoop();

                ObjectNode initParams = objectMapper.createObjectNode();
                initParams.put("cwd", options.cwd());
                if (options.provider() != null) {
                    initParams.put("provider", DshConfigGenerator.ROUTE_ID);
                }
                if (currentModel != null && currentModel.modelId() != null) {
                    initParams.put("model", currentModel.modelId());
                }
                JsonNode initRes = rpcRequest("initialize", initParams).get(30, TimeUnit.SECONDS);
                if (nativeSessionId != null && !nativeSessionId.isBlank()) {
                    ObjectNode resumeParams = objectMapper.createObjectNode();
                    resumeParams.put("sessionId", nativeSessionId);
                    rpcRequest("session/resume", resumeParams).get(15, TimeUnit.SECONDS);
                } else {
                    this.nativeSessionId = initRes.path("sessionId").asText(options.threadId());
                }
            } catch (Exception ex) {
                destroyProcess();
                throw new IllegalStateException("启动 DSH 运行时失败: " + ex.getMessage(), ex);
            }
        }

        private void startReadLoop() {
            Thread stdoutReader = new Thread(() -> {
                try (BufferedReader br = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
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
                        running.set(false);
                        options.eventSink().accept(Map.of("kind", "error", "message", "DSH 运行时断开: " + ex.getMessage()));
                    }
                }
            }, "cca-dsh-stdout-" + options.threadId());
            stdoutReader.setDaemon(true);
            stdoutReader.start();
        }

        private void handleMessage(JsonNode msg) {
            if (msg.has("method") && msg.get("method").isTextual()) {
                String method = msg.get("method").asText();
                JsonNode params = msg.path("params");
                if ("session.event".equals(method)) {
                    projectDshEvent(params);
                } else if ("session.status".equals(method)) {
                    String status = params.path("status").asText("");
                    if ("idle".equals(status) && running.compareAndSet(true, false)) {
                        persistSnapshot();
                        options.eventSink().accept(Map.of("kind", "turn.end", "turnId", activeTurnId != null ? activeTurnId : "turn"));
                    }
                }
                return;
            }
            if (msg.has("id") && msg.get("id").isIntegralNumber()) {
                CompletableFuture<JsonNode> fut = pending.remove(msg.get("id").asLong());
                if (fut != null) {
                    if (msg.has("error") && !msg.get("error").isNull()) {
                        fut.completeExceptionally(new IllegalStateException(msg.path("error").path("message").asText("DSH RPC error")));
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
                    String content = data.path("content").asText(data.path("text").asText(""));
                    RuntimeModels.ChatMessage msg = new RuntimeModels.ChatMessage(
                            ensureMessageId(), "assistant", content, null, null, null, false, turnId, System.currentTimeMillis()
                    );
                    options.eventSink().accept(Map.of("kind", "assistant.message", "message", msg));
                    activeMessageId = null;
                }
                case "tool/call" -> {
                    String callId = data.path("callId").asText(UUID.randomUUID().toString());
                    String name = data.path("name").asText("tool");
                    RuntimeModels.ToolActivity act = new RuntimeModels.ToolActivity(
                            callId, turnId, name, "running", data.path("arguments").toString(), null, null, null, System.currentTimeMillis(), null
                    );
                    options.eventSink().accept(Map.of("kind", "tool.start", "activity", act));
                }
                case "tool/result" -> {
                    String callId = data.path("callId").asText(UUID.randomUUID().toString());
                    String name = data.path("name").asText("tool");
                    boolean isError = data.path("isError").asBoolean(false);
                    RuntimeModels.ToolActivity act = new RuntimeModels.ToolActivity(
                            callId, turnId, name, isError ? "error" : "complete", null, data.path("output").asText(data.toString()), null, null, System.currentTimeMillis(), System.currentTimeMillis()
                    );
                    options.eventSink().accept(Map.of("kind", "tool.complete", "activity", act));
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
            writeLine(req);
            return future;
        }

        private synchronized void writeLine(JsonNode node) {
            if (closing.get() || stdin == null) {
                return;
            }
            try {
                stdin.write(objectMapper.writeValueAsString(node));
                stdin.write('\n');
                stdin.flush();
            } catch (IOException ex) {
                log.warn("DSH stdin write failed: {}", ex.getMessage());
            }
        }

        private String ensureMessageId() {
            if (activeMessageId == null) {
                activeMessageId = UUID.randomUUID().toString();
            }
            return activeMessageId;
        }

        private void persistSnapshot() {
            if (nativeSessionId != null) {
                try {
                    snapshotService.saveState(options.threadId(), "dsh", nativeSessionId, options.cwd(), tempHome);
                } catch (Exception ex) {
                    log.warn("DSH snapshot save failed: {}", ex.getMessage());
                }
            }
        }

        private void destroyProcess() {
            closing.set(true);
            for (CompletableFuture<JsonNode> fut : pending.values()) {
                fut.cancel(true);
            }
            pending.clear();
            if (process != null && process.isAlive()) {
                process.destroy();
                try {
                    if (!process.waitFor(3, TimeUnit.SECONDS)) {
                        process.destroyForcibly();
                    }
                } catch (InterruptedException ex) {
                    Thread.currentThread().interrupt();
                    process.destroyForcibly();
                }
            }
            if (gateway != null) {
                gateway.close();
                gateway = null;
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
            params.put("prompt", input.text() != null ? input.text() : "");
            return rpcRequest("session/prompt", params).thenApply(ignored -> null);
        }

        @Override
        public CompletableFuture<Void> interrupt() {
            // DSH SDK 协议无在途取消：按原版设计回收运行时子进程并保留会话日志续跑
            running.set(false);
            persistSnapshot();
            destroyProcess();
            options.eventSink().accept(Map.of("kind", "turn.end", "turnId", activeTurnId != null ? activeTurnId : "turn"));
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletableFuture<RuntimeModels.ContextCompactionResult> compact() {
            return CompletableFuture.completedFuture(new RuntimeModels.ContextCompactionResult(0, 0, null));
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
            destroyProcess();
        }
    }
}
