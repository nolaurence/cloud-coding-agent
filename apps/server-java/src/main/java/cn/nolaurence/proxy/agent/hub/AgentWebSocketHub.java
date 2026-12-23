package cn.nolaurence.proxy.agent.hub;

import cn.nolaurence.proxy.agent.auth.AuthService;
import cn.nolaurence.proxy.agent.auth.UserRoleChangedEvent;
import cn.nolaurence.proxy.agent.connector.ConnectorManagerService;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.AuthModels;
import cn.nolaurence.proxy.agent.protocol.model.ProtocolUtils;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService;
import cn.nolaurence.proxy.agent.runtime.plugins.SkillService;
import cn.nolaurence.proxy.agent.terminal.TerminalManagerService;
import cn.nolaurence.proxy.agent.workspace.ProviderDiscoveryService;
import cn.nolaurence.proxy.agent.workspace.WorkspaceProjectService;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.event.EventListener;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.TextWebSocketHandler;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.stream.Collectors;

/**
 * WebSocket 业务消息分发中心（对应 apps/server/src/hub.ts）。
 */
@Component
public class AgentWebSocketHub extends TextWebSocketHandler {

    private static final Logger log = LoggerFactory.getLogger(AgentWebSocketHub.class);
    public static final CloseStatus CLOSE_UNAUTHORIZED = new CloseStatus(4401, "unauthorized");

    private final AuthService authService;
    private final AppStoreService store;
    private final WorkspaceProjectService workspaceProjectService;
    private final ProviderDiscoveryService providerDiscoveryService;
    private final TerminalManagerService terminalManagerService;
    private final ThreadCoordinatorService threadCoordinatorService;
    private final SkillService skillService;
    private final ConnectorManagerService connectorManagerService;
    private final ObjectMapper objectMapper;
    private final Map<String, WsCommandHandler> commandHandlers = new ConcurrentHashMap<>();

    private final Map<String, WsClientSession> clients = new ConcurrentHashMap<>();

    public AgentWebSocketHub(
            AuthService authService,
            AppStoreService store,
            WorkspaceProjectService workspaceProjectService,
            ProviderDiscoveryService providerDiscoveryService,
            TerminalManagerService terminalManagerService,
            ThreadCoordinatorService threadCoordinatorService,
            SkillService skillService,
            ConnectorManagerService connectorManagerService,
            List<WsCommandHandler> handlers,
            ObjectMapper objectMapper
    ) {
        this.authService = authService;
        this.store = store;
        this.workspaceProjectService = workspaceProjectService;
        this.providerDiscoveryService = providerDiscoveryService;
        this.terminalManagerService = terminalManagerService;
        this.threadCoordinatorService = threadCoordinatorService;
        this.skillService = skillService;
        this.connectorManagerService = connectorManagerService;
        this.objectMapper = objectMapper;
        for (WsCommandHandler handler : handlers) {
            for (String type : handler.supportedTypes()) {
                commandHandlers.put(type, handler);
            }
        }
    }

    @PostConstruct
    public void initListeners() {
        terminalManagerService.addEventListener((ownerId, event) -> {
            for (WsClientSession conn : clients.values()) {
                if (ownerId.equals(conn.getUser().username())) {
                    sendJson(conn, Map.of("type", "terminal.event", "event", event));
                }
            }
        });
        threadCoordinatorService.addThreadEventListener(this::broadcastThreadEvent);
        threadCoordinatorService.addShellChangeListener(this::broadcastShell);
        connectorManagerService.addStatusChangeListener(this::broadcastAllConnectorStatuses);
        connectorManagerService.addShellChangeListener(this::broadcastShell);
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession session) throws Exception {
        Object tokenObj = session.getAttributes().get(WebSocketConfig.ATTR_TOKEN);
        String token = tokenObj instanceof String s ? s : null;
        AuthModels.TokenPayload payload = token != null ? authService.verifyToken(token) : null;
        if (payload == null) {
            sendRaw(session, Map.of("type", "auth.error", "message", "未授权,请重新登录"));
            session.close(CLOSE_UNAUTHORIZED);
            return;
        }
        AuthModels.AuthUser user = new AuthModels.AuthUser(payload.username(), payload.role());
        clients.put(session.getId(), new WsClientSession(session, user));
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
        WsClientSession removed = clients.remove(session.getId());
        if (removed != null) {
            removed.threadSubscriptions().clear();
            removed.pendingThreadSubscriptions().clear();
        }
    }

