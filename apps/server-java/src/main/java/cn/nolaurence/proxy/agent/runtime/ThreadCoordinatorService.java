package cn.nolaurence.proxy.agent.runtime;

import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.ProtocolUtils;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.browser.BrowserPoolService;
import cn.nolaurence.proxy.agent.runtime.codex.CodexEngineService;
import cn.nolaurence.proxy.agent.runtime.dsh.DshEngineService;
import cn.nolaurence.proxy.agent.runtime.render.HtmlRenderService;
import cn.nolaurence.proxy.agent.workspace.UploadService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.BiConsumer;

/**
 * 对应 apps/server/src/copilot.ts，会话编排、双引擎调度、快照重建、权限审批与归档清理核心。
 */
@Service
public class ThreadCoordinatorService {

    private static final Logger log = LoggerFactory.getLogger(ThreadCoordinatorService.class);
    private static final long ARCHIVE_RETENTION_MS = 30L * 24 * 60 * 60 * 1000;
    private static final int THREAD_TITLE_MAX_LEN = 80;

    private final AppStoreService store;
    private final ThreadEventStoreService eventStore;
    private final RuntimeStateSnapshotService snapshotService;
    private final CodexEngineService codexEngine;
    private final DshEngineService dshEngine;
    private final UploadService uploadService;
    private final BrowserPoolService browserPoolService;
    private final HtmlRenderService htmlRenderService;
    private final ObjectMapper objectMapper;

    private final Map<String, AgentSession> activeSessions = new ConcurrentHashMap<>();
    private final Map<String, PendingApproval> pendingPermissions = new ConcurrentHashMap<>();
    private final Map<String, LiveTurnState> liveTurns = new ConcurrentHashMap<>();
    private final List<BiConsumer<String, Map<String, Object>>> eventListeners = new CopyOnWriteArrayList<>();
    private final List<Runnable> shellChangeListeners = new CopyOnWriteArrayList<>();

    private record PendingApproval(RuntimeModels.PermissionRequest request, CompletableFuture<String> future) {
    }

    private static final class LiveTurnState {
        final String turnId;
        final long startedAt;
        final StringBuilder text = new StringBuilder();
        final StringBuilder reasoning = new StringBuilder();

        LiveTurnState(String turnId, long startedAt) {
            this.turnId = turnId;
            this.startedAt = startedAt;
        }
    }

    public ThreadCoordinatorService(
            AppStoreService store,
            ThreadEventStoreService eventStore,
            RuntimeStateSnapshotService snapshotService,
            CodexEngineService codexEngine,
            DshEngineService dshEngine,
            UploadService uploadService,
            BrowserPoolService browserPoolService,
            HtmlRenderService htmlRenderService,
            ObjectMapper objectMapper
    ) {
        this.store = store;
        this.eventStore = eventStore;
        this.snapshotService = snapshotService;
        this.codexEngine = codexEngine;
        this.dshEngine = dshEngine;
        this.uploadService = uploadService;
        this.browserPoolService = browserPoolService;
        this.htmlRenderService = htmlRenderService;
        this.objectMapper = objectMapper;
    }

    public void addThreadEventListener(BiConsumer<String, Map<String, Object>> listener) {
        eventListeners.add(listener);
    }

    public void addShellChangeListener(Runnable listener) {
        shellChangeListeners.add(listener);
    }

    public List<String> runningThreadIds() {
        List<String> ids = new ArrayList<>();
        for (Map.Entry<String, AgentSession> entry : activeSessions.entrySet()) {
            if (entry.getValue().isRunning() || liveTurns.containsKey(entry.getKey())) {
                ids.add(entry.getKey());
            }
        }
        for (String id : liveTurns.keySet()) {
            if (!ids.contains(id)) {
                ids.add(id);
            }
        }
        return ids;
    }

    public boolean isRunning(String threadId) {
        if (liveTurns.containsKey(threadId)) {
            return true;
        }
        AgentSession session = activeSessions.get(threadId);
        return session != null && session.isRunning();
    }

