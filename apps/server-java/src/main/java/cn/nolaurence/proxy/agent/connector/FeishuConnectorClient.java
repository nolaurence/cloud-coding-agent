package cn.nolaurence.proxy.agent.connector;

import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.net.URLDecoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 飞书开放平台长连接客户端（对齐 apps/server/src/connectors/feishu.ts）。
 *
 * <p>零额外 Maven 依赖，直接遵循飞书官方 SDK 长连接协议：
 * <ol>
 *   <li>调用 {@code POST /callback/ws/endpoint} 换取 WSS 长连接地址与心跳配置；</li>
 *   <li>通过 JDK 17 {@link WebSocket} 收发 {@link FeishuFrameCodec} 二进制帧，支持心跳保活、3 秒内 ACK 应答、分片重组与自动重连；</li>
 *   <li>通过 {@code tenant_access_token} 缓存与 {@code POST /open-apis/im/v1/messages} 分片回传消息。</li>
 * </ol>
 */
public class FeishuConnectorClient implements ConnectorClient {

    private static final Logger log = LoggerFactory.getLogger(FeishuConnectorClient.class);

    public static final String DEFAULT_BASE_URL = "https://open.feishu.cn";
    private static final int CHUNK_SIZE = 4_000;
    private static final long DEFAULT_PING_INTERVAL_SEC = 120L;
    private static final long MIN_PING_INTERVAL_SEC = 10L;
    private static final long FRAGMENT_TTL_MS = 5 * 60_000L;
    private static final long[] RECONNECT_DELAYS_MS = {2_000L, 5_000L, 10_000L, 30_000L, 60_000L};
    private static final Set<Integer> TOKEN_EXPIRED_CODES = Set.of(99991661, 99991663, 99991664, 99991668);
    private static final Duration HTTP_TIMEOUT = Duration.ofSeconds(15);
    private static final byte[] ACK_OK_PAYLOAD = "{\"code\":200,\"headers\":{},\"data\":\"\"}"
            .getBytes(StandardCharsets.UTF_8);

    private final SettingsModels.ConnectorConfig config;
    private final Callbacks callbacks;
    private final ObjectMapper objectMapper;
    private final HttpClient httpClient;
    private final String baseUrl;

    private final ScheduledExecutorService scheduler;
    private final ExecutorService dispatchExecutor;
    private final Object tokenLock = new Object();
    private final Map<String, FragmentBucket> fragmentCache = new ConcurrentHashMap<>();
    private final AtomicLong pingSeq = new AtomicLong(1L);
    private final AtomicBoolean connecting = new AtomicBoolean(false);

    private volatile String tenantAccessToken = "";
    private volatile long tokenExpiresAt = 0L;
    private volatile WebSocket socket = null;
    private volatile int serviceId = 0;
    private volatile long pingIntervalSec = DEFAULT_PING_INTERVAL_SEC;
    private volatile long lastLiveFrameAt = System.currentTimeMillis();
    private volatile ScheduledFuture<?> pingTask = null;
    private volatile ScheduledFuture<?> reconnectTask = null;
    private volatile int reconnectAttempt = 0;
    private volatile boolean stopped = true;

    private static final class FragmentBucket {
        final byte[][] parts;
        final long createdAt;

        FragmentBucket(int sum, long createdAt) {
            this.parts = new byte[sum][];
            this.createdAt = createdAt;
        }
    }

    public FeishuConnectorClient(
            SettingsModels.ConnectorConfig config,
            Callbacks callbacks,
            ObjectMapper objectMapper
    ) {
        this(config, callbacks, objectMapper, DEFAULT_BASE_URL);
    }

