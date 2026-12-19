package cn.nolaurence.proxy.agent.connector;

import cn.nolaurence.proxy.agent.bot.QqBotService;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.ProtocolUtils;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService;
import cn.nolaurence.proxy.agent.workspace.UploadService;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * 对应 apps/server/src/connectors/manager.ts，统一管理飞书与 QQ 机器人连接器生命周期、
 * 入站消息排队与去重、Agent 会话自动路由、结果回传与状态实时上报。
 */
@Service
public class ConnectorManagerService {

    private static final Logger log = LoggerFactory.getLogger(ConnectorManagerService.class);
    private static final long EVENT_TTL_MS = 10 * 60_000L;
    private static final long TURN_TIMEOUT_MS = 60 * 60_000L;

    private final AppStoreService store;
    private final ThreadCoordinatorService threadCoordinator;
    private final UploadService uploadService;
    private final QqBotService qqBotService;
    private final ObjectMapper objectMapper;

    private final Map<String, RunningConnector> running = new ConcurrentHashMap<>();
    private final Map<String, SettingsModels.ConnectorStatus> statuses = new ConcurrentHashMap<>();
    private final Map<String, CompletableFuture<Void>> conversationQueues = new ConcurrentHashMap<>();
    private final Map<String, Long> seenEvents = new ConcurrentHashMap<>();
    private final Map<String, TurnWaiter> turnWaiters = new ConcurrentHashMap<>();
    private final List<Runnable> statusChangeListeners = new CopyOnWriteArrayList<>();
    private final List<Runnable> shellChangeListeners = new CopyOnWriteArrayList<>();
    private final Map<String, ConnectorClient.Factory> factoryOverrides = new ConcurrentHashMap<>();