    public WorkspaceModels.ThreadMeta createThread(
            String username,
            WorkspaceModels.Project project,
            String runtime,
            SettingsModels.ModelRef requestedModel,
            String agentMode,
            String permissionMode
    ) {
        String effectiveRuntime = runtime != null ? runtime : ProtocolUtils.DEFAULT_AGENT_RUNTIME;
        if (!"codex".equals(effectiveRuntime) && !"dsh".equals(effectiveRuntime)) {
            throw new IllegalArgumentException("执行引擎无效");
        }
        if ("ultra".equals(agentMode)) {
            throw new IllegalArgumentException("暂不支持 Ultra 子代理模式");
        }
        String effectiveAgentMode = agentMode != null ? agentMode : "standard";
        String effectivePermission = permissionMode != null ? permissionMode : "auto";
        if (!"request".equals(effectivePermission) && !"auto".equals(effectivePermission) && !"full".equals(effectivePermission)) {
            throw new IllegalArgumentException("权限模式无效");
        }

        SettingsModels.ModelRef model = requestedModel != null ? requestedModel : store.getSettings().getDefaultModel();
        long now = System.currentTimeMillis();
        WorkspaceModels.ThreadMeta meta = new WorkspaceModels.ThreadMeta();
        meta.setId(UUID.randomUUID().toString());
        meta.setProjectId(project.id());
        meta.setTitle("新会话");
        meta.setRuntime(effectiveRuntime);
        meta.setModel(model);
        meta.setModelProviderId(model != null ? model.providerId() : ProtocolUtils.DEFAULT_MODEL_PROVIDER_ID);
        meta.setAgentMode(effectiveAgentMode);
        meta.setPermissionMode(effectivePermission);
        meta.setUserId(username);
        meta.setCreatedAt(now);
        meta.setUpdatedAt(now);
        meta.setArchived(false);

        store.saveThread(meta);
        notifyShellChanged();
        return meta;
    }

    public WorkspaceModels.ThreadMeta renameThread(WorkspaceModels.ThreadMeta thread, String rawTitle) {
        String title = normalizeTitle(rawTitle);
        thread.setTitle(title);
        thread.setUpdatedAt(System.currentTimeMillis());
        store.saveThread(thread);
        emitThreadEvent(thread.getId(), Map.of("kind", "title", "title", title));
        notifyShellChanged();
        return thread;
    }

    public WorkspaceModels.ThreadMeta forkThread(WorkspaceModels.ThreadMeta source, String actorUsername) {
        long now = System.currentTimeMillis();
        WorkspaceModels.ThreadMeta forked = new WorkspaceModels.ThreadMeta();
        forked.setId(UUID.randomUUID().toString());
        forked.setProjectId(source.getProjectId());
        forked.setTitle(forkedTitle(source.getTitle()));
        forked.setRuntime(source.getRuntime() != null ? source.getRuntime() : ProtocolUtils.DEFAULT_AGENT_RUNTIME);
        forked.setModel(source.getModel());
        forked.setModelProviderId(source.getModelProviderId());
        forked.setAgentMode(source.getAgentMode());
        forked.setPermissionMode(source.getPermissionMode());
        forked.setUserId(actorUsername);
        forked.setCreatedAt(now);
        forked.setUpdatedAt(now);
        forked.setArchived(false);
        forked.setContextUsage(source.getContextUsage());
        forked.setMessageAttachments(source.getMessageAttachments());
        forked.setMessageAuthors(source.getMessageAuthors());

        eventStore.copyEvents(source.getId(), forked.getId());
        snapshotService.copyState(source.getId(), forked.getId());
        htmlRenderService.copyThreadHtmlRenders(source.getId(), forked.getId());
        store.saveThread(forked);
        notifyShellChanged();
        return forked;
    }

    public void deleteThreadCompletely(String threadId) {
        AgentSession session = activeSessions.remove(threadId);
        if (session != null) {
            session.close();
        }
        pendingPermissions.remove(threadId);
        liveTurns.remove(threadId);
        browserPoolService.stopThread(threadId);
        eventStore.deleteEvents(threadId);
        snapshotService.deleteState(threadId);
        htmlRenderService.deleteThreadHtmlRenders(threadId);
        store.removeThread(threadId);
        notifyShellChanged();
    }

