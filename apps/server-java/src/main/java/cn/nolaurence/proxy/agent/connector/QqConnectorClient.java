package cn.nolaurence.proxy.agent.connector;

import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.workspace.UploadService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.WebSocket;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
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

/**
 * QQ 官方机器人长连接客户端（对齐 apps/server/src/connectors/qq.ts）。
 *
 * <p>基于 JDK 17 {@link HttpClient} + {@link WebSocket} 实现：
 * <ul>
 *   <li>AccessToken 缓存刷新与 401 重试</li>
 *   <li>Gateway WebSocket 建连、心跳、断线退避重连与 RESUME</li>
 *   <li>私聊、群 @、频道消息归一化与引用消息缓存</li>
 *   <li>图片附件下载落盘与 Markdown / 图片回发</li>
 * </ul>
 */
public class QqConnectorClient implements ConnectorClient {

    private static final Logger log = LoggerFactory.getLogger(QqConnectorClient.class);

    public static final String DEFAULT_API_BASE_URL = "https://api.sgroup.qq.com";
    public static final String DEFAULT_TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken";
    private static final int INTENTS = (1 << 25) + (1 << 12) + (1 << 30);
    private static final long[] RECONNECT_DELAYS_MS = {1_000L, 2_000L, 5_000L, 10_000L, 30_000L};
    private static final Set<Integer> AUTH_ERROR_CODES = Set.of(4004, 4006, 4007);
    private static final long RECEIVED_MSG_TTL_MS = 10 * 60_000L;
    private static final int RECEIVED_MSG_MAX_SIZE = 500;
    private static final long PEER_NAME_HIT_TTL_MS = 30 * 60_000L;
    private static final long PEER_NAME_MISS_TTL_MS = 10 * 60_000L;
    private static final int PEER_NAME_CACHE_MAX_SIZE = 500;
    private static final int CHUNK_SIZE = 1_500;
    private static final Duration HTTP_TIMEOUT = Duration.ofSeconds(15);

    private final SettingsModels.ConnectorConfig config;
    private final Callbacks callbacks;
    private final UploadService uploadService;
    private final ObjectMapper objectMapper;
    private final HttpClient httpClient;
    private final String apiBaseUrl;
    private final String tokenUrl;
    private final boolean enforceHttpsImages;

    private final ScheduledExecutorService scheduler;
    private final ExecutorService dispatchExecutor;
    private final Object tokenLock = new Object();
    private final Object receivedLock = new Object();
    private final LinkedHashMap<String, ReceivedEntry> receivedMessages = new LinkedHashMap<>();
    private final ConcurrentHashMap<String, CachedPeerName> peerNameCache = new ConcurrentHashMap<>();

    private volatile String accessToken = "";
    private volatile long tokenExpiresAt = 0L;
    private volatile Integer sequence = null;
    private volatile String sessionId = "";
    private volatile WebSocket socket = null;
    private volatile ScheduledFuture<?> heartbeatTask = null;
    private volatile ScheduledFuture<?> reconnectTask = null;
    private volatile int reconnectAttempt = 0;
    private volatile boolean stopped = true;
    private volatile long lastHeartbeatAck = System.currentTimeMillis();
    private final AtomicBoolean connecting = new AtomicBoolean(false);

    private record ReceivedEntry(JsonNode data, long receivedAt) {
    }

    private record CachedPeerName(String name, long expiresAt) {
    }

    public record QqImageAttachment(String contentType, String filename, Long size, String url) {
    }

    public record DownloadedImage(byte[] bytes, String displayName, String mimeType) {
    }

    public QqConnectorClient(
            SettingsModels.ConnectorConfig config,
            Callbacks callbacks,
            UploadService uploadService,
            ObjectMapper objectMapper
    ) {
        this(config, callbacks, uploadService, objectMapper, DEFAULT_API_BASE_URL, DEFAULT_TOKEN_URL, true);
    }

