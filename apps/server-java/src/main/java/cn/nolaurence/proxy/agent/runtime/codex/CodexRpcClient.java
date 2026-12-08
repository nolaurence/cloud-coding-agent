package cn.nolaurence.proxy.agent.runtime.codex;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BiConsumer;
import java.util.function.BiFunction;
import java.util.function.Consumer;
import java.util.regex.Pattern;

/**
 * 对应 apps/server/src/codexRpc.ts，驱动 `codex app-server --listen stdio://` 双向 JSON-RPC 子进程。
 */
public class CodexRpcClient implements AutoCloseable {

    private static final Logger log = LoggerFactory.getLogger(CodexRpcClient.class);
    private static final List<String> DISABLED_FEATURES = List.of("plugins", "remote_plugin", "plugin_sharing");
    private static final Pattern STORAGE_FULL_PATTERN = Pattern.compile(
            "no space left on device|disk quota exceeded|\\bENOSPC\\b|\\bEDQUOT\\b|os error (?:28|122)\\b",
            Pattern.CASE_INSENSITIVE
    );

    private final ObjectMapper objectMapper;
    private final AtomicLong idGenerator = new AtomicLong(0);
    private final Map<Long, CompletableFuture<JsonNode>> pending = new ConcurrentHashMap<>();
    private final List<BiConsumer<String, JsonNode>> notificationListeners = new CopyOnWriteArrayList<>();
    private final AtomicBoolean closing = new AtomicBoolean(false);

    private volatile Process process;
    private volatile BufferedWriter stdinWriter;
    private volatile Consumer<Throwable> failureListener = err -> {};
    private volatile BiFunction<String, JsonNode, CompletableFuture<JsonNode>> requestHandler =
            (method, params) -> CompletableFuture.failedFuture(new UnsupportedOperationException("Unsupported Codex request: " + method));

    public CodexRpcClient(ObjectMapper objectMapper) {
        this.objectMapper = objectMapper;
    }

    public void onNotification(BiConsumer<String, JsonNode> listener) {
        notificationListeners.add(listener);
    }

    public void onRequest(BiFunction<String, JsonNode, CompletableFuture<JsonNode>> handler) {
        this.requestHandler = handler;
    }

    public void onFailure(Consumer<Throwable> handler) {
        this.failureListener = handler;
    }

    public static List<String> resolveCodexCommand() {
        return resolveCodexCommand(Path.of("").toAbsolutePath().normalize());
    }

    public static List<String> resolveCodexCommand(Path startDir) {
        String custom = System.getenv("CCA_CODEX_PATH");
        if (custom != null && !custom.isBlank()) {
            return List.of(custom.trim());
        }
        // 自动探测仓库 node_modules/@openai/codex/bin/codex.js（兼容容器 WORKDIR /app 等浅层目录）
        Path base = startDir != null ? startDir.toAbsolutePath().normalize() : null;
        for (int depth = 0; depth < 3 && base != null; depth++, base = base.getParent()) {
            Path loader = base.resolve("node_modules").resolve("@openai").resolve("codex").resolve("bin").resolve("codex.js");
            if (Files.isRegularFile(loader)) {
                return List.of("node", loader.toString());
            }
        }
        return List.of("codex");
    }

    public void start(Path cwd, Map<String, String> env) throws Exception {
        List<String> cmd = new ArrayList<>(resolveCodexCommand());
        cmd.add("app-server");
        for (String feature : DISABLED_FEATURES) {
            cmd.add("--disable");
            cmd.add(feature);
        }
        cmd.add("--listen");
        cmd.add("stdio://");

        ProcessBuilder pb = new ProcessBuilder(cmd);
        pb.directory(cwd.toFile());
        if (env != null) {
            pb.environment().putAll(env);
        }
        this.process = pb.start();
        this.stdinWriter = new BufferedWriter(new OutputStreamWriter(process.getOutputStream(), StandardCharsets.UTF_8));

        AtomicBoolean storageFull = new AtomicBoolean(false);
        startStderrPump(storageFull);
        startStdoutPump();
        startExitWatcher(storageFull);

        ObjectNode initParams = objectMapper.createObjectNode();
        ObjectNode clientInfo = initParams.putObject("clientInfo");
        clientInfo.put("name", "cloud-coding-agent");
        clientInfo.put("version", "0.1.0");
        initParams.putObject("capabilities").put("experimentalApi", true);

        request("initialize", initParams).get(30, TimeUnit.SECONDS);
        notify("initialized", objectMapper.createObjectNode());
    }