    public void startTurn(WorkspaceModels.ThreadMeta thread, String actorUsername, RuntimeModels.TurnInput input) {
        if (thread.isArchived()) {
            throw new IllegalArgumentException("会话已归档,请先在“设置 > 归档对话”中恢复");
        }
        if (isRunning(thread.getId())) {
            throw new IllegalStateException("当前会话正在运行中，请等待完成或先中断");
        }
        WorkspaceModels.Project project = store.findProject(thread.getProjectId())
                .orElseThrow(() -> new IllegalArgumentException("工作区不存在"));

        // 附件校验与落盘进工作区 .uploads/，并构造传给引擎的工作区内路径输入
        List<WorkspaceModels.MessageAttachment> msgAttachments = new ArrayList<>();
        List<RuntimeModels.TurnAttachment> resolvedAttachments = new ArrayList<>();
        if (input.attachments() != null) {
            for (RuntimeModels.TurnAttachment att : input.attachments()) {
                if (att == null) {
                    continue;
                }
                if (att.fileId() != null && !att.fileId().isBlank()) {
                    java.nio.file.Path target = uploadService.materializeFileIntoWorkspace(
                            actorUsername, project.path(), att.fileId(), att.displayName()
                    );
                    String display = att.displayName() != null && !att.displayName().isBlank() ? att.displayName() : att.fileId();
                    msgAttachments.add(new WorkspaceModels.MessageAttachment(
                            att.fileId(), display, "file", actorUsername
                    ));
                    resolvedAttachments.add(new RuntimeModels.TurnAttachment(
                            target.toAbsolutePath().toString(), display, null, att.fileId()
                    ));
                } else if (att.imageId() != null && !att.imageId().isBlank()) {
                    java.nio.file.Path imagePath = uploadService.resolveStoredPath(actorUsername, att.imageId(), "image");
                    String display = att.displayName() != null && !att.displayName().isBlank() ? att.displayName() : att.imageId();
                    msgAttachments.add(new WorkspaceModels.MessageAttachment(
                            att.imageId(), display, "image", actorUsername
                    ));
                    resolvedAttachments.add(new RuntimeModels.TurnAttachment(
                            imagePath.toAbsolutePath().toString(), display, att.imageId(), null
                    ));
                } else if (att.path() != null && !att.path().isBlank()) {
                    java.nio.file.Path workspaceFile = uploadService.resolveWorkspaceAttachmentPath(project.path(), att.path());
                    resolvedAttachments.add(new RuntimeModels.TurnAttachment(
                            workspaceFile.toAbsolutePath().toString(), att.displayName(), null, null
                    ));
                }
            }
        }
        RuntimeModels.TurnInput engineInput = new RuntimeModels.TurnInput(
                input.text(),
                resolvedAttachments.isEmpty() ? null : resolvedAttachments
        );

        String turnId = UUID.randomUUID().toString();
        long now = System.currentTimeMillis();
        String userMsgId = UUID.randomUUID().toString();
        RuntimeModels.ChatMessage userMessage = new RuntimeModels.ChatMessage(
                userMsgId,
                "user",
                input.text() != null ? input.text() : "",
                actorUsername,
                msgAttachments.isEmpty() ? null : msgAttachments,
                null,
                false,
                turnId,
                now
        );

        if ("新会话".equals(thread.getTitle()) && input.text() != null && !input.text().isBlank()) {
            String autoTitle = input.text().replaceAll("\\s+", " ").trim();
            if (autoTitle.length() > 40) {
                autoTitle = autoTitle.substring(0, 40);
            }
            thread.setTitle(autoTitle);
            emitThreadEvent(thread.getId(), Map.of("kind", "title", "title", autoTitle));
        }

        if (!msgAttachments.isEmpty()) {
            Map<String, List<WorkspaceModels.MessageAttachment>> allAtts = thread.getMessageAttachments() != null
                    ? new LinkedHashMap<>(thread.getMessageAttachments()) : new LinkedHashMap<>();
            allAtts.put(userMsgId, msgAttachments);
            thread.setMessageAttachments(allAtts);
        }
        if (actorUsername != null && !actorUsername.isBlank()) {
            Map<String, String> allAuthors = thread.getMessageAuthors() != null
                    ? new LinkedHashMap<>(thread.getMessageAuthors()) : new LinkedHashMap<>();
            allAuthors.put(userMsgId, actorUsername);
            thread.setMessageAuthors(allAuthors);
        }
        thread.setUpdatedAt(now);
        store.saveThread(thread);

        Map<String, Object> persistedUserData = new LinkedHashMap<>();
        persistedUserData.put("content", userMessage.text());
        persistedUserData.put("turnId", turnId);
        if (actorUsername != null && !actorUsername.isBlank()) {
            persistedUserData.put("authorId", actorUsername);
        }
        if (!msgAttachments.isEmpty()) {
            persistedUserData.put("attachments", msgAttachments);
        }
        eventStore.appendEvent(thread.getId(), userMsgId, "user.message", persistedUserData);
        liveTurns.put(thread.getId(), new LiveTurnState(turnId, now));
        emitThreadEvent(thread.getId(), Map.of("kind", "turn.start", "turnId", turnId, "startedAt", now));
        emitThreadEvent(thread.getId(), Map.of("kind", "user.message", "message", userMessage));
        notifyShellChanged();

        AgentSession session;
        try {
            session = ensureActiveSession(thread, project);
        } catch (Exception ex) {
            liveTurns.remove(thread.getId());
            String errMsg = ex.getMessage() != null && !ex.getMessage().isBlank() ? ex.getMessage() : "启动对话引擎失败";
            eventStore.appendEvent(thread.getId(), "session.error", Map.of("message", errMsg));
            eventStore.appendEvent(thread.getId(), "session.idle", Map.of("aborted", false));
            emitThreadEvent(thread.getId(), Map.of("kind", "error", "message", errMsg));
            emitThreadEvent(thread.getId(), Map.of("kind", "turn.end", "turnId", turnId));
            notifyShellChanged();
            throw ex;
        }
        session.sendTurn(turnId, engineInput).whenComplete((res, err) -> {
            if (err != null) {
                liveTurns.remove(thread.getId());
                Throwable cause = err;
                while (cause.getCause() != null && (cause instanceof java.util.concurrent.CompletionException
                        || cause instanceof java.util.concurrent.ExecutionException)) {
                    cause = cause.getCause();
                }
                String errMsg = cause.getMessage() != null && !cause.getMessage().isBlank() ? cause.getMessage() : "执行失败";
                eventStore.appendEvent(thread.getId(), "session.error", Map.of("message", errMsg));
                eventStore.appendEvent(thread.getId(), "session.idle", Map.of("aborted", false));
                emitThreadEvent(thread.getId(), Map.of("kind", "error", "message", errMsg));
                emitThreadEvent(thread.getId(), Map.of("kind", "turn.end", "turnId", turnId));
                notifyShellChanged();
            }
        });
    }