    public QqConnectorClient(
            SettingsModels.ConnectorConfig config,
            Callbacks callbacks,
            UploadService uploadService,
            ObjectMapper objectMapper,
            String apiBaseUrl,
            String tokenUrl,
            boolean enforceHttpsImages
    ) {
        this.config = config;
        this.callbacks = callbacks;
        this.uploadService = uploadService;
        this.objectMapper = objectMapper;
        this.apiBaseUrl = stripTrailingSlash(apiBaseUrl);
        this.tokenUrl = tokenUrl;
        this.enforceHttpsImages = enforceHttpsImages;
        this.httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(10))
                .followRedirects(HttpClient.Redirect.NORMAL)
                .build();
        this.scheduler = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "cca-qq-sched-" + config.id());
            t.setDaemon(true);
            return t;
        });
        this.dispatchExecutor = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "cca-qq-worker-" + config.id());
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
                    scheduleReconnect(0);
                }
            }
        });
    }

    @Override
    public void stop() {
        stopped = true;
        synchronized (receivedLock) {
            receivedMessages.clear();
        }
        peerNameCache.clear();
        cancelTask(reconnectTask);
        reconnectTask = null;
        cancelTask(heartbeatTask);
        heartbeatTask = null;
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
        if (!"qq".equals(target.platform())) {
            throw new IllegalArgumentException("QQ 连接器收到不匹配的发送目标");
        }
        String path = switch (target.kind()) {
            case "private" -> "/v2/users/" + encodePath(target.id()) + "/messages";
            case "group" -> "/v2/groups/" + encodePath(target.id()) + "/messages";
            case "channel" -> "/channels/" + encodePath(target.id()) + "/messages";
            default -> throw new IllegalArgumentException("不支持的 QQ 目标类型: " + target.kind());
        };

        int msgSeq = ThreadLocalRandom.current().nextInt(1, 1_000_000);
        if (text != null && !text.isBlank()) {
            for (String part : chunks(text, CHUNK_SIZE)) {
                Map<String, Object> body = createQqMarkdownMessage(target, part, msgSeq++, replyToMessageId);
                apiJson("POST", path, body, true);
            }
        }

        if (attachments == null || attachments.isEmpty()) {
            return;
        }
        for (WorkspaceModels.MessageAttachment attachment : attachments) {
            if (attachment == null || !"image".equals(attachment.kind())) {
                continue;
            }
            String ownerId = config.ownerId() != null ? config.ownerId().trim() : "";
            if (ownerId.isEmpty() || !ownerId.equals(attachment.ownerId())) {
                throw new IllegalArgumentException("QQ 图片附件所有者无效");
            }
            byte[] bytes = uploadService.readStoredImage(ownerId, attachment.id());
            if (bytes.length > UploadService.MAX_IMAGE_SIZE) {
                throw new IllegalArgumentException("单张图片不能超过 10 MB");
            }
            String mimeType = UploadService.detectImageMimeType(bytes);
            if (mimeType == null) {
                throw new IllegalArgumentException("QQ 图片格式不受支持");
            }

            if ("channel".equals(target.kind())) {
                sendChannelImage(path, bytes, mimeType, attachment.displayName(), replyToMessageId, true);
                continue;
            }

            String uploadPath = path.replaceAll("/messages$", "/files");
            Map<String, Object> uploadBody = new LinkedHashMap<>();
            uploadBody.put("file_type", 1);
            uploadBody.put("file_data", Base64.getEncoder().encodeToString(bytes));
            uploadBody.put("srv_send_msg", false);
            JsonNode uploaded = apiJson("POST", uploadPath, uploadBody, true);
            String fileInfo = uploaded != null ? textOrNull(uploaded, "file_info") : null;
            if (fileInfo == null) {
                throw new IllegalStateException("QQ 图片上传失败：未返回文件信息");
            }
            Map<String, Object> mediaBody = new LinkedHashMap<>();
            mediaBody.put("msg_type", 7);
            mediaBody.put("msg_seq", msgSeq++);
            mediaBody.put("media", Map.of("file_info", fileInfo));
            if (replyToMessageId != null && !replyToMessageId.isBlank()) {
                mediaBody.put("msg_id", replyToMessageId);
            }
            apiJson("POST", path, mediaBody, true);
        }
    }

    @Override
    public String resolvePeerName(String kind, String peerId) {
        if (kind == null || peerId == null || peerId.isBlank()) {
            return null;
        }
        if (!"group".equals(kind) && !"channel".equals(kind)) {
            return null;
        }
        String cleanId = peerId.trim();
        String cacheKey = kind + ":" + cleanId;
        long now = System.currentTimeMillis();
        CachedPeerName cached = peerNameCache.get(cacheKey);
        if (cached != null && now < cached.expiresAt()) {
            return cached.name();
        }

        String resolved = null;
        try {
            if ("group".equals(kind)) {
                JsonNode info = apiJson("GET", "/v2/groups/" + encodePath(cleanId) + "/info", null, true);
                resolved = textOrNull(info, "group_name");
                if (resolved == null) {
                    resolved = textOrNull(info, "name");
                }
            } else {
                JsonNode info = apiJson("GET", "/channels/" + encodePath(cleanId), null, true);
                resolved = textOrNull(info, "name");
            }
        } catch (Exception ex) {
            log.info("[connector:{}] 获取 QQ {} 名称失败 ({})，将保留默认名称: {}",
                    config.id(), kind, cleanId, errorMessage(ex));
        }

        if (peerNameCache.size() >= PEER_NAME_CACHE_MAX_SIZE) {
            peerNameCache.clear();
        }
        long ttl = resolved != null ? PEER_NAME_HIT_TTL_MS : PEER_NAME_MISS_TTL_MS;
        peerNameCache.put(cacheKey, new CachedPeerName(resolved, now + ttl));
        return resolved;
    }

    // --- Static normalization & formatting helpers (also unit-tested directly) ---

    public static List<QqImageAttachment> getQqImageAttachments(JsonNode data) {
        if (data == null || !data.path("attachments").isArray()) {
            return List.of();
        }
        List<QqImageAttachment> result = new ArrayList<>();
        for (JsonNode att : data.path("attachments")) {
            String url = textOrNull(att, "url");
            String contentType = textOrNull(att, "content_type");
            String filename = textOrNull(att, "filename");
            boolean isImage = (contentType != null && contentType.toLowerCase(Locale.ROOT).startsWith("image/"))
                    || filenameImageMimeType(filename) != null
                    || (att.path("width").asInt(0) > 0 && att.path("height").asInt(0) > 0)
                    || (url != null && filenameImageMimeType(url.split("\\?", 2)[0]) != null);
            if (url == null || !isImage) {
                continue;
            }
            Long size = null;
            JsonNode sizeNode = att.get("size");
            if (sizeNode != null && !sizeNode.isNull()) {
                try {
                    long parsed = sizeNode.isNumber() ? sizeNode.asLong() : Long.parseLong(sizeNode.asText().trim());
                    if (parsed >= 0) {
                        size = parsed;
                    }
                } catch (NumberFormatException ignored) {
                    // ignore invalid size
                }
            }
            result.add(new QqImageAttachment(contentType, filename, size, url));
        }
        return result;
    }

    public static InboundConnectorMessage normalizeQqMessage(String type, JsonNode data) {
        if (type == null || data == null || !data.isObject()) {
            return null;
        }
        String messageId = textOrNull(data, "id");
        String text = data.path("content").isTextual() ? data.path("content").asText().trim() : "";
        boolean hasRef = textOrNull(data.path("message_reference"), "message_id") != null;
        if (messageId == null || (text.isEmpty() && getQqImageAttachments(data).isEmpty() && !hasRef)) {
            return null;
        }

        if ("C2C_MESSAGE_CREATE".equals(type)) {
            String senderId = textOrNull(data.path("author"), "user_openid");
            if (senderId == null) {
                return null;
            }
            return new InboundConnectorMessage(
                    messageId,
                    messageId,
                    "private:" + senderId,
                    "QQ 私聊 " + senderId,
                    senderId,
                    text,
                    null,
                    new ConnectorTarget("qq", "private", senderId)
            );
        }

        if ("GROUP_AT_MESSAGE_CREATE".equals(type)) {
            String senderId = textOrNull(data.path("author"), "member_openid");
            String groupId = textOrNull(data, "group_openid");
            if (senderId == null || groupId == null) {
                return null;
            }
            return new InboundConnectorMessage(
                    messageId,
                    messageId,
                    "group:" + groupId,
                    "QQ群 " + groupId,
                    senderId,
                    text,
                    null,
                    new ConnectorTarget("qq", "group", groupId)
            );
        }

        if ("AT_MESSAGE_CREATE".equals(type) || "DIRECT_MESSAGE_CREATE".equals(type)) {
            String senderId = textOrNull(data.path("author"), "id");
            String channelId = textOrNull(data, "channel_id");
            if (senderId == null || channelId == null) {
                return null;
            }
            return new InboundConnectorMessage(
                    messageId,
                    messageId,
                    "channel:" + channelId,
                    "QQ 频道 " + channelId,
                    senderId,
                    text,
                    null,
                    new ConnectorTarget("qq", "channel", channelId)
            );
        }

        return null;
    }

    public static Map<String, Object> createQqMarkdownMessage(
            ConnectorTarget target,
            String content,
            int msgSeq,
            String replyToMessageId
    ) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("markdown", Map.of("content", content));
        body.put("msg_type", 2);
        if (!"channel".equals(target.kind())) {
            body.put("msg_seq", msgSeq);
        }
        if (replyToMessageId != null && !replyToMessageId.isBlank()) {
            body.put("msg_id", replyToMessageId);
        }
        return body;
    }

    public DownloadedImage fetchQqImage(QqImageAttachment attachment) throws Exception {
        if (attachment.size() != null && attachment.size() > UploadService.MAX_IMAGE_SIZE) {
            throw new IllegalArgumentException("单张图片不能超过 10 MB");
        }
        URI uri = parseImageUri(attachment.url(), enforceHttpsImages);
        HttpRequest req = HttpRequest.newBuilder(uri).timeout(HTTP_TIMEOUT).GET().build();
        HttpResponse<InputStream> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofInputStream());
        if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
            try (InputStream ignored = resp.body()) {
                // close
            }
            throw new IllegalStateException("QQ 图片下载失败 (HTTP " + resp.statusCode() + ")");
        }
        if (enforceHttpsImages && resp.uri() != null && !"https".equalsIgnoreCase(resp.uri().getScheme())) {
            try (InputStream ignored = resp.body()) {
                // close
            }
            throw new IllegalStateException("QQ 图片下载被重定向到非 HTTPS 地址");
        }
        long contentLength = resp.headers().firstValueAsLong("content-length").orElse(-1L);
        if (contentLength > UploadService.MAX_IMAGE_SIZE) {
            try (InputStream ignored = resp.body()) {
                // close
            }
            throw new IllegalArgumentException("单张图片不能超过 10 MB");
        }
        byte[] bytes = readLimited(resp.body(), UploadService.MAX_IMAGE_SIZE);
        String mimeType = UploadService.detectImageMimeType(bytes);
        if (mimeType == null) {
            throw new IllegalArgumentException("QQ 图片格式不受支持，仅支持 JPG、PNG、GIF 和 WebP");
        }
        String ext = UploadService.IMAGE_EXTENSIONS.getOrDefault(mimeType, ".png");
        String displayName = (attachment.filename() != null && !attachment.filename().isBlank())
                ? attachment.filename()
                : "QQ图片" + ext;
        return new DownloadedImage(bytes, displayName, mimeType);
    }

    // --- Gateway connection lifecycle ---

    private void connect() throws Exception {
        if (stopped || !connecting.compareAndSet(false, true)) {
            return;
        }
        try {
            callbacks.onStatus(reconnectAttempt > 0 ? "reconnecting" : "connecting", null);
            JsonNode gateway = apiJson("GET", "/gateway", null, true);
            String wsUrl = gateway != null ? textOrNull(gateway, "url") : null;
            if (wsUrl == null) {
                throw new IllegalStateException("QQ Gateway 未返回连接地址");
            }

            CompletableFuture<Void> readyFuture = new CompletableFuture<>();
            GatewayListener listener = new GatewayListener(readyFuture);
            WebSocket ws = httpClient.newWebSocketBuilder()
                    .connectTimeout(HTTP_TIMEOUT)
                    .buildAsync(URI.create(wsUrl), listener)
                    .get(15, TimeUnit.SECONDS);

            if (stopped) {
                ws.sendClose(WebSocket.NORMAL_CLOSURE, "connector stopped");
                return;
            }
            this.socket = ws;
            readyFuture.get(15, TimeUnit.SECONDS);
        } catch (Exception ex) {
            WebSocket ws = this.socket;
            if (ws != null && !stopped) {
                try {
                    ws.abort();
                } catch (Exception ignored) {
                    // ignore
                }
            }
            throw ex;
        } finally {
            connecting.set(false);
        }
    }

    private final class GatewayListener implements WebSocket.Listener {
        private final CompletableFuture<Void> readyFuture;
        private final StringBuilder textBuffer = new StringBuilder();

        GatewayListener(CompletableFuture<Void> readyFuture) {
            this.readyFuture = readyFuture;
        }

        @Override
        public void onOpen(WebSocket webSocket) {
            socket = webSocket;
            webSocket.request(1);
        }

        @Override
        public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
            textBuffer.append(data);
            if (last) {
                String raw = textBuffer.toString();
                textBuffer.setLength(0);
                handleGatewayPayload(webSocket, raw, readyFuture);
            }
            webSocket.request(1);
            return null;
        }

        @Override
        public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
            handleSocketClosed(webSocket, statusCode, reason, readyFuture);
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public void onError(WebSocket webSocket, Throwable error) {
            readyFuture.completeExceptionally(error);
            handleSocketClosed(webSocket, 1006, error != null ? error.getMessage() : "error", readyFuture);
        }
    }

    private void handleGatewayPayload(WebSocket ws, String raw, CompletableFuture<Void> readyFuture) {
        JsonNode payload;
        try {
            payload = objectMapper.readTree(raw);
        } catch (Exception ignored) {
            return;
        }
        int op = payload.path("op").asInt(-1);
        if (payload.has("s") && payload.get("s").isNumber()) {
            sequence = payload.get("s").asInt();
        }
        if (op == 9) {
            sessionId = "";
            sequence = null;
            safeClose(ws, 4000, "gateway rejected session");
            return;
        }
        if (op == 10) {
            long interval = payload.path("d").path("heartbeat_interval").asLong(0L);
            if (interval <= 0) {
                readyFuture.completeExceptionally(new IllegalStateException("QQ Gateway 未返回心跳间隔"));
                safeClose(ws, 4000, "missing heartbeat_interval");
                return;
            }
            startHeartbeat(ws, interval);
            dispatchExecutor.submit(() -> {
                try {
                    identify(ws);
                } catch (Exception ex) {
                    readyFuture.completeExceptionally(ex);
                    safeClose(ws, 4000, "identify failed");
                }
            });
            return;
        }
        if (op == 11) {
            lastHeartbeatAck = System.currentTimeMillis();
            return;
        }
        if (op == 7) {
            safeClose(ws, 4000, "gateway requested reconnect");
            return;
        }
        if (op != 0) {
            return;
        }
        String eventType = textOrNull(payload, "t");
        if (eventType == null) {
            return;
        }
        JsonNode d = payload.path("d");
        if ("READY".equals(eventType) || "RESUMED".equals(eventType)) {
            if ("READY".equals(eventType)) {
                String sid = textOrNull(d, "session_id");
                sessionId = sid != null ? sid : "";
            }
            reconnectAttempt = 0;
            callbacks.onStatus("connected", null);
            readyFuture.complete(null);
            return;
        }
        dispatchExecutor.submit(() -> {
            try {
                receiveMessage(eventType, d);
            } catch (Exception ex) {
                log.error("[connector:{}] QQ 消息处理失败: {}", config.id(), ex.getMessage(), ex);
            }
        });
    }

    private void handleSocketClosed(WebSocket ws, int statusCode, String reason, CompletableFuture<Void> readyFuture) {
        if (socket == ws) {
            socket = null;
        }
        cancelTask(heartbeatTask);
        heartbeatTask = null;
        if (!readyFuture.isDone()) {
            readyFuture.completeExceptionally(new IllegalStateException("QQ Gateway 已断开 (" + statusCode + " " + (reason != null ? reason : "") + ")"));
        }
        if (!stopped) {
            scheduleReconnect(statusCode);
        }
    }

    private void identify(WebSocket ws) throws Exception {
        String token = getAccessToken(false);
        Map<String, Object> frame = new LinkedHashMap<>();
        if (sessionId != null && !sessionId.isEmpty() && sequence != null) {
            frame.put("op", 6);
            frame.put("d", Map.of(
                    "token", "QQBot " + token,
                    "session_id", sessionId,
                    "seq", sequence
            ));
        } else {
            frame.put("op", 2);
            Map<String, Object> d = new LinkedHashMap<>();
            d.put("token", "QQBot " + token);
            d.put("intents", INTENTS);
            d.put("shard", List.of(0, 1));
            d.put("properties", Map.of(
                    "$os", System.getProperty("os.name", "linux"),
                    "$browser", "cloud-coding-agent",
                    "$device", "cloud-coding-agent"
            ));
            frame.put("d", d);
        }
        ws.sendText(objectMapper.writeValueAsString(frame), true).get(10, TimeUnit.SECONDS);
    }

    private void startHeartbeat(WebSocket ws, long intervalMs) {
        cancelTask(heartbeatTask);
        lastHeartbeatAck = System.currentTimeMillis();
        Runnable tick = () -> {
            if (stopped || socket != ws) {
                return;
            }
            if (System.currentTimeMillis() - lastHeartbeatAck > intervalMs * 3) {
                log.warn("[connector:{}] QQ Gateway 心跳超时，主动断开重连", config.id());
                safeAbort(ws);
                return;
            }
            try {
                Map<String, Object> hb = new LinkedHashMap<>();
                hb.put("op", 1);
                hb.put("d", sequence);
                ws.sendText(objectMapper.writeValueAsString(hb), true);
            } catch (Exception ex) {
                log.debug("[connector:{}] QQ 心跳发送失败: {}", config.id(), ex.getMessage());
            }
        };
        heartbeatTask = scheduler.scheduleAtFixedRate(tick, 0, intervalMs, TimeUnit.MILLISECONDS);
    }

    private void scheduleReconnect(int closeCode) {
        if (stopped || scheduler.isShutdown()) {
            return;
        }
        synchronized (this) {
            if (reconnectTask != null && !reconnectTask.isDone()) {
                return;
            }
            if (AUTH_ERROR_CODES.contains(closeCode)) {
                accessToken = "";
                sessionId = "";
            } else if (closeCode == 4009) {
                sessionId = "";
            }
            long base = AUTH_ERROR_CODES.contains(closeCode)
                    ? 5 * 60_000L
                    : RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
            double jitter = 0.7 + ThreadLocalRandom.current().nextDouble() * 0.6;
            long delayMs = Math.round(base * jitter);
            reconnectAttempt += 1;
            long seconds = Math.max(1L, (long) Math.ceil(delayMs / 1000.0));
            callbacks.onStatus("reconnecting", "将在 " + seconds + " 秒后重连");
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
                            scheduleReconnect(0);
                        }
                    }
                });
            }, delayMs, TimeUnit.MILLISECONDS);
        }
    }

    private void receiveMessage(String type, JsonNode data) throws Exception {
        InboundConnectorMessage message = normalizeQqMessage(type, data);
        if (message == null) {
            return;
        }
        if (config.allowedUserIds() != null && !config.allowedUserIds().isEmpty()
                && !config.allowedUserIds().contains(message.senderId())) {
            return;
        }

        if ("group".equals(message.target().kind()) || "channel".equals(message.target().kind())) {
            String resolvedName = resolvePeerName(message.target().kind(), message.target().id());
            if (resolvedName != null && !resolvedName.isBlank()) {
                message = message.withConversationLabel(resolvedName);
            }
        }

        long now = System.currentTimeMillis();
        String refId = textOrNull(data.path("message_reference"), "message_id");
        JsonNode original = null;
        synchronized (receivedLock) {
            Iterator<Map.Entry<String, ReceivedEntry>> it = receivedMessages.entrySet().iterator();
            while (it.hasNext()) {
                if (now - it.next().getValue().receivedAt() > RECEIVED_MSG_TTL_MS) {
                    it.remove();
                }
            }
            if (refId != null) {
                ReceivedEntry entry = receivedMessages.get(message.conversationId() + ":" + refId);
                if (entry != null) {
                    original = entry.data();
                }
            }
            receivedMessages.put(message.conversationId() + ":" + message.messageId(), new ReceivedEntry(data, now));
            while (receivedMessages.size() > RECEIVED_MSG_MAX_SIZE) {
                String oldestKey = receivedMessages.keySet().iterator().next();
                receivedMessages.remove(oldestKey);
            }
        }

        List<QqImageAttachment> directImages = getQqImageAttachments(data);
        if (refId != null && original == null) {
            send(
                    message.target(),
                    "无法获取被引用的原消息，请直接发送原图并 @机器人。机器人只能读取近期实际收到的消息，不能读取任意群聊历史。",
                    message.messageId(),
                    List.of()
            );
            if (directImages.isEmpty()) {
                return;
            }
        }

        String text = message.text();
        if (original != null) {
            String originalContent = original.path("content").isTextual() ? original.path("content").asText().trim() : "";
            if (!originalContent.isEmpty()) {
                text = "引用消息：\n" + originalContent + "\n\n" + text;
            }
        }

        List<QqImageAttachment> images = new ArrayList<>();
        Set<String> seenUrls = new java.util.LinkedHashSet<>();
        for (QqImageAttachment img : directImages) {
            if (seenUrls.add(img.url())) {
                images.add(img);
            }
        }
        if (original != null) {
            for (QqImageAttachment img : getQqImageAttachments(original)) {
                if (seenUrls.add(img.url())) {
                    images.add(img);
                }
            }
        }

        if (images.isEmpty()) {
            callbacks.onMessage(message.withTextAndAttachments(text, null));
            return;
        }

        String ownerId = config.ownerId() != null ? config.ownerId().trim() : "";
        if (ownerId.isEmpty()) {
            throw new IllegalStateException("QQ 连接器未配置所有者，无法保存图片");
        }
        List<RuntimeModels.TurnAttachment> attachments = new ArrayList<>();
        try {
            for (QqImageAttachment image : images) {
                DownloadedImage downloaded = fetchQqImage(image);
                UploadService.StoredAttachment stored = uploadService.storeImage(
                        ownerId,
                        downloaded.bytes(),
                        downloaded.mimeType(),
                        downloaded.displayName()
                );
                attachments.add(new RuntimeModels.TurnAttachment(
                        stored.path(),
                        stored.displayName(),
                        stored.id(),
                        null
                ));
            }
        } catch (Exception ex) {
            for (RuntimeModels.TurnAttachment att : attachments) {
                uploadService.deleteUploadQuietly(ownerId, att.imageId(), "image");
            }
            String failure = "图片接收失败：" + errorMessage(ex);
            log.error("[connector:{}] QQ {}", config.id(), failure);
            try {
                send(message.target(), failure, message.messageId(), List.of());
            } catch (Exception sendErr) {
                log.error("[connector:{}] QQ 图片错误消息回传失败: {}", config.id(), sendErr.getMessage());
            }
            return;
        }

        callbacks.onMessage(message.withTextAndAttachments(text, attachments));
    }

    // --- HTTP helpers ---

    private String getAccessToken(boolean force) throws Exception {
        synchronized (tokenLock) {
            if (!force && accessToken != null && !accessToken.isEmpty()
                    && System.currentTimeMillis() < tokenExpiresAt - 5 * 60_000L) {
                return accessToken;
            }
            String reqBody = objectMapper.writeValueAsString(Map.of(
                    "appId", config.appId(),
                    "clientSecret", config.appSecret()
            ));
            HttpRequest req = HttpRequest.newBuilder(URI.create(tokenUrl))
                    .timeout(HTTP_TIMEOUT)
                    .header("Content-Type", "application/json")
                    .header("Accept", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(reqBody, StandardCharsets.UTF_8))
                    .build();
            HttpResponse<String> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            JsonNode payload = parseJsonQuietly(resp.body());
            String token = payload != null ? textOrNull(payload, "access_token") : null;
            if (resp.statusCode() < 200 || resp.statusCode() >= 300 || token == null) {
                String msg = payload != null ? textOrNull(payload, "message") : null;
                throw new IllegalStateException("QQ 鉴权失败 (HTTP " + resp.statusCode() + ")"
                        + (msg != null ? ": " + msg : ""));
            }
            long expiresIn = 7_200L;
            if (payload.has("expires_in")) {
                try {
                    long parsed = payload.get("expires_in").isNumber()
                            ? payload.get("expires_in").asLong()
                            : Long.parseLong(payload.get("expires_in").asText().trim());
                    if (parsed > 0) {
                        expiresIn = parsed;
                    }
                } catch (NumberFormatException ignored) {
                    // keep default
                }
            }
            this.accessToken = token;
            this.tokenExpiresAt = System.currentTimeMillis() + expiresIn * 1000L;
            return token;
        }
    }

    private JsonNode apiJson(String method, String path, Object body, boolean retry) throws Exception {
        String token = getAccessToken(false);
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(apiBaseUrl + path))
                .timeout(HTTP_TIMEOUT)
                .header("Accept", "application/json")
                .header("Authorization", "QQBot " + token)
                .header("X-Union-Appid", config.appId());
        if (body != null) {
            String json = objectMapper.writeValueAsString(body);
            builder.header("Content-Type", "application/json");
            builder.method(method, HttpRequest.BodyPublishers.ofString(json, StandardCharsets.UTF_8));
        } else {
            builder.method(method, HttpRequest.BodyPublishers.noBody());
        }
        HttpResponse<String> resp = httpClient.send(builder.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (resp.statusCode() == 401 && retry) {
            accessToken = "";
            getAccessToken(true);
            return apiJson(method, path, body, false);
        }
        String respBody = resp.body() != null ? resp.body() : "";
        if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
            String snippet = respBody.length() > 300 ? respBody.substring(0, 300) : respBody;
            throw new IllegalStateException("QQ API 请求失败 (HTTP " + resp.statusCode() + ")"
                    + (!snippet.isEmpty() ? ": " + snippet : ""));
        }
        return respBody.isBlank() ? null : objectMapper.readTree(respBody);
    }

    private void sendChannelImage(
            String path,
            byte[] imageBytes,
            String mimeType,
            String displayName,
            String replyToMessageId,
            boolean retry
    ) throws Exception {
        String token = getAccessToken(false);
        String boundary = "----CcaQqBoundary" + UUID.randomUUID().toString().replace("-", "");
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        String safeFileName = (displayName != null && !displayName.isBlank() ? displayName : "image.png")
                .replace("\"", "_").replace("\r", "").replace("\n", "");
        out.write(("--" + boundary + "\r\n").getBytes(StandardCharsets.UTF_8));
        out.write(("Content-Disposition: form-data; name=\"file_image\"; filename=\"" + safeFileName + "\"\r\n").getBytes(StandardCharsets.UTF_8));
        out.write(("Content-Type: " + mimeType + "\r\n\r\n").getBytes(StandardCharsets.UTF_8));
        out.write(imageBytes);
        out.write("\r\n".getBytes(StandardCharsets.UTF_8));
        if (replyToMessageId != null && !replyToMessageId.isBlank()) {
            out.write(("--" + boundary + "\r\n").getBytes(StandardCharsets.UTF_8));
            out.write("Content-Disposition: form-data; name=\"msg_id\"\r\n\r\n".getBytes(StandardCharsets.UTF_8));
            out.write(replyToMessageId.getBytes(StandardCharsets.UTF_8));
            out.write("\r\n".getBytes(StandardCharsets.UTF_8));
        }
        out.write(("--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));

        HttpRequest req = HttpRequest.newBuilder(URI.create(apiBaseUrl + path))
                .timeout(HTTP_TIMEOUT)
                .header("Accept", "application/json")
                .header("Authorization", "QQBot " + token)
                .header("X-Union-Appid", config.appId())
                .header("Content-Type", "multipart/form-data; boundary=" + boundary)
                .POST(HttpRequest.BodyPublishers.ofByteArray(out.toByteArray()))
                .build();
        HttpResponse<String> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (resp.statusCode() == 401 && retry) {
            accessToken = "";
            getAccessToken(true);
            sendChannelImage(path, imageBytes, mimeType, displayName, replyToMessageId, false);
            return;
        }
        if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
            String respBody = resp.body() != null ? resp.body() : "";
            String snippet = respBody.length() > 300 ? respBody.substring(0, 300) : respBody;
            throw new IllegalStateException("QQ 频道图片发送失败 (HTTP " + resp.statusCode() + ")"
                    + (!snippet.isEmpty() ? ": " + snippet : ""));
        }
    }

    // --- Utilities ---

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

    private static URI parseImageUri(String rawUrl, boolean enforceHttps) {
        if (rawUrl == null || rawUrl.isBlank()) {
            throw new IllegalArgumentException("QQ 图片地址无效");
        }
        String address = rawUrl.trim();
        String normalized;
        if (address.startsWith("//")) {
            normalized = "https:" + address;
        } else if (address.matches("^[a-zA-Z][a-zA-Z0-9+.-]*:.*")) {
            normalized = address;
        } else {
            normalized = "https://" + address;
        }
        URI uri;
        try {
            uri = URI.create(normalized);
        } catch (Exception ex) {
            throw new IllegalArgumentException("QQ 图片地址无效");
        }
        if (enforceHttps && "http".equalsIgnoreCase(uri.getScheme())) {
            uri = URI.create("https" + normalized.substring(4));
        }
        if (enforceHttps) {
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getUserInfo() != null) {
                throw new IllegalArgumentException("QQ 图片地址必须使用 HTTPS");
            }
        } else if (!"http".equalsIgnoreCase(uri.getScheme()) && !"https".equalsIgnoreCase(uri.getScheme())) {
            throw new IllegalArgumentException("QQ 图片地址无效");
        }
        return uri;
    }

    private static byte[] readLimited(InputStream in, int maxBytes) throws IOException {
        try (InputStream stream = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int total = 0;
            int read;
            while ((read = stream.read(buf)) != -1) {
                total += read;
                if (total > maxBytes) {
                    throw new IllegalArgumentException("单张图片不能超过 10 MB");
                }
                out.write(buf, 0, read);
            }
            return out.toByteArray();
        }
    }

    private static String filenameImageMimeType(String filename) {
        if (filename == null || filename.isBlank()) {
            return null;
        }
        String lower = filename.trim().toLowerCase(Locale.ROOT);
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".gif")) return "image/gif";
        if (lower.endsWith(".webp")) return "image/webp";
        return null;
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

    private static String stripTrailingSlash(String url) {
        return url != null ? url.replaceAll("/+$", "") : "";
    }

    private static String encodePath(String segment) {
        return URLEncoder.encode(segment, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private static void cancelTask(ScheduledFuture<?> task) {
        if (task != null) {
            task.cancel(true);
        }
    }

    private static void safeClose(WebSocket ws, int code, String reason) {
        try {
            ws.sendClose(code, reason);
        } catch (Exception ignored) {
            safeAbort(ws);
        }
    }

    private static void safeAbort(WebSocket ws) {
        try {
            ws.abort();
        } catch (Exception ignored) {
            // ignore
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