    public CompletableFuture<JsonNode> request(String method, JsonNode params) {
        long id = idGenerator.incrementAndGet();
        CompletableFuture<JsonNode> future = new CompletableFuture<>();
        pending.put(id, future);
        ObjectNode msg = objectMapper.createObjectNode();
        msg.put("id", id);
        msg.put("method", method);
        msg.set("params", params != null ? params : objectMapper.createObjectNode());
        writeLine(msg);
        return future;
    }

    public void notify(String method, JsonNode params) {
        ObjectNode msg = objectMapper.createObjectNode();
        msg.put("method", method);
        msg.set("params", params != null ? params : objectMapper.createObjectNode());
        writeLine(msg);
    }

    private synchronized void writeLine(JsonNode message) {
        if (closing.get() || stdinWriter == null) {
            return;
        }
        try {
            stdinWriter.write(objectMapper.writeValueAsString(message));
            stdinWriter.write('\n');
            stdinWriter.flush();
        } catch (IOException ex) {
            fail(ex);
        }
    }

    private void startStdoutPump() {
        Thread reader = new Thread(() -> {
            try (BufferedReader br = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) {
                    if (closing.get() || line.isBlank()) {
                        continue;
                    }
                    JsonNode msg = objectMapper.readTree(line);
                    handleIncoming(msg);
                }
            } catch (Exception ex) {
                if (!closing.get()) {
                    fail(ex);
                }
            }
        }, "cca-codex-stdout");
        reader.setDaemon(true);
        reader.start();
    }

    private void startStderrPump(AtomicBoolean storageFull) {
        Thread stderr = new Thread(() -> {
            StringBuilder tail = new StringBuilder();
            try (BufferedReader br = new BufferedReader(new InputStreamReader(process.getErrorStream(), StandardCharsets.UTF_8))) {
                char[] buf = new char[1024];
                int n;
                while ((n = br.read(buf)) != -1) {
                    tail.append(buf, 0, n);
                    if (STORAGE_FULL_PATTERN.matcher(tail).find()) {
                        storageFull.set(true);
                    }
                    if (tail.length() > 128) {
                        tail.delete(0, tail.length() - 64);
                    }
                }
            } catch (IOException ignored) {
                // process exited
            }
        }, "cca-codex-stderr");
        stderr.setDaemon(true);
        stderr.start();
    }

    private void startExitWatcher(AtomicBoolean storageFull) {
        Thread watcher = new Thread(() -> {
            try {
                int code = process.waitFor();
                if (!closing.get()) {
                    String msg = storageFull.get()
                            ? "服务端磁盘空间或存储配额不足，请释放空间后重试"
                            : "Codex exited: " + code;
                    fail(new IllegalStateException(msg));
                }
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
            }
        }, "cca-codex-exit");
        watcher.setDaemon(true);
        watcher.start();
    }

    private void handleIncoming(JsonNode msg) {
        if (msg.has("method") && msg.get("method").isTextual()) {
            String method = msg.get("method").asText();
            JsonNode params = msg.has("params") ? msg.get("params") : objectMapper.createObjectNode();
            if (msg.has("id") && !msg.get("id").isNull()) {
                JsonNode reqId = msg.get("id");
                requestHandler.apply(method, params).whenComplete((result, error) -> {
                    ObjectNode resp = objectMapper.createObjectNode();
                    resp.set("id", reqId);
                    if (error != null) {
                        ObjectNode err = resp.putObject("error");
                        err.put("code", -32603);
                        err.put("message", error.getMessage() != null ? error.getMessage() : "Tool execution failed");
                    } else {
                        resp.set("result", result != null ? result : objectMapper.createObjectNode());
                    }
                    writeLine(resp);
                });
            } else {
                for (BiConsumer<String, JsonNode> listener : notificationListeners) {
                    try {
                        listener.accept(method, params);
                    } catch (Exception ex) {
                        log.debug("Codex notification handler error: {}", ex.getMessage());
                    }
                }
            }
            return;
        }
        if (msg.has("id") && msg.get("id").isIntegralNumber()) {
            long id = msg.get("id").asLong();
            CompletableFuture<JsonNode> future = pending.remove(id);
            if (future != null) {
                if (msg.has("error") && !msg.get("error").isNull()) {
                    future.completeExceptionally(new IllegalStateException(
                            msg.path("error").path("message").asText("Codex RPC error")
                    ));
                } else {
                    future.complete(msg.has("result") ? msg.get("result") : objectMapper.createObjectNode());
                }
            }
        }
    }

    private void fail(Throwable error) {
        for (CompletableFuture<JsonNode> future : pending.values()) {
            future.completeExceptionally(error);
        }
        pending.clear();
        failureListener.accept(error);
    }

    @Override
    public void close() {
        closing.set(true);
        for (CompletableFuture<JsonNode> future : pending.values()) {
            future.cancel(true);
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
    }
}