    public void interruptTurn(String threadId) {
        AgentSession session = activeSessions.get(threadId);
        if (session != null) {
            session.interrupt();
        }
        PendingApproval pending = pendingPermissions.remove(threadId);
        if (pending != null) {
            pending.future().complete("decline");
        }
        liveTurns.remove(threadId);
        notifyShellChanged();
    }

    public RuntimeModels.ContextCompactionResult compactThread(String threadId) {
        AgentSession session = activeSessions.get(threadId);
        if (session == null) {
            return new RuntimeModels.ContextCompactionResult(0, 0, null);
        }
        try {
            return session.compact().join();
        } catch (Exception ex) {
            throw new IllegalStateException("压缩上下文失败: " + ex.getMessage());
        }
    }

    public void respondPermission(String threadId, String requestId, String decision) {
        if (!"accept".equals(decision) && !"decline".equals(decision)) {
            throw new IllegalArgumentException("审批决定无效");
        }
        PendingApproval pending = pendingPermissions.get(threadId);
        if (pending == null || !pending.request().requestId().equals(requestId)) {
            throw new IllegalArgumentException("审批请求不存在或已过期");
        }
        pendingPermissions.remove(threadId);
        pending.future().complete(decision);
        emitThreadEvent(threadId, Map.of("kind", "permission.resolve", "requestId", requestId, "decision", decision));
    }