    private final ExecutorService messageExecutor = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "cca-connector-msg");
        t.setDaemon(true);
        return t;
    });

    private volatile List<SettingsModels.ConnectorConfig> configs = List.of();

    private record RunningConnector(SettingsModels.ConnectorConfig config, ConnectorClient client) {
    }

    private record TurnOutcome(String text, String error, List<WorkspaceModels.MessageAttachment> attachments) {
    }

    private static final class TurnWaiter {
        final List<String> messages = new ArrayList<>();
        final List<WorkspaceModels.MessageAttachment> attachments = new ArrayList<>();
        final CompletableFuture<TurnOutcome> future = new CompletableFuture<>();
    }

    public ConnectorManagerService(
            AppStoreService store,
            ThreadCoordinatorService threadCoordinator,
            UploadService uploadService,
            QqBotService qqBotService,
            ObjectMapper objectMapper
    ) {
        this.store = store;
        this.threadCoordinator = threadCoordinator;
        this.uploadService = uploadService;
        this.qqBotService = qqBotService;
        this.objectMapper = objectMapper;
    }

    @PostConstruct
    public void init() {
        threadCoordinator.addThreadEventListener(this::onThreadEvent);
        try {
            applySettings(store.getSettings().getConnectors(), false);
        } catch (Exception ex) {
            log.warn("[cca-connector] 启动初始化连接器时出现异常: {}", ex.getMessage());
        }
    }

    @PreDestroy
    public void shutdown() {
        List<RunningConnector> active = new ArrayList<>(running.values());
        running.clear();
        for (Map.Entry<String, TurnWaiter> entry : turnWaiters.entrySet()) {
            entry.getValue().future.complete(new TurnOutcome(null, "连接器服务正在关闭", List.of()));
        }
        turnWaiters.clear();
        for (RunningConnector rc : active) {
            try {
                rc.client().stop();
            } catch (Exception ex) {
                log.warn("[connector:{}] 停止失败: {}", rc.config().id(), ex.getMessage());
            }
        }
        messageExecutor.shutdownNow();
    }

    public void addStatusChangeListener(Runnable listener) {
        if (listener != null) {
            statusChangeListeners.add(listener);
        }
    }

    public void addShellChangeListener(Runnable listener) {
        if (listener != null) {
            shellChangeListeners.add(listener);
        }
    }

    /**
     * 供测试注入模拟连接器客户端工厂。
     */
    public void setClientFactoryOverride(String platform, ConnectorClient.Factory factory) {
        if (factory == null) {
            factoryOverrides.remove(platform);
        } else {
            factoryOverrides.put(platform, factory);
        }
    }

    public synchronized void applySettings(List<SettingsModels.ConnectorConfig> incomingConfigs) {
        applySettings(incomingConfigs, true);
    }

    private synchronized void applySettings(List<SettingsModels.ConnectorConfig> incomingConfigs, boolean strictOwnership) {
        List<SettingsModels.ConnectorConfig> nextConfigs = incomingConfigs != null
                ? new ArrayList<>(incomingConfigs)
                : new ArrayList<>();

        Map<String, WorkspaceModels.Project> projectsById = new HashMap<>();
        for (WorkspaceModels.Project p : store.listProjects()) {
            projectsById.put(p.id(), p);
        }

        Set<String> invalidIds = new HashSet<>();
        for (SettingsModels.ConnectorConfig config : nextConfigs) {
            if (!config.enabled()) {
                continue;
            }
            // QQ 连接器直接对接个人助手，不要求绑定工作区；飞书等其他连接器仍需校验工作区归属
            if ("qq".equals(config.platform())) {
                if (config.ownerId() == null || config.ownerId().isBlank()) {
                    String label = config.name() != null && !config.name().isBlank() ? config.name() : config.id();
                    if (strictOwnership) {
                        throw new IllegalArgumentException(label + " 缺少所有者配置");
                    }
                    invalidIds.add(config.id());
                    statuses.put(config.id(), new SettingsModels.ConnectorStatus(
                            config.id(), "error", label + " 缺少所有者配置", System.currentTimeMillis()
                    ));
                }
                continue;
            }
            WorkspaceModels.Project project = config.projectId() != null ? projectsById.get(config.projectId()) : null;
            if (config.ownerId() == null || config.ownerId().isBlank()
                    || project == null
                    || !config.ownerId().equals(project.ownerId())) {
                String label = config.name() != null && !config.name().isBlank() ? config.name() : config.id();
                if (strictOwnership) {
                    throw new IllegalArgumentException(label + " 关联的工作区与所有者不匹配");
                }
                invalidIds.add(config.id());
                statuses.put(config.id(), new SettingsModels.ConnectorStatus(
                        config.id(), "error", label + " 关联的工作区与所有者不匹配", System.currentTimeMillis()
                ));
            }
        }

        this.configs = List.copyOf(nextConfigs);
        Map<String, SettingsModels.ConnectorConfig> nextById = new HashMap<>();
        for (SettingsModels.ConnectorConfig c : nextConfigs) {
            nextById.put(c.id(), c);
        }

        List<RunningConnector> clientsToStop = new ArrayList<>();
        for (Map.Entry<String, RunningConnector> entry : new ArrayList<>(running.entrySet())) {
            String id = entry.getKey();
            RunningConnector current = entry.getValue();
            SettingsModels.ConnectorConfig next = nextById.get(id);
            if (next != null && next.enabled() && !invalidIds.contains(id) && configEquals(current.config(), next)) {
                continue;
            }
            if (next != null && next.enabled() && !invalidIds.contains(id) && hasCredentials(next)) {
                startConnector(next);
            } else {
                running.remove(id, current);
            }
            clientsToStop.add(current);
        }

        for (RunningConnector old : clientsToStop) {
            try {
                old.client().stop();
            } catch (Exception ex) {
                log.error("[connector:{}] 停止失败: {}", old.config().id(), ex.getMessage());
            }
        }

        for (SettingsModels.ConnectorConfig config : nextConfigs) {
            if (!config.enabled()) {
                setStatus(config.id(), "disabled", "已停用", false);
                continue;
            }
            if (invalidIds.contains(config.id())) {
                continue;
            }
            if (!hasCredentials(config)) {
                setStatus(config.id(), "error", "缺少 App ID 或 App Secret", false);
                continue;
            }
            if (!"qq".equals(config.platform()) && !"feishu".equals(config.platform())) {
                setStatus(config.id(), "error", "不支持的连接器平台: " + config.platform(), false);
                continue;
            }
            if (running.containsKey(config.id())) {
                continue;
            }
            startConnector(config);
        }

        statuses.keySet().removeIf(id -> !nextById.containsKey(id));
        notifyStatusListeners();
    }

    public List<SettingsModels.ConnectorStatus> getStatusesForOwner(String username) {
        if (username == null || username.isBlank()) {
            return List.of();
        }
        List<SettingsModels.ConnectorStatus> out = new ArrayList<>();
        long now = System.currentTimeMillis();
        for (SettingsModels.ConnectorConfig c : store.getSettings().getConnectors()) {
            if (!username.equals(c.ownerId())) {
                continue;
            }
            SettingsModels.ConnectorStatus status = statuses.get(c.id());
            if (status != null) {
                out.add(status);
            } else {
                out.add(new SettingsModels.ConnectorStatus(
                        c.id(),
                        c.enabled() ? "connecting" : "disabled",
                        c.enabled() ? null : "已停用",
                        now
                ));
            }
        }
        return out;
    }

    // --- Client lifecycle ---

    private void startConnector(SettingsModels.ConnectorConfig config) {
        ConnectorClient[] holder = new ConnectorClient[1];
        ConnectorClient.Callbacks callbacks = new ConnectorClient.Callbacks() {
            @Override
            public void onMessage(ConnectorClient.InboundConnectorMessage message) {
                RunningConnector active = running.get(config.id());
                if (holder[0] == null || active == null || active.client() != holder[0]) {
                    discardAttachments(config.ownerId(), message);
                    return;
                }
                handleInbound(config.id(), message);
            }

            @Override
            public void onStatus(String state, String message) {
                RunningConnector active = running.get(config.id());
                if (holder[0] != null && active != null && active.client() == holder[0]) {
                    setStatus(config.id(), state, message, true);
                    if ("qq".equals(config.platform()) && "connected".equals(state)) {
                        ConnectorClient connectedClient = holder[0];
                        messageExecutor.submit(() -> {
                            try {
                                qqBotService.syncDefaultThreadTitles(config.id(), connectedClient::resolvePeerName);
                            } catch (Exception ex) {
                                log.debug("[connector:{}] 同步 QQ 群名称异常: {}", config.id(), ex.getMessage());
                            }
                        });
                    }
                }
            }
        };

        ConnectorClient client = createClient(config, callbacks);
        holder[0] = client;
        running.put(config.id(), new RunningConnector(config, client));
        setStatus(config.id(), "connecting", null, false);
        try {
            client.start();
        } catch (Exception ex) {
            RunningConnector active = running.get(config.id());
            if (active != null && active.client() == client) {
                setStatus(config.id(), "error", errorMessage(ex), true);
                log.error("[connector:{}] 启动失败: {}", config.id(), ex.getMessage(), ex);
            }
        }
    }

    private ConnectorClient createClient(SettingsModels.ConnectorConfig config, ConnectorClient.Callbacks callbacks) {
        ConnectorClient.Factory override = factoryOverrides.get(config.platform());
        if (override != null) {
            return override.create(config, callbacks);
        }
        if ("qq".equals(config.platform())) {
            return new QqConnectorClient(config, callbacks, uploadService, objectMapper);
        }
        if ("feishu".equals(config.platform())) {
            return new FeishuConnectorClient(config, callbacks, objectMapper);
        }
        throw new IllegalArgumentException("不支持的连接器平台: " + config.platform());
    }

    private void setStatus(String id, String state, String message, boolean emit) {
        SettingsModels.ConnectorStatus current = statuses.get(id);
        if (current != null && Objects.equals(current.state(), state) && Objects.equals(current.message(), message)) {
            return;
        }
        statuses.put(id, new SettingsModels.ConnectorStatus(id, state, message, System.currentTimeMillis()));
        if (emit) {
            notifyStatusListeners();
        }
    }

    private void notifyStatusListeners() {
        for (Runnable listener : statusChangeListeners) {
            try {
                listener.run();
            } catch (Exception ex) {
                log.debug("[cca-connector] 状态监听通知失败: {}", ex.getMessage());
            }
        }
    }

    private void notifyShellListeners() {
        for (Runnable listener : shellChangeListeners) {
            try {
                listener.run();
            } catch (Exception ex) {
                log.debug("[cca-connector] Shell 变更通知失败: {}", ex.getMessage());
            }
        }
    }

    // --- Inbound message orchestration ---

    private void handleInbound(String connectorId, ConnectorClient.InboundConnectorMessage message) {
        RunningConnector current = running.get(connectorId);
        if (current == null || !Objects.equals(current.config().platform(), message.target().platform())) {
            discardAttachments(current != null ? current.config().ownerId() : null, message);
            return;
        }
        List<String> allowed = current.config().allowedUserIds();
        if (allowed != null && !allowed.isEmpty() && !allowed.contains(message.senderId())) {
            discardAttachments(current.config().ownerId(), message);
            return;
        }
        if (isDuplicate(connectorId, message.eventId())) {
            discardAttachments(current.config().ownerId(), message);
            return;
        }

        String attachmentOwnerId = current.config().ownerId();
        String queueKey = connectorId + "\u0000" + message.conversationId();
        CompletableFuture<Void> nextTask = conversationQueues.compute(queueKey, (k, previous) -> {
            CompletableFuture<Void> base = previous != null ? previous.exceptionally(ex -> null) : CompletableFuture.completedFuture(null);
            return base.thenRunAsync(() -> processMessage(connectorId, message, attachmentOwnerId), messageExecutor);
        });
        nextTask.whenComplete((ignored, err) -> conversationQueues.remove(queueKey, nextTask));
    }

    private boolean isDuplicate(String connectorId, String eventId) {
        long now = System.currentTimeMillis();
        seenEvents.entrySet().removeIf(e -> now - e.getValue() > EVENT_TTL_MS);
        String key = connectorId + "\u0000" + eventId;
        return seenEvents.putIfAbsent(key, now) != null;
    }

    private void processMessage(
            String connectorId,
            ConnectorClient.InboundConnectorMessage message,
            String attachmentOwnerId
    ) {
        RunningConnector current = running.get(connectorId);
        if (current == null || !Objects.equals(current.config().platform(), message.target().platform())) {
            discardAttachments(attachmentOwnerId, message);
            return;
        }

        // QQ 连接器直连个人助手：每人/每群独立线程，所有登录用户可在 QQ 标签页实时查看
        if ("qq".equals(current.config().platform())) {
            qqBotService.handleInboundMessage(current.config(), message, current.client());
            return;
        }

        boolean attachmentsAccepted = false;
        try {
            WorkspaceModels.ThreadMeta thread = findOrCreateThread(current.config(), message);
            TurnWaiter waiter = new TurnWaiter();
            if (turnWaiters.putIfAbsent(thread.getId(), waiter) != null) {
                throw new IllegalStateException("当前外部会话仍有任务运行");
            }

            String actor = (current.config().ownerId() != null && !current.config().ownerId().isBlank())
                    ? current.config().ownerId()
                    : (thread.getUserId() != null ? thread.getUserId() : "");
            try {
                threadCoordinator.startTurn(
                        thread,
                        actor,
                        new RuntimeModels.TurnInput(message.text(), message.attachments())
                );
                attachmentsAccepted = true;
            } catch (Exception ex) {
                finishWaiter(thread.getId(), new TurnOutcome(null, errorMessage(ex), List.of()));
            }

            TurnOutcome outcome;
            try {
                outcome = waiter.future.get(TURN_TIMEOUT_MS, TimeUnit.MILLISECONDS);
            } catch (java.util.concurrent.TimeoutException ex) {
                finishWaiter(thread.getId(), new TurnOutcome(null, "Agent 响应超时", List.of()));
                throw new IllegalStateException("Agent 响应超时");
            }

            if (outcome.error() != null && !outcome.error().isBlank()) {
                throw new IllegalStateException(outcome.error());
            }
            boolean hasText = outcome.text() != null && !outcome.text().isBlank();
            boolean hasAttachments = outcome.attachments() != null && !outcome.attachments().isEmpty();
            if (!hasText && !hasAttachments) {
                throw new IllegalStateException("Agent 未返回消息");
            }

            ConnectorClient replyClient = compatibleClient(current.config().id(), message.target().platform());
            if (replyClient == null) {
                throw new IllegalStateException("连接器已停用或平台配置已变更");
            }
            replyClient.send(
                    message.target(),
                    outcome.text() != null ? outcome.text() : "",
                    message.messageId(),
                    outcome.attachments() != null ? outcome.attachments() : List.of()
            );
        } catch (Exception ex) {
            if (!attachmentsAccepted) {
                discardAttachments(attachmentOwnerId, message);
            }
            String failure = "处理消息失败：" + errorMessage(ex);
            log.error("[connector:{}] {}", current.config().id(), failure);
            ConnectorClient replyClient = compatibleClient(current.config().id(), message.target().platform());
            if (replyClient != null) {
                try {
                    replyClient.send(message.target(), failure, message.messageId(), List.of());
                } catch (Exception sendErr) {
                    log.error("[connector:{}] 错误消息回传失败: {}", current.config().id(), sendErr.getMessage());
                }
            }
        }
    }

    private WorkspaceModels.ThreadMeta findOrCreateThread(
            SettingsModels.ConnectorConfig config,
            ConnectorClient.InboundConnectorMessage message
    ) {
        String expectedModelKey = modelKey(config.model());
        for (WorkspaceModels.ThreadMeta thread : store.listThreads()) {
            if (thread.isArchived()) {
                continue;
            }
            String runtime = thread.getRuntime() != null ? thread.getRuntime() : ProtocolUtils.DEFAULT_AGENT_RUNTIME;
            if (!"codex".equals(runtime)) {
                continue;
            }
            WorkspaceModels.ThreadConnectorRef ref = thread.getConnector();
            if (ref == null) {
                continue;
            }
            if (Objects.equals(ref.connectorId(), config.id())
                    && Objects.equals(ref.conversationId(), message.conversationId())
                    && Objects.equals(thread.getProjectId(), config.projectId())
                    && thread.getModel() != null
                    && expectedModelKey.equals(modelKey(thread.getModel()))) {
                return thread;
            }
        }

        long now = System.currentTimeMillis();
        String rawTitle = config.name() + " · " + message.conversationLabel();
        String title = rawTitle.length() > 80 ? rawTitle.substring(0, 80) : rawTitle;
        WorkspaceModels.ThreadMeta thread = new WorkspaceModels.ThreadMeta();
        thread.setId(UUID.randomUUID().toString());
        thread.setProjectId(config.projectId());
        thread.setTitle(title);
        thread.setRuntime(ProtocolUtils.DEFAULT_AGENT_RUNTIME);
        thread.setModel(config.model());
        thread.setModelProviderId(config.model() != null ? config.model().providerId() : ProtocolUtils.DEFAULT_MODEL_PROVIDER_ID);
        thread.setAgentMode("standard");
        thread.setPermissionMode("auto");
        thread.setUserId(config.ownerId());
        thread.setCreatedAt(now);
        thread.setUpdatedAt(now);
        thread.setArchived(false);
        thread.setConnector(new WorkspaceModels.ThreadConnectorRef(
                config.id(),
                config.platform(),
                message.conversationId()
        ));
        store.saveThread(thread);
        notifyShellListeners();
        return thread;
    }

    private void onThreadEvent(String threadId, Map<String, Object> event) {
        TurnWaiter waiter = turnWaiters.get(threadId);
        if (waiter == null || event == null) {
            return;
        }
        String kind = String.valueOf(event.getOrDefault("kind", ""));
        switch (kind) {
            case "assistant.message" -> {
                Object msgObj = event.get("message");
                if (msgObj instanceof RuntimeModels.ChatMessage msg) {
                    synchronized (waiter) {
                        if (msg.text() != null && !msg.text().isBlank()) {
                            waiter.messages.add(msg.text().trim());
                        }
                        if (msg.attachments() != null && !msg.attachments().isEmpty()) {
                            waiter.attachments.addAll(msg.attachments());
                        }
                    }
                }
            }
            case "error" -> {
                Object msgObj = event.get("message");
                String err = msgObj != null && !String.valueOf(msgObj).isBlank() ? String.valueOf(msgObj) : "执行失败";
                finishWaiter(threadId, new TurnOutcome(null, err, List.of()));
            }
            case "turn.end" -> {
                String text;
                List<WorkspaceModels.MessageAttachment> atts;
                synchronized (waiter) {
                    text = String.join("\n\n", waiter.messages).trim();
                    atts = List.copyOf(waiter.attachments);
                }
                finishWaiter(threadId, new TurnOutcome(text, null, atts));
            }
            default -> {
                // ignore delta/tool events
            }
        }
    }

    private void finishWaiter(String threadId, TurnOutcome outcome) {
        TurnWaiter waiter = turnWaiters.remove(threadId);
        if (waiter != null) {
            waiter.future.complete(outcome);
        }
    }

    private ConnectorClient compatibleClient(String connectorId, String platform) {
        RunningConnector current = running.get(connectorId);
        if (current != null && Objects.equals(current.config().platform(), platform)) {
            return current.client();
        }
        return null;
    }

    private void discardAttachments(String ownerId, ConnectorClient.InboundConnectorMessage message) {
        if (ownerId == null || ownerId.isBlank() || message == null || message.attachments() == null) {
            return;
        }
        for (RuntimeModels.TurnAttachment att : message.attachments()) {
            if (att != null && att.imageId() != null && !att.imageId().isBlank()) {
                uploadService.deleteUploadQuietly(ownerId, att.imageId(), "image");
            }
        }
    }

    private static boolean hasCredentials(SettingsModels.ConnectorConfig config) {
        return config.appId() != null && !config.appId().isBlank()
                && config.appSecret() != null && !config.appSecret().isBlank();
    }

    private static boolean configEquals(SettingsModels.ConnectorConfig a, SettingsModels.ConnectorConfig b) {
        return Objects.equals(a.id(), b.id())
                && Objects.equals(a.name(), b.name())
                && Objects.equals(a.platform(), b.platform())
                && a.enabled() == b.enabled()
                && Objects.equals(Boolean.TRUE.equals(a.preRelease()), Boolean.TRUE.equals(b.preRelease()))
                && Objects.equals(a.appId(), b.appId())
                && Objects.equals(a.appSecret(), b.appSecret())
                && Objects.equals(a.projectId(), b.projectId())
                && Objects.equals(a.model(), b.model())
                && Objects.equals(a.allowedUserIds(), b.allowedUserIds())
                && Objects.equals(a.ownerId(), b.ownerId());
    }

    private static String modelKey(SettingsModels.ModelRef model) {
        if (model == null) {
            return "";
        }
        return (model.providerId() != null ? model.providerId() : "")
                + "\u0000"
                + (model.modelId() != null ? model.modelId() : "")
                + "\u0000"
                + (model.reasoningEffort() != null ? model.reasoningEffort() : "");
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