    public FeishuConnectorClient(
            SettingsModels.ConnectorConfig config,
            Callbacks callbacks,
            ObjectMapper objectMapper,
            String baseUrl
    ) {
        this.config = config;
        this.callbacks = callbacks;
        this.objectMapper = objectMapper;
        this.baseUrl = baseUrl != null ? baseUrl.replaceAll("/+$", "") : DEFAULT_BASE_URL;
        this.httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(10))
                .build();
        this.scheduler = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "cca-feishu-sched-" + config.id());
            t.setDaemon(true);
            return t;
        });
        this.dispatchExecutor = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "cca-feishu-worker-" + config.id());
            t.setDaemon(true);
            return t;
        });
    }

    @Override
    public void start() {
        stopped = false;
        dispatchExecutor.submit(() -> {
            try {
                connect();
            } catch (Exception ex) {
                if (!stopped) {
                    callbacks.onStatus("error", errorMessage(ex));
                    scheduleReconnect();
                }
            }
        });
    }

    @Override
    public void stop() {
        stopped = true;
        fragmentCache.clear();
        cancelTask(reconnectTask);
        reconnectTask = null;
        cancelTask(pingTask);
        pingTask = null;
        WebSocket ws = socket;
        socket = null;
        if (ws != null) {
            try {
                ws.sendClose(WebSocket.NORMAL_CLOSURE, "connector stopped");
            } catch (Exception ignored) {
                try {
                    ws.abort();
                } catch (Exception ignored2) {
                    // ignore
                }
            }
        }
        scheduler.shutdownNow();
        dispatchExecutor.shutdownNow();
    }

    @Override
    public void send(
            ConnectorTarget target,
            String text,
            String replyToMessageId,
            List<WorkspaceModels.MessageAttachment> attachments
    ) throws Exception {
        if (!"feishu".equals(target.platform())) {
            throw new IllegalArgumentException("飞书连接器收到不匹配的发送目标");
        }
        for (String part : chunks(text, CHUNK_SIZE)) {
            sendTextChunk(target.id(), part, true);
        }
    }

    // --- Static message parsing & normalization (aligned with apps/server/src/connectors/feishu.ts) ---

    public static String parseFeishuText(String messageType, String content, ObjectMapper objectMapper) {
        if (messageType == null || content == null || content.isBlank()) {
            return null;
        }
        JsonNode payload;
        try {
            payload = objectMapper.readTree(content);
        } catch (Exception ignored) {
            return null;
        }
        if ("text".equals(messageType)) {
            JsonNode textNode = payload.get("text");
            if (textNode != null && textNode.isTextual()) {
                String trimmed = textNode.asText().trim();
                return trimmed.isEmpty() ? null : trimmed;
            }
            return null;
        }
        if ("post".equals(messageType)) {
            List<String> parts = new ArrayList<>();
            collectPostText(payload, parts);
            String joined = String.join("\n", parts).trim();
            return joined.isEmpty() ? null : joined;
        }
        return null;
    }

    private static void collectPostText(JsonNode value, List<String> out) {
        if (value == null || value.isNull() || value.isValueNode()) {
            return;
        }
        if (value.isArray()) {
            for (JsonNode item : value) {
                collectPostText(item, out);
            }
            return;
        }
        if (value.isObject()) {
            JsonNode text = value.get("text");
            if (text != null && text.isTextual()) {
                out.add(text.asText());
            }
            Iterator<JsonNode> it = value.elements();
            while (it.hasNext()) {
                collectPostText(it.next(), out);
            }
        }
    }

    public static InboundConnectorMessage normalizeFeishuMessage(JsonNode eventEnvelope, ObjectMapper objectMapper) {
        if (eventEnvelope == null || !eventEnvelope.isObject()) {
            return null;
        }
        // 支持飞书 v2 完整事件信封 {header: {event_id, event_type}, event: {sender, message}} 或直接 {sender, message}
        JsonNode header = eventEnvelope.path("header");
        if (header.isObject()) {
            String eventType = textOrNull(header, "event_type");
            if (eventType != null && !"im.message.receive_v1".equals(eventType)) {
                return null;
            }
        }
        JsonNode data = eventEnvelope.has("event") && eventEnvelope.get("event").isObject()
                ? eventEnvelope.get("event")
                : eventEnvelope;

        JsonNode sender = data.path("sender");
        String senderType = textOrNull(sender, "sender_type");
        if ("app".equalsIgnoreCase(senderType) || "bot".equalsIgnoreCase(senderType)) {
            return null;
        }
        String senderId = textOrNull(sender.path("sender_id"), "open_id");
        JsonNode message = data.path("message");
        String messageId = textOrNull(message, "message_id");
        String chatId = textOrNull(message, "chat_id");
        String chatType = textOrNull(message, "chat_type");
        String messageType = textOrNull(message, "message_type");
        String content = message.path("content").isTextual() ? message.path("content").asText() : null;
        String text = parseFeishuText(messageType, content, objectMapper);
        if (senderId == null || messageId == null || chatId == null || text == null) {
            return null;
        }
        String eventId = textOrNull(header, "event_id");
        if (eventId == null) {
            eventId = textOrNull(data, "event_id");
        }
        if (eventId == null) {
            eventId = messageId;
        }
        String chatLabel = "p2p".equals(chatType) ? "飞书私聊 " + chatId : "飞书群聊 " + chatId;
        return new InboundConnectorMessage(
                eventId,
                messageId,
                "chat:" + chatId,
                chatLabel,
                senderId,
                text,
                null,
                new ConnectorTarget("feishu", "chat", chatId)
        );
    }

    // --- Long connection lifecycle ---

    private void connect() throws Exception {
        if (stopped || !connecting.compareAndSet(false, true)) {
            return;
        }
        try {
            callbacks.onStatus(reconnectAttempt > 0 ? "reconnecting" : "connecting", null);
            EndpointInfo endpoint = fetchWsEndpoint();
            if (stopped) {
                return;
            }
            this.serviceId = endpoint.serviceId();
            this.pingIntervalSec = Math.max(MIN_PING_INTERVAL_SEC, endpoint.pingIntervalSec());
            this.lastLiveFrameAt = System.currentTimeMillis();

            WebSocket ws = httpClient.newWebSocketBuilder()
                    .connectTimeout(HTTP_TIMEOUT)
                    .buildAsync(URI.create(endpoint.url()), new WsListener())
                    .get(15, TimeUnit.SECONDS);
            if (stopped) {
                ws.sendClose(WebSocket.NORMAL_CLOSURE, "connector stopped");
                return;
            }
            this.socket = ws;
            this.reconnectAttempt = 0;
            startPingLoop(ws);
            callbacks.onStatus("connected", null);
        } finally {
            connecting.set(false);
        }
    }

    private record EndpointInfo(String url, int serviceId, long pingIntervalSec) {
    }

    private EndpointInfo fetchWsEndpoint() throws Exception {
        String body = objectMapper.writeValueAsString(Map.of(
                "AppID", config.appId(),
                "AppSecret", config.appSecret()
        ));
        HttpRequest req = HttpRequest.newBuilder(URI.create(baseUrl + "/callback/ws/endpoint"))
                .timeout(HTTP_TIMEOUT)
                .header("Content-Type", "application/json")
                .header("Accept", "application/json")
                .header("locale", "zh")
                .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8))
                .build();
        HttpResponse<String> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        JsonNode root = parseJsonQuietly(resp.body());
        if (resp.statusCode() < 200 || resp.statusCode() >= 300 || root == null) {
            throw new IllegalStateException("获取飞书长连接地址失败 (HTTP " + resp.statusCode() + ")");
        }
        int code = root.path("code").asInt(-1);
        if (code != 0) {
            String msg = textOrNull(root, "msg");
            throw new IllegalStateException("获取飞书长连接地址失败 (" + code + "): " + (msg != null ? msg : "未知错误"));
        }
        JsonNode data = root.path("data");
        String url = textOrNull(data, "URL");
        if (url == null) {
            throw new IllegalStateException("飞书长连接接口未返回 URL");
        }
        long pingSec = data.path("ClientConfig").path("PingInterval").asLong(DEFAULT_PING_INTERVAL_SEC);
        int sid = parseServiceIdFromUrl(url);
        return new EndpointInfo(url, sid, pingSec > 0 ? pingSec : DEFAULT_PING_INTERVAL_SEC);
    }

    private final class WsListener implements WebSocket.Listener {
        private final ByteArrayOutputStream binaryBuffer = new ByteArrayOutputStream();

        @Override
        public void onOpen(WebSocket webSocket) {
            socket = webSocket;
            webSocket.request(1);
        }

        @Override
        public CompletionStage<?> onBinary(WebSocket webSocket, ByteBuffer data, boolean last) {
            lastLiveFrameAt = System.currentTimeMillis();
            byte[] chunk = new byte[data.remaining()];
            data.get(chunk);
            binaryBuffer.write(chunk, 0, chunk.length);
            if (last) {
                byte[] full = binaryBuffer.toByteArray();
                binaryBuffer.reset();
                handleBinaryFrame(webSocket, full);
            }
            webSocket.request(1);
            return null;
        }

        @Override
        public CompletionStage<?> onPing(WebSocket webSocket, ByteBuffer message) {
            lastLiveFrameAt = System.currentTimeMillis();
            webSocket.request(1);
            return null;
        }

        @Override
        public CompletionStage<?> onPong(WebSocket webSocket, ByteBuffer message) {
            lastLiveFrameAt = System.currentTimeMillis();
            webSocket.request(1);
            return null;
        }

        @Override
        public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
            handleSocketClosed(webSocket, "连接关闭 (" + statusCode + ")");
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public void onError(WebSocket webSocket, Throwable error) {
            handleSocketClosed(webSocket, error != null ? errorMessage(error) : "长连接异常");
        }
    }

    private void handleBinaryFrame(WebSocket ws, byte[] raw) {
        FeishuFrameCodec.Frame frame;
        try {
            frame = FeishuFrameCodec.decode(raw);
        } catch (Exception ex) {
            log.warn("[connector:{}] 飞书帧解码失败: {}", config.id(), ex.getMessage());
            return;
        }

        String frameType = frame.header("type");
        if (frame.method() == FeishuFrameCodec.METHOD_CONTROL) {
            if ("pong".equals(frameType) && frame.payload() != null && frame.payload().length > 0) {
                JsonNode cfg = parseJsonQuietly(new String(frame.payload(), StandardCharsets.UTF_8));
                if (cfg != null) {
                    long nextPing = cfg.path("PingInterval").asLong(0L);
                    if (nextPing >= MIN_PING_INTERVAL_SEC && nextPing != pingIntervalSec) {
                        pingIntervalSec = nextPing;
                        startPingLoop(ws);
                    }
                }
            }
            return;
        }

        if (frame.method() != FeishuFrameCodec.METHOD_DATA) {
            return;
        }

        // 先立即回送 ACK，避免业务执行耗时超过飞书 3 秒超时限制导致重复投递
        try {
            byte[] ackBytes = FeishuFrameCodec.encode(frame.withAck(ACK_OK_PAYLOAD, 0L));
            ws.sendBinary(ByteBuffer.wrap(ackBytes), true);
        } catch (Exception ex) {
            log.warn("[connector:{}] 飞书事件 ACK 回送失败: {}", config.id(), ex.getMessage());
        }

        byte[] payload = reassemblePayload(frame);
        if (payload == null || payload.length == 0) {
            return;
        }
        if (!"event".equals(frameType)) {
            return;
        }

        dispatchExecutor.submit(() -> {
            try {
                JsonNode envelope = objectMapper.readTree(payload);
                InboundConnectorMessage message = normalizeFeishuMessage(envelope, objectMapper);
                if (message != null) {
                    callbacks.onMessage(message);
                }
            } catch (Exception ex) {
                log.error("[connector:{}] 飞书事件解析失败: {}", config.id(), ex.getMessage(), ex);
            }
        });
    }

    private byte[] reassemblePayload(FeishuFrameCodec.Frame frame) {
        int sum = frame.headerInt("sum", 1);
        int seq = frame.headerInt("seq", 0);
        String msgId = frame.header("message_id");
        byte[] part = frame.payload() != null ? frame.payload() : new byte[0];
        if (sum <= 1 || msgId == null || msgId.isBlank() || seq < 0 || seq >= sum) {
            return part;
        }

        long now = System.currentTimeMillis();
        FragmentBucket bucket = fragmentCache.compute(msgId, (k, existing) -> {
            if (existing == null || existing.parts.length != sum) {
                return new FragmentBucket(sum, now);
            }
            return existing;
        });
        synchronized (bucket) {
            bucket.parts[seq] = part;
            int totalLen = 0;
            for (byte[] p : bucket.parts) {
                if (p == null) {
                    return null;
                }
                totalLen += p.length;
            }
            fragmentCache.remove(msgId, bucket);
            byte[] combined = new byte[totalLen];
            int offset = 0;
            for (byte[] p : bucket.parts) {
                System.arraycopy(p, 0, combined, offset, p.length);
                offset += p.length;
            }
            return combined;
        }
    }

    private void startPingLoop(WebSocket ws) {
        cancelTask(pingTask);
        long intervalSec = Math.max(MIN_PING_INTERVAL_SEC, pingIntervalSec);
        long timeoutMs = Math.max(intervalSec * 3_000L, 300_000L);
        Runnable tick = () -> {
            if (stopped || socket != ws) {
                return;
            }
            long now = System.currentTimeMillis();
            fragmentCache.entrySet().removeIf(e -> now - e.getValue().createdAt > FRAGMENT_TTL_MS);
            if (now - lastLiveFrameAt > timeoutMs) {
                log.warn("[connector:{}] 飞书长连接心跳超时，主动断开重连", config.id());
                try {
                    ws.abort();
                } catch (Exception ignored) {
                    // ignore
                }
                return;
            }
            try {
                byte[] pingBytes = FeishuFrameCodec.encode(
                        FeishuFrameCodec.Frame.ping(pingSeq.getAndIncrement(), serviceId)
                );
                ws.sendBinary(ByteBuffer.wrap(pingBytes), true);
            } catch (Exception ex) {
                log.debug("[connector:{}] 飞书 ping 发送失败: {}", config.id(), ex.getMessage());
            }
        };
        pingTask = scheduler.scheduleAtFixedRate(tick, 0, intervalSec, TimeUnit.SECONDS);
    }

    private void handleSocketClosed(WebSocket ws, String reason) {
        if (socket == ws) {
            socket = null;
        }
        cancelTask(pingTask);
        pingTask = null;
        if (!stopped) {
            log.warn("[connector:{}] 飞书长连接断开: {}", config.id(), reason);
            scheduleReconnect();
        }
    }

    private void scheduleReconnect() {
        if (stopped || scheduler.isShutdown()) {
            return;
        }
        synchronized (this) {
            if (reconnectTask != null && !reconnectTask.isDone()) {
                return;
            }
            long base = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
            double jitter = 0.7 + ThreadLocalRandom.current().nextDouble() * 0.6;
            long delayMs = Math.round(base * jitter);
            reconnectAttempt += 1;
            long sec = Math.max(1L, (long) Math.ceil(delayMs / 1000.0));
            callbacks.onStatus("reconnecting", "将在 " + sec + " 秒后重连");
            reconnectTask = scheduler.schedule(() -> {
                reconnectTask = null;
                if (stopped) {
                    return;
                }
                dispatchExecutor.submit(() -> {
                    try {
                        connect();
                    } catch (Exception ex) {
                        if (!stopped) {
                            callbacks.onStatus("error", errorMessage(ex));
                            scheduleReconnect();
                        }
                    }
                });
            }, delayMs, TimeUnit.MILLISECONDS);
        }
    }

    // --- REST API (send message & tenant token) ---

    private String getTenantAccessToken(boolean force) throws Exception {
        synchronized (tokenLock) {
            if (!force && tenantAccessToken != null && !tenantAccessToken.isEmpty()
                    && System.currentTimeMillis() < tokenExpiresAt - 120_000L) {
                return tenantAccessToken;
            }
            String reqBody = objectMapper.writeValueAsString(Map.of(
                    "app_id", config.appId(),
                    "app_secret", config.appSecret()
            ));
            HttpRequest req = HttpRequest.newBuilder(URI.create(baseUrl + "/open-apis/auth/v3/tenant_access_token/internal"))
                    .timeout(HTTP_TIMEOUT)
                    .header("Content-Type", "application/json")
                    .header("Accept", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(reqBody, StandardCharsets.UTF_8))
                    .build();
            HttpResponse<String> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            JsonNode root = parseJsonQuietly(resp.body());
            int code = root != null ? root.path("code").asInt(-1) : -1;
            String token = root != null ? textOrNull(root, "tenant_access_token") : null;
            if (resp.statusCode() < 200 || resp.statusCode() >= 300 || code != 0 || token == null) {
                String msg = root != null ? textOrNull(root, "msg") : null;
                throw new IllegalStateException("飞书鉴权失败 (HTTP " + resp.statusCode() + ", code=" + code + ")"
                        + (msg != null ? ": " + msg : ""));
            }
            long expireSec = root.path("expire").asLong(7_200L);
            if (expireSec <= 0) {
                expireSec = 7_200L;
            }
            this.tenantAccessToken = token;
            this.tokenExpiresAt = System.currentTimeMillis() + expireSec * 1000L;
            return token;
        }
    }

    private void sendTextChunk(String chatId, String text, boolean retry) throws Exception {
        String token = getTenantAccessToken(false);
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("receive_id", chatId);
        body.put("msg_type", "text");
        body.put("content", objectMapper.writeValueAsString(Map.of("text", text)));
        HttpRequest req = HttpRequest.newBuilder(URI.create(baseUrl + "/open-apis/im/v1/messages?receive_id_type=chat_id"))
                .timeout(HTTP_TIMEOUT)
                .header("Content-Type", "application/json; charset=utf-8")
                .header("Accept", "application/json")
                .header("Authorization", "Bearer " + token)
                .POST(HttpRequest.BodyPublishers.ofString(objectMapper.writeValueAsString(body), StandardCharsets.UTF_8))
                .build();
        HttpResponse<String> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        JsonNode root = parseJsonQuietly(resp.body());
        int code = root != null ? root.path("code").asInt(0) : 0;
        if ((resp.statusCode() == 401 || TOKEN_EXPIRED_CODES.contains(code)) && retry) {
            tenantAccessToken = "";
            getTenantAccessToken(true);
            sendTextChunk(chatId, text, false);
            return;
        }
        if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
            String msg = root != null ? textOrNull(root, "msg") : null;
            throw new IllegalStateException("飞书发送失败 (HTTP " + resp.statusCode() + ")"
                    + (msg != null ? ": " + msg : ""));
        }
        if (code != 0) {
            String msg = root != null ? textOrNull(root, "msg") : null;
            throw new IllegalStateException("飞书发送失败 (" + code + "): " + (msg != null ? msg : "未知错误"));
        }
    }

    // --- Utilities ---

    static int parseServiceIdFromUrl(String url) {
        try {
            String query = URI.create(url).getRawQuery();
            if (query == null || query.isBlank()) {
                return 0;
            }
            for (String pair : query.split("&")) {
                int eq = pair.indexOf('=');
                if (eq <= 0) {
                    continue;
                }
                String k = URLDecoder.decode(pair.substring(0, eq), StandardCharsets.UTF_8);
                if ("service_id".equals(k)) {
                    String v = URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8);
                    return Integer.parseInt(v.trim());
                }
            }
        } catch (Exception ignored) {
            // fallback 0
        }
        return 0;
    }

    private JsonNode parseJsonQuietly(String text) {
        if (text == null || text.isBlank()) {
            return null;
        }
        try {
            return objectMapper.readTree(text);
        } catch (Exception ignored) {
            return null;
        }
    }

    private static List<String> chunks(String text, int size) {
        if (text == null || text.isEmpty()) {
            return Collections.singletonList("");
        }
        List<String> out = new ArrayList<>();
        for (int i = 0; i < text.length(); i += size) {
            out.add(text.substring(i, Math.min(text.length(), i + size)));
        }
        return out;
    }

    private static String textOrNull(JsonNode node, String field) {
        if (node == null || !node.has(field) || !node.get(field).isTextual()) {
            return null;
        }
        String v = node.get(field).asText().trim();
        return v.isEmpty() ? null : v;
    }

    private static void cancelTask(ScheduledFuture<?> task) {
        if (task != null) {
            task.cancel(true);
        }
    }

    private static String errorMessage(Throwable ex) {
        Throwable cur = ex;
        while (cur.getCause() != null && (cur instanceof java.util.concurrent.ExecutionException
                || cur instanceof java.util.concurrent.CompletionException)) {
            cur = cur.getCause();
        }
        return cur.getMessage() != null && !cur.getMessage().isBlank() ? cur.getMessage() : cur.getClass().getSimpleName();
    }
}