    public void updateActiveSessionModel(String threadId, SettingsModels.ModelRef model) {
        AgentSession session = activeSessions.get(threadId);
        if (session == null) {
            return;
        }
        if (!session.isRunning()) {
            // 切换模型/提供方时重建引擎会话（下次发消息自动从快照 resume），确保新 provider/gateway 生效
            activeSessions.remove(threadId, session);
            session.close();
            return;
        }
        session.updateModel(model);
    }

    public void updateActiveSessionPermission(String threadId, String permissionMode) {
        AgentSession session = activeSessions.get(threadId);
        if (session != null) {
            session.updatePermissionMode(permissionMode);
        }
    }

    public Map<String, Object> buildSnapshot(String threadId) {
        List<JsonNode> events = eventStore.readEvents(threadId);
        WorkspaceModels.ThreadMeta meta = store.findThread(threadId).orElse(null);
        boolean running = isRunning(threadId);
        SessionEventProjector.ProjectedHistory history = SessionEventProjector.projectHistory(
                events, meta, running, objectMapper
        );

        Map<String, Object> snap = new LinkedHashMap<>();
        snap.put("kind", "snapshot");
        snap.put("messages", history.messages());
        snap.put("activities", history.activities());
        snap.put("subagents", history.subagents());
        snap.put("running", running);

        LiveTurnState live = liveTurns.get(threadId);
        if (live != null && running) {
            snap.put("activeTurn", Map.of("turnId", live.turnId, "startedAt", live.startedAt));
            snap.put("live", Map.of(
                    "text", live.text.toString(),
                    "reasoning", live.reasoning.toString(),
                    "turnId", live.turnId,
                    "startedAt", live.startedAt
            ));
        }

        WorkspaceModels.ContextUsage contextUsage = (meta != null && meta.getContextUsage() != null)
                ? meta.getContextUsage()
                : history.contextUsage();
        if (contextUsage != null) {
            snap.put("contextUsage", contextUsage);
        }
        if (meta != null && meta.getRuntimeStats() != null) {
            snap.put("runtimeStats", meta.getRuntimeStats());
        }
        if (history.lastError() != null && !history.lastError().isBlank()) {
            snap.put("error", history.lastError());
        }

        PendingApproval pending = pendingPermissions.get(threadId);
        if (pending != null) {
            snap.put("pendingPermission", pending.request());
        }
        return snap;
    }

    @Scheduled(fixedDelay = 3_600_000L)
    public void sweepExpiredArchivedThreads() {
        long now = System.currentTimeMillis();
        for (WorkspaceModels.ThreadMeta thread : store.listThreads()) {
            if (thread.isArchived() && thread.getArchivedAt() != null
                    && thread.getArchivedAt() + ARCHIVE_RETENTION_MS <= now) {
                log.info("[cca] cleaning up expired archived thread {}", thread.getId());
                deleteThreadCompletely(thread.getId());
            }
        }
    }

    @PreDestroy
    public void shutdown() {
        for (AgentSession session : activeSessions.values()) {
            try {
                session.close();
            } catch (Exception ignored) {
                // ignore
            }
        }
        activeSessions.clear();
    }