    @Scheduled(fixedDelay = 30_000)
    public void sendHeartbeats() {
        for (WsClientSession client : clients.values()) {
            client.sendPing();
        }
    }

    @EventListener
    public void onUserRoleChanged(UserRoleChangedEvent event) {
        for (WsClientSession conn : clients.values()) {
            if (conn.getUser().username().equals(event.username())) {
                conn.setUser(new AuthModels.AuthUser(event.username(), event.role()));
                sendJson(conn, Map.of("type", "auth.user", "user", conn.getUser()));
                if (conn.isShellSubscribed()) {
                    sendJson(conn, Map.of("type", "settings", "data", settingsFor(conn)));
                    if ("admin".equals(event.role())) {
                        sendJson(conn, Map.of(
                                "type", "connectors.status",
                                "data", connectorManagerService.getStatusesForOwner(event.username())
                        ));
                    }
                }
            }
        }
    }

    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage message) {
        WsClientSession conn = clients.get(session.getId());
        if (conn == null) {
            return;
        }
        JsonNode root;
        try {
            root = objectMapper.readTree(message.getPayload());
        } catch (Exception ignored) {
            return;
        }
        if (root == null || !root.isObject()) {
            return;
        }
        String id = root.path("id").asText("");
        String type = root.path("type").asText("");
        if (type.isEmpty()) {
            return;
        }
        try {
            dispatch(conn, id, type, root);
        } catch (Exception ex) {
            String msg = ex.getMessage() != null && !ex.getMessage().isBlank() ? ex.getMessage() : ex.toString();
            replyError(conn, id, msg);
        }
    }

    private void dispatch(WsClientSession conn, String id, String type, JsonNode msg) throws Exception {
        switch (type) {
            case "shell.subscribe" -> {
                conn.setShellSubscribed(true);
                sendJson(conn, Map.of("type", "shell", "data", shellStateFor(conn)));
                sendJson(conn, Map.of("type", "settings", "data", settingsFor(conn)));
                sendJson(conn, Map.of("type", "skills", "data", skillService.listSkills()));
                if (isAdmin(conn)) {
                    WsCommandHandler connectorHandler = commandHandlers.get("connectors.status");
                    Object statuses = connectorHandler != null ? connectorHandler.handle(conn, "connectors.status", msg, this) : List.of();
                    sendJson(conn, Map.of("type", "connectors.status", "data", statuses));
                }
                replyOk(conn, id, null);
            }
            case "workspace.create" -> {
                String name = msg.path("name").asText("");
                WorkspaceModels.Project project = workspaceProjectService.createUserWorkspace(conn.getUser().username(), name);
                broadcastShell();
                replyOk(conn, id, project.toWorkspace());
            }
            case "workspace.remove" -> {
                String projectId = msg.path("projectId").asText("");
                requireOwnedProject(conn, projectId);
                List<WorkspaceModels.ThreadMeta> projectThreads = store.listThreads().stream()
                        .filter(t -> projectId.equals(t.getProjectId()))
                        .toList();
                if (projectThreads.stream().anyMatch(t -> !t.isArchived())) {
                    throw new IllegalArgumentException("请先归档或清空工作区内的会话");
                }
                if (store.getSettings().getConnectors().stream()
                        .anyMatch(c -> !"qq".equals(c.platform()) && projectId.equals(c.projectId()))) {
                    throw new IllegalArgumentException("请先移除使用该工作区的连接器");
                }
                for (WorkspaceModels.ThreadMeta thread : projectThreads) {
                    store.removeThread(thread.getId());
                }
                store.removeProject(projectId);
                broadcastShell();
                replyOk(conn, id, null);
            }
            case "settings.get" -> replyOk(conn, id, settingsFor(conn));
            case "settings.update" -> {
                requireAdmin(conn);
                handleSettingsUpdate(conn, msg.get("settings"));
                replyOk(conn, id, null);
            }
            case "models.list" -> {
                List<SettingsModels.ModelOption> models = ProtocolUtils.flattenModels(store.getSettings(), List.of());
                if (store.normalizeStoredReasoningEfforts(models)) {
                    broadcastSettings();
                    broadcastShell();
                }
                replyOk(conn, id, models);
            }
            case "provider.models.discover" -> {
                requireAdmin(conn);
                SettingsModels.ProviderModelDiscoveryConfig provider = objectMapper.treeToValue(
                        msg.get("provider"),
                        SettingsModels.ProviderModelDiscoveryConfig.class
                );
                replyOk(conn, id, providerDiscoveryService.discover(provider));
            }
            case "connectors.status" -> {
                requireAdmin(conn);
                WsCommandHandler handler = commandHandlers.get(type);
                replyOk(conn, id, handler != null ? handler.handle(conn, type, msg, this) : List.of());
            }
            default -> {
                WsCommandHandler handler = commandHandlers.get(type);
                if (handler != null) {
                    replyOk(conn, id, handler.handle(conn, type, msg, this));
                } else {
                    throw new IllegalArgumentException("该指令尚未在 Java 后端完成迁移: " + type);
                }
            }
        }
    }

    private void handleSettingsUpdate(WsClientSession conn, JsonNode settingsNode) throws JsonProcessingException {
        if (settingsNode == null || !settingsNode.isObject()) {
            throw new IllegalArgumentException("设置参数无效");
        }
        SettingsModels.AppSettings incoming = objectMapper.treeToValue(settingsNode, SettingsModels.AppSettings.class);
        SettingsModels.AppSettings prev = store.getSettings();

        if (incoming.getImageGenerationEnabled() == null) {
            incoming.setImageGenerationEnabled(prev.getImageGenerationEnabled() != null ? prev.getImageGenerationEnabled() : Boolean.TRUE);
        }

        // 规范化并保留 Mem0 配置（apiKey 留空时沿用已保存密钥）
        if (incoming.getMem0() == null) {
            incoming.setMem0(prev.getMem0());
        } else {
            SettingsModels.Mem0Config rawMem0 = incoming.getMem0();
            String mode = "self_hosted".equalsIgnoreCase(rawMem0.mode()) ? "self_hosted" : "cloud";
            String baseUrl = rawMem0.baseUrl() != null ? rawMem0.baseUrl().trim() : "";
            String apiKey = rawMem0.apiKey() != null ? rawMem0.apiKey().trim() : "";
            if (apiKey.isEmpty() && prev.getMem0() != null && prev.getMem0().apiKey() != null) {
                apiKey = prev.getMem0().apiKey();
            }
            Integer topK = rawMem0.topK();
            if (topK != null && (topK < 1 || topK > 20)) {
                throw new IllegalArgumentException("Mem0 召回条数 topK 必须在 1~20 之间");
            }
            Double scoreThreshold = rawMem0.scoreThreshold();
            if (scoreThreshold != null && (scoreThreshold.isNaN() || scoreThreshold < 0 || scoreThreshold > 1)) {
                throw new IllegalArgumentException("Mem0 相似度阈值必须在 0~1 之间");
            }
            incoming.setMem0(new SettingsModels.Mem0Config(
                    rawMem0.enabled(),
                    mode,
                    baseUrl.isEmpty() ? null : baseUrl,
                    apiKey.isEmpty() ? null : apiKey,
                    rawMem0.orgId() != null && !rawMem0.orgId().isBlank() ? rawMem0.orgId().trim() : null,
                    rawMem0.projectId() != null && !rawMem0.projectId().isBlank() ? rawMem0.projectId().trim() : null,
                    rawMem0.agentId() != null && !rawMem0.agentId().isBlank() ? rawMem0.agentId().trim() : null,
                    topK,
                    rawMem0.rerank(),
                    rawMem0.keywordSearch(),
                    scoreThreshold,
                    rawMem0.profileEnabled()
            ));
        }

        // 校验 MCP 服务器 ID 唯一性
        Set<String> mcpIds = new HashSet<>();
        for (SettingsModels.McpServerConfig server : incoming.getMcpServers()) {
            String serverId = server.id() == null ? "" : server.id().trim();
            if (serverId.isEmpty()) {
                throw new IllegalArgumentException("MCP 服务器标识不能为空");
            }
            if (!mcpIds.add(serverId)) {
                throw new IllegalArgumentException("MCP 服务器标识不能重复");
            }
        }

        // 校验模型上下文窗口配置
        for (SettingsModels.ModelProviderConfig provider : incoming.getProviders()) {
            if (provider.models() == null) {
                continue;
            }
            for (SettingsModels.ModelEntry model : provider.models()) {
                if (model.contextWindowTokens() != null && model.contextWindowTokens() <= 0) {
                    throw new IllegalArgumentException("模型上下文窗口必须为正整数");
                }
            }
        }

        // 合并其他管理员的连接器，校验并回填当前用户留空的 appSecret
        List<SettingsModels.ModelOption> modelOptions = ProtocolUtils.flattenModels(incoming, List.of());
        String username = conn.getUser().username();
        List<SettingsModels.ConnectorConfig> otherConnectors = prev.getConnectors().stream()
                .filter(c -> !username.equals(c.ownerId()))
                .toList();
        Set<String> reservedIds = otherConnectors.stream()
                .map(SettingsModels.ConnectorConfig::id)
                .collect(Collectors.toSet());

        Set<String> seenIds = new HashSet<>();
        List<SettingsModels.ConnectorConfig> myConnectors = new ArrayList<>();
        for (SettingsModels.ConnectorConfig c : incoming.getConnectors()) {
            String cid = c.id() == null ? "" : c.id().trim();
            String name = c.name() == null ? "" : c.name().trim();
            String platform = c.platform() == null ? "" : c.platform().trim();
            String appId = c.appId() == null ? "" : c.appId().trim();
            String projectId = c.projectId() == null ? "" : c.projectId().trim();
            if (cid.isEmpty()) {
                throw new IllegalArgumentException("连接器标识不能为空");
            }
            if (reservedIds.contains(cid)) {
                throw new IllegalArgumentException("连接器标识已被其他用户使用");
            }
            if (!seenIds.add(cid)) {
                throw new IllegalArgumentException("连接器标识不能重复");
            }
            if (!"qq".equals(platform) && !"feishu".equals(platform)) {
                throw new IllegalArgumentException("连接器平台无效");
            }
            String secret = c.appSecret() == null ? "" : c.appSecret().trim();
            if (secret.isEmpty()) {
                secret = prev.getConnectors().stream()
                        .filter(old -> cid.equals(old.id()) && username.equals(old.ownerId()))
                        .map(SettingsModels.ConnectorConfig::appSecret)
                        .findFirst()
                        .orElse("");
            }
            boolean requiresWorkspace = !"qq".equals(platform);
            String normalizedProjectId = requiresWorkspace ? projectId : "";
            if (name.isEmpty() || appId.isEmpty() || secret.isEmpty() || (requiresWorkspace && normalizedProjectId.isEmpty())) {
                throw new IllegalArgumentException(requiresWorkspace
                        ? "连接器名称、App ID（AK）、App Secret（AS）和工作区必填"
                        : "连接器名称、App ID（AK）和 App Secret（AS）必填");
            }
            if (requiresWorkspace) {
                WorkspaceModels.Project project = store.findProject(normalizedProjectId).orElse(null);
                if (project == null || !username.equals(project.ownerId())) {
                    throw new IllegalArgumentException(name + " 关联的工作区与所有者不匹配");
                }
            }
            if (c.model() == null) {
                throw new IllegalArgumentException(name + " 选择的模型不存在");
            }
            SettingsModels.ModelRef normalizedModel = ProtocolUtils.normalizeModelRefReasoning(c.model(), modelOptions);
            boolean modelExists = modelOptions.stream().anyMatch(opt ->
                    Objects.equals(opt.ref().providerId(), normalizedModel.providerId())
                            && Objects.equals(opt.ref().modelId(), normalizedModel.modelId())
            );
            if (!modelExists) {
                throw new IllegalArgumentException(name + " 选择的模型不存在");
            }
            List<String> cleanedAllowed = c.allowedUserIds() == null
                    ? List.of()
                    : c.allowedUserIds().stream()
                            .filter(Objects::nonNull)
                            .map(String::trim)
                            .filter(s -> !s.isEmpty())
                            .distinct()
                            .toList();
            myConnectors.add(new SettingsModels.ConnectorConfig(
                    cid,
                    name,
                    platform,
                    c.enabled(),
                    Boolean.TRUE.equals(c.preRelease()),
                    appId,
                    secret,
                    normalizedProjectId,
                    normalizedModel,
                    cleanedAllowed,
                    username
            ));
        }

        List<SettingsModels.ConnectorConfig> mergedConnectors = new ArrayList<>(otherConnectors);
        mergedConnectors.addAll(myConnectors);
        incoming.setConnectors(mergedConnectors);

        if (incoming.getDefaultModel() != null) {
            incoming.setDefaultModel(ProtocolUtils.normalizeModelRefReasoning(incoming.getDefaultModel(), modelOptions));
        }

        boolean providersChanged = !Objects.equals(prev.getProviders(), incoming.getProviders());
        store.saveSettings(incoming);
        connectorManagerService.applySettings(incoming.getConnectors());
        if (providersChanged) {
            store.normalizeStoredReasoningEfforts(modelOptions);
            broadcastShell();
        }
        broadcastSettings();
        broadcastAllConnectorStatuses();
    }

    public WorkspaceModels.ShellState shellStateFor(WsClientSession conn) {
        String username = conn.getUser().username();
        List<WorkspaceModels.Workspace> visibleProjects = store.listProjects().stream()
                .filter(p -> username.equals(p.ownerId()))
                .map(WorkspaceModels.Project::toWorkspace)
                .toList();

        List<WorkspaceModels.ThreadMeta> visibleThreads = store.listThreads().stream()
                .filter(t -> store.getThreadAccess(username, t) != null)
                .sorted(Comparator.comparingLong(WorkspaceModels.ThreadMeta::getUpdatedAt).reversed())
                .map(t -> {
                    String access = store.getThreadAccess(username, t);
                    boolean shared = store.findShare(t.getId()) != null;
                    return t.withViewMetadata(access, shared ? Boolean.TRUE : null);
                })
                .toList();

        Set<String> visibleIds = visibleThreads.stream()
                .map(WorkspaceModels.ThreadMeta::getId)
                .collect(Collectors.toSet());
        List<String> runningIds = threadCoordinatorService.runningThreadIds().stream()
                .filter(visibleIds::contains)
                .toList();

        return new WorkspaceModels.ShellState(visibleProjects, visibleThreads, runningIds);
    }

    public SettingsModels.AppSettings settingsFor(WsClientSession conn) {
        SettingsModels.AppSettings current = store.getSettings();
        String username = conn.getUser().username();
        if (isAdmin(conn)) {
            SettingsModels.AppSettings copy = current.copy();
            copy.setConnectors(current.getConnectors().stream()
                    .filter(c -> username.equals(c.ownerId()))
                    .toList());
            return copy;
        }
        SettingsModels.AppSettings sanitized = current.copy();
        sanitized.setProviders(current.getProviders().stream()
                .map(SettingsModels.ModelProviderConfig::withoutApiKey)
                .toList());
        if (current.getMem0() != null) {
            sanitized.setMem0(current.getMem0().withoutApiKey());
        }
        sanitized.setConnectors(List.of());
        sanitized.setMcpServers(List.of());
        sanitized.setSkillDirectories(List.of());
        sanitized.setDisabledSkills(List.of());
        return sanitized;
    }

    public void broadcastShell() {
        for (WsClientSession conn : clients.values()) {
            if (conn.isShellSubscribed()) {
                sendJson(conn, Map.of("type", "shell", "data", shellStateFor(conn)));
            }
        }
    }

    public void broadcastSettings() {
        for (WsClientSession conn : clients.values()) {
            if (conn.isShellSubscribed()) {
                sendJson(conn, Map.of("type", "settings", "data", settingsFor(conn)));
            }
        }
    }

    public void broadcastThreadEvent(String threadId, Object event) {
        WorkspaceModels.ThreadMeta thread = store.findThread(threadId).orElse(null);
        for (WsClientSession conn : clients.values()) {
            if (conn.threadSubscriptions().containsKey(threadId)) {
                boolean allowed = thread == null || store.getThreadAccess(conn.getUser().username(), thread) != null
                        || conn.threadSubscriptions().get(threadId) != null;
                if (allowed) {
                    sendJson(conn, Map.of("type", "thread.event", "threadId", threadId, "event", event));
                }
            }
        }
    }

    public void broadcastSkills(List<SettingsModels.SkillInfo> skills) {
        for (WsClientSession conn : clients.values()) {
            if (conn.isShellSubscribed()) {
                sendJson(conn, Map.of("type", "skills", "data", skills));
            }
        }
    }

    public void broadcastAllConnectorStatuses() {
        for (WsClientSession conn : clients.values()) {
            if (conn.isShellSubscribed() && isAdmin(conn)) {
                List<SettingsModels.ConnectorStatus> owned =
                        connectorManagerService.getStatusesForOwner(conn.getUser().username());
                sendJson(conn, Map.of("type", "connectors.status", "data", owned));
            }
        }
    }

    public WorkspaceModels.Project requireOwnedProject(WsClientSession conn, String projectId) {
        return store.findProject(projectId)
                .filter(p -> conn.getUser().username().equals(p.ownerId()))
                .orElseThrow(() -> new IllegalArgumentException("工作区不存在或无权访问"));
    }

    public static boolean isAdmin(WsClientSession conn) {
        return "admin".equals(conn.getUser().role());
    }

    public static void requireAdmin(WsClientSession conn) {
        if (!isAdmin(conn)) {
            throw new IllegalArgumentException("仅管理员可以执行此操作");
        }
    }

    private void replyOk(WsClientSession conn, String id, Object data) {
        Map<String, Object> envelope = new LinkedHashMap<>();
        envelope.put("type", "reply");
        envelope.put("id", id);
        envelope.put("ok", true);
        if (data != null) {
            envelope.put("data", data);
        }
        sendJson(conn, envelope);
    }

    private void replyError(WsClientSession conn, String id, String error) {
        Map<String, Object> envelope = new LinkedHashMap<>();
        envelope.put("type", "reply");
        envelope.put("id", id);
        envelope.put("ok", false);
        envelope.put("error", error);
        sendJson(conn, envelope);
    }

    public void sendDirect(WsClientSession conn, Object payload) {
        sendJson(conn, payload);
    }

    private void sendJson(WsClientSession conn, Object payload) {
        try {
            conn.sendText(objectMapper.writeValueAsString(payload));
        } catch (JsonProcessingException ex) {
            log.warn("WebSocket 消息序列化失败: {}", ex.getMessage());
        }
    }

    private void sendRaw(WebSocketSession session, Object payload) throws IOException {
        if (session.isOpen()) {
            session.sendMessage(new TextMessage(objectMapper.writeValueAsString(payload)));
        }
    }
}