    private AgentSession ensureActiveSession(WorkspaceModels.ThreadMeta thread, WorkspaceModels.Project project) {
        return activeSessions.computeIfAbsent(thread.getId(), id -> {
            SettingsModels.AppSettings settings = store.getSettings();
            SettingsModels.ModelRef model = thread.getModel() != null ? thread.getModel() : settings.getDefaultModel();
            SettingsModels.ModelProviderConfig provider = null;
            if (model != null) {
                provider = settings.getProviders().stream()
                        .filter(p -> p.id().equals(model.providerId()))
                        .findFirst()
                        .orElse(null);
            }
            String ownerUserId = (thread.getUserId() != null && !thread.getUserId().isBlank())
                    ? thread.getUserId()
                    : project.ownerId();
            AgentSession.SessionStartOptions opts = new AgentSession.SessionStartOptions(
                    thread.getId(),
                    ownerUserId,
                    thread.getRuntime() != null ? thread.getRuntime() : ProtocolUtils.DEFAULT_AGENT_RUNTIME,
                    project.path(),
                    provider,
                    model,
                    thread.getPermissionMode(),
                    thread.getAgentMode(),
                    settings,
                    ev -> handleEngineEvent(thread.getId(), ev),
                    req -> requestPermission(thread.getId(), req)
            );
            return "dsh".equals(opts.runtime()) ? dshEngine.openSession(opts) : codexEngine.openSession(opts);
        });
    }

    private void handleEngineEvent(String threadId, Map<String, Object> event) {
        String kind = String.valueOf(event.getOrDefault("kind", ""));
        LiveTurnState live = liveTurns.get(threadId);
        switch (kind) {
            case "assistant.delta" -> {
                if (live != null && event.get("delta") instanceof String s) {
                    live.text.append(s);
                }
            }
            case "assistant.reasoning_delta" -> {
                if (live != null && event.get("delta") instanceof String s) {
                    live.reasoning.append(s);
                }
            }
            case "assistant.message" -> {
                if (event.get("message") instanceof RuntimeModels.ChatMessage msg) {
                    Map<String, Object> persisted = new LinkedHashMap<>();
                    persisted.put("messageId", msg.id());
                    persisted.put("content", msg.text() != null ? msg.text() : "");
                    if (msg.reasoning() != null && !msg.reasoning().isEmpty()) {
                        persisted.put("reasoningText", msg.reasoning());
                    } else if (live != null && !live.reasoning.isEmpty()) {
                        persisted.put("reasoningText", live.reasoning.toString());
                    }
                    if (msg.turnId() != null && !msg.turnId().isEmpty()) {
                        persisted.put("turnId", msg.turnId());
                    }
                    if (msg.attachments() != null && !msg.attachments().isEmpty()) {
                        persisted.put("attachments", msg.attachments());
                    }
                    eventStore.appendEvent(threadId, "assistant.message", persisted);
                } else {
                    eventStore.appendEvent(threadId, "assistant.message", event.get("message"));
                }
                if (live != null) {
                    live.text.setLength(0);
                    live.reasoning.setLength(0);
                }
            }
            case "tool.start" -> {
                if (event.get("activity") instanceof RuntimeModels.ToolActivity act) {
                    Map<String, Object> persisted = new LinkedHashMap<>();
                    persisted.put("toolCallId", act.id());
                    persisted.put("toolName", act.toolName() != null ? act.toolName() : "tool");
                    if (act.args() != null) {
                        persisted.put("arguments", parseArgsOrRaw(act.args()));
                    }
                    if (act.turnId() != null && !act.turnId().isEmpty()) {
                        persisted.put("turnId", act.turnId());
                    }
                    eventStore.appendEvent(threadId, "tool.execution_start", persisted);
                } else {
                    eventStore.appendEvent(threadId, "tool.execution_start", event.get("activity"));
                }
            }
            case "tool.complete" -> {
                if (event.get("activity") instanceof RuntimeModels.ToolActivity act) {
                    boolean ok = !"error".equalsIgnoreCase(act.status());
                    RuntimeModels.HtmlRenderReference htmlRender = act.htmlRender();
                    if (htmlRender == null && ok && act.result() != null) {
                        htmlRender = SessionEventProjector.extractHtmlRenderFromToolOutput(
                                act.toolName(), act.result(), objectMapper
                        );
                        if (htmlRender != null) {
                            act = new RuntimeModels.ToolActivity(
                                    act.id(),
                                    act.turnId(),
                                    act.toolName(),
                                    act.status(),
                                    act.args(),
                                    act.result(),
                                    htmlRender,
                                    act.mcpApp(),
                                    act.startedAt(),
                                    act.endedAt()
                            );
                            Map<String, Object> enriched = new LinkedHashMap<>(event);
                            enriched.put("activity", act);
                            event = enriched;
                        }
                    }
                    Map<String, Object> persisted = new LinkedHashMap<>();
                    persisted.put("toolCallId", act.id());
                    persisted.put("toolName", act.toolName() != null ? act.toolName() : "tool");
                    persisted.put("success", ok);
                    if (act.result() != null) {
                        if (ok) {
                            persisted.put("result", Map.of("content", act.result()));
                        } else {
                            persisted.put("error", Map.of("message", act.result()));
                        }
                    }
                    if (htmlRender != null) {
                        persisted.put("htmlRender", htmlRender);
                    }
                    if (act.turnId() != null && !act.turnId().isEmpty()) {
                        persisted.put("turnId", act.turnId());
                    }
                    eventStore.appendEvent(threadId, "tool.execution_complete", persisted);
                } else {
                    eventStore.appendEvent(threadId, "tool.execution_complete", event.get("activity"));
                }
            }
            case "error" -> {
                Object msgObj = event.get("message");
                eventStore.appendEvent(threadId, "session.error", Map.of("message", msgObj != null ? String.valueOf(msgObj) : "执行失败"));
            }
            case "turn.end" -> {
                eventStore.appendEvent(threadId, "session.idle", Map.of("aborted", false));
                liveTurns.remove(threadId);
                notifyShellChanged();
            }
            default -> {
                // forward directly
            }
        }
        emitThreadEvent(threadId, event);
    }

    private Object parseArgsOrRaw(String args) {
        if (args == null || args.isBlank()) {
            return Map.of();
        }
        try {
            return objectMapper.readValue(args, Object.class);
        } catch (Exception ignored) {
            return args;
        }
    }

    private CompletableFuture<String> requestPermission(String threadId, RuntimeModels.PermissionRequest request) {
        CompletableFuture<String> future = new CompletableFuture<>();
        pendingPermissions.put(threadId, new PendingApproval(request, future));
        emitThreadEvent(threadId, Map.of("kind", "permission.request", "request", request));
        return future;
    }

    private void emitThreadEvent(String threadId, Map<String, Object> event) {
        for (BiConsumer<String, Map<String, Object>> listener : eventListeners) {
            try {
                listener.accept(threadId, event);
            } catch (Exception ex) {
                log.debug("Thread event listener failed: {}", ex.getMessage());
            }
        }
    }

    private void notifyShellChanged() {
        for (Runnable listener : shellChangeListeners) {
            try {
                listener.run();
            } catch (Exception ex) {
                log.debug("Shell change listener failed: {}", ex.getMessage());
            }
        }
    }

    public static String normalizeTitle(String raw) {
        if (raw == null) {
            throw new IllegalArgumentException("会话标题无效");
        }
        String title = raw.replaceAll("\\s+", " ").trim();
        if (title.isEmpty()) {
            throw new IllegalArgumentException("会话标题不能为空");
        }
        if (title.length() > THREAD_TITLE_MAX_LEN) {
            throw new IllegalArgumentException("会话标题不能超过 " + THREAD_TITLE_MAX_LEN + " 个字符");
        }
        return title;
    }

    private static String forkedTitle(String sourceTitle) {
        String suffix = "（分叉）";
        String base = (sourceTitle == null || sourceTitle.isBlank()) ? "新会话" : sourceTitle.replaceAll("\\s+", " ").trim();
        int maxBase = THREAD_TITLE_MAX_LEN - suffix.length();
        if (base.length() > maxBase) {
            base = base.substring(0, maxBase).stripTrailing();
        }
        return base + suffix;
    }
}
