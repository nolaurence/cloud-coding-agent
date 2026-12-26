package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.persistence.entity.BotConversationEntity;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.ProtocolUtils;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService;
import com.fasterxml.jackson.annotation.JsonInclude;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * 对应 apps/server/src/bot/botCodingBridge.ts，负责个人助手向后台 Coding Agent
 * 派发任务，并监听会话完成/失败事件将结果口语化回推到个人助手对话流。
 */
@Service
public class BotCodingBridgeService {

    private static final Logger log = LoggerFactory.getLogger(BotCodingBridgeService.class);
    private static final long TASK_TIMEOUT_MS = 30L * 60 * 1000L;
    private static final int MAX_REWRITE_INPUT_CHARS = 3200;

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record DispatchedTaskRef(
            String threadId,
            String projectId,
            String projectName,
            String title,
            String link,
            String runtime,
            String status
    ) {
        public DispatchedTaskRef withStatus(String nextStatus) {
            return new DispatchedTaskRef(threadId, projectId, projectName, title, link, runtime, nextStatus);
        }
    }

    @FunctionalInterface
    public interface TaskEventListener {
        void onTaskEvent(String kind, BotStoreService.BotMessageDto message, DispatchedTaskRef task);
    }

    private static final class ActiveWatch {
        final String workspaceUserId;
        final String conversationUserId;
        final DispatchedTaskRef taskRef;
        final TaskEventListener onTaskEvent;
        final List<String> messages = Collections.synchronizedList(new ArrayList<>());
        final List<Map<String, Object>> bufferedEvents = new ArrayList<>();
        boolean ready = false;
        volatile ScheduledFuture<?> timeoutFuture;

        ActiveWatch(
                String workspaceUserId,
                String conversationUserId,
                DispatchedTaskRef taskRef,
                TaskEventListener onTaskEvent
        ) {
            this.workspaceUserId = workspaceUserId;
            this.conversationUserId = conversationUserId;
            this.taskRef = taskRef;
            this.onTaskEvent = onTaskEvent;
        }
    }

    private final AppStoreService appStore;
    private final ThreadCoordinatorService coordinator;
    private final BotStoreService botStore;
    private final BotLlmService botLlm;
    private final Map<String, ActiveWatch> watches = new ConcurrentHashMap<>();
    private final ScheduledExecutorService timeoutScheduler = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "bot-coding-bridge-timeout");
        t.setDaemon(true);
        return t;
    });

    @Autowired
    public BotCodingBridgeService(
            AppStoreService appStore,
            ThreadCoordinatorService coordinator,
            BotStoreService botStore,
            BotLlmService botLlm
    ) {
        this.appStore = appStore;
        this.coordinator = coordinator;
        this.botStore = botStore;
        this.botLlm = botLlm;
    }

    public BotCodingBridgeService(
            AppStoreService appStore,
            ThreadCoordinatorService coordinator,
            BotStoreService botStore
    ) {
        this(appStore, coordinator, botStore, null);
    }

    @PostConstruct
    void init() {
        coordinator.addThreadEventListener(this::onThreadEvent);
    }

    @PreDestroy
    void shutdown() {
        for (ActiveWatch watch : watches.values()) {
            if (watch.timeoutFuture != null) {
                watch.timeoutFuture.cancel(false);
            }
        }
        watches.clear();
        timeoutScheduler.shutdownNow();
    }

    public List<WorkspaceModels.Project> listWorkspaces(String userId) {
        return appStore.listProjects().stream()
                .filter(p -> p.ownerId() == null || p.ownerId().equals(userId))
                .sorted(Comparator.comparing(WorkspaceModels.Project::name, String.CASE_INSENSITIVE_ORDER))
                .toList();
    }

    public DispatchedTaskRef dispatchTask(
            String userId,
            String projectIdOrName,
            String rawPrompt,
            String rawTitle,
            String rawRuntime
    ) {
        return dispatchTask(userId, userId, projectIdOrName, rawPrompt, rawTitle, rawRuntime, null);
    }

    public DispatchedTaskRef dispatchTask(
            String workspaceUserId,
            String conversationUserId,
            String projectIdOrName,
            String rawPrompt,
            String rawTitle,
            String rawRuntime,
            TaskEventListener onTaskEvent
    ) {
        String targetRef = projectIdOrName != null ? projectIdOrName.trim() : "";
        WorkspaceModels.Project project = resolveAccessibleProject(workspaceUserId, targetRef);
        if (project == null) {
            throw new IllegalArgumentException("目标工作区不存在或无权访问，请先向用户确认可用的工作区");
        }
        String prompt = rawPrompt != null ? rawPrompt.trim() : "";
        if (prompt.isEmpty()) {
            throw new IllegalArgumentException("任务说明不能为空");
        }

        String runtime = resolveRuntime(rawRuntime);
        SettingsModels.ModelRef model = chooseCodingModel(runtime);
        if ("dsh".equals(runtime) && model == null) {
            throw new IllegalArgumentException("DSH 引擎需要先在「设置 → 模型」中配置自定义模型");
        }

        WorkspaceModels.ThreadMeta thread = coordinator.createThread(
                workspaceUserId,
                project,
                runtime,
                model,
                "standard",
                "full"
        );
        String title = summarizeTitle(prompt, rawTitle);
        coordinator.renameThread(thread, title);

        DispatchedTaskRef taskRef = new DispatchedTaskRef(
                thread.getId(),
                project.id(),
                project.name(),
                thread.getTitle(),
                "/thread/" + URLEncoder.encode(thread.getId(), StandardCharsets.UTF_8),
                runtime,
                "running"
        );

        String targetConversationId =
                (conversationUserId != null && !conversationUserId.isBlank())
                        ? conversationUserId.trim()
                        : workspaceUserId;

        ActiveWatch watch = new ActiveWatch(workspaceUserId, targetConversationId, taskRef, onTaskEvent);
        watch.timeoutFuture = timeoutScheduler.schedule(
                () -> finishWatch(thread.getId(), "failed", "任务等待超时（30 分钟），可点击任务卡片查看最新进度"),
                TASK_TIMEOUT_MS,
                TimeUnit.MILLISECONDS
        );
        watches.put(thread.getId(), watch);

        try {
            coordinator.startTurn(thread, workspaceUserId, new RuntimeModels.TurnInput(prompt, null));
        } catch (Exception ex) {
            ActiveWatch removed = watches.remove(thread.getId());
            if (removed != null && removed.timeoutFuture != null) {
                removed.timeoutFuture.cancel(false);
            }
            try {
                coordinator.deleteThreadCompletely(thread.getId());
            } catch (Exception cleanupEx) {
                log.warn("[cca-bot] failed to clean up thread {} after dispatch error: {}", thread.getId(), cleanupEx.getMessage());
            }
            throw ex;
        }

        appendTaskDispatchedMessage(targetConversationId, taskRef, prompt, onTaskEvent);

        // 派发卡片落库后再放行并回放期间缓存的事件，保证 task_dispatched 永远先于 task_result
        List<Map<String, Object>> pending;
        synchronized (watch) {
            watch.ready = true;
            pending = new ArrayList<>(watch.bufferedEvents);
            watch.bufferedEvents.clear();
        }
        for (Map<String, Object> buffered : pending) {
            if (!watches.containsKey(thread.getId())) {
                break;
            }
            processWatchEvent(thread.getId(), watch, buffered);
        }
        return taskRef;
    }

    private void appendTaskDispatchedMessage(
            String conversationUserId,
            DispatchedTaskRef taskRef,
            String prompt,
            TaskEventListener onTaskEvent
    ) {
        String headline = "已向工作区「" + taskRef.projectName() + "」提交新任务：**" + taskRef.title() + "**";
        String normalizedPrompt = prompt != null ? prompt.replaceAll("\\s+", " ").trim() : "";
        if (normalizedPrompt.length() > 160) {
            normalizedPrompt = normalizedPrompt.substring(0, 160) + "…";
        }
        String content = (normalizedPrompt.isEmpty() || normalizedPrompt.equals(taskRef.title()))
                ? headline
                : headline + "\n\n" + normalizedPrompt;

        Map<String, Object> meta = new LinkedHashMap<>();
        meta.put("kind", "task_dispatched");
        meta.put("tasks", List.of(taskRef));

        try {
            BotStoreService.BotMessageDto saved = botStore.appendMessage(
                    conversationUserId,
                    "assistant",
                    content,
                    null,
                    null,
                    meta
            );
            botStore.publishLive(conversationUserId, Map.of("type", "message_appended", "message", saved));
            if (onTaskEvent != null) {
                try {
                    onTaskEvent.onTaskEvent("task_dispatched", saved, taskRef);
                } catch (Exception cbEx) {
                    log.warn("[cca-bot] 派发任务事件回调失败 ({}): {}", taskRef.threadId(), cbEx.getMessage());
                }
            }
        } catch (Exception ex) {
            log.warn("[cca-bot] 写入 Coding Agent 派发消息失败 ({}): {}", taskRef.threadId(), ex.getMessage());
        }
    }

    /**
     * 监听 Coding Agent 会话事件，在任务结束或出错时回写结果到个人助手对话流。
     */
    void onThreadEvent(String threadId, Map<String, Object> event) {
        if (threadId == null || event == null) {
            return;
        }
        ActiveWatch watch = watches.get(threadId);
        if (watch == null) {
            return;
        }
        synchronized (watch) {
            if (!watch.ready) {
                watch.bufferedEvents.add(event);
                return;
            }
        }
        processWatchEvent(threadId, watch, event);
    }

    private void processWatchEvent(String threadId, ActiveWatch watch, Map<String, Object> event) {
        String kind = String.valueOf(event.getOrDefault("kind", ""));
        switch (kind) {
            case "assistant.message" -> {
                String text = extractAssistantText(event.get("message"));
                if (text != null && !text.isBlank()) {
                    watch.messages.add(text.trim());
                }
            }
            case "error" -> {
                Object msgObj = event.get("message");
                String errorText = msgObj != null && !String.valueOf(msgObj).isBlank()
                        ? String.valueOf(msgObj)
                        : "执行发生错误";
                finishWatch(threadId, "failed", errorText);
            }
            case "turn.end" -> {
                List<String> snapshot;
                synchronized (watch.messages) {
                    snapshot = new ArrayList<>(watch.messages);
                }
                String output = String.join("\n\n", snapshot).trim();
                finishWatch(threadId, "completed", output.isEmpty() ? "（任务已结束，未输出文本摘要）" : output);
            }
            default -> {
                // ignore intermediate deltas / tool activities
            }
        }
    }

    private void finishWatch(String threadId, String status, String bodyText) {
        ActiveWatch watch = watches.remove(threadId);
        if (watch == null) {
            return;
        }
        if (watch.timeoutFuture != null) {
            watch.timeoutFuture.cancel(false);
        }

        DispatchedTaskRef finalTask = watch.taskRef.withStatus(status);
        String content = summarizeTaskResultOrally(watch.conversationUserId, finalTask, status, bodyText);

        Map<String, Object> meta = new LinkedHashMap<>();
        meta.put("kind", "task_result");
        meta.put("tasks", List.of(finalTask));

        try {
            BotStoreService.BotMessageDto saved = botStore.appendMessage(
                    watch.conversationUserId,
                    "assistant",
                    content,
                    null,
                    null,
                    meta
            );
            botStore.publishLive(watch.conversationUserId, Map.of("type", "message_appended", "message", saved));
            if (watch.onTaskEvent != null) {
                try {
                    watch.onTaskEvent.onTaskEvent("task_result", saved, finalTask);
                } catch (Exception cbEx) {
                    log.warn("[cca-bot] 回写任务结果事件回调失败 ({}): {}", threadId, cbEx.getMessage());
                }
            }
        } catch (Exception ex) {
            log.error("[cca-bot] 回写 Coding Agent 任务结果失败 ({}): {}", threadId, ex.getMessage());
        }
    }

    /**
     * 借鉴 DS-Bot work-result：由个人助手用 1～2 句自然微信口语转述后台任务结果，
     * 避免把 Coding Agent 的 Markdown 表格/长日志直接糊进聊天流；完整过程通过下方任务卡片查看。
     */
    String summarizeTaskResultOrally(String userId, DispatchedTaskRef task, String status, String rawBody) {
        String body = rawBody != null ? rawBody.trim() : "";
        boolean ok = "completed".equals(status);

        if (botLlm != null && !body.isEmpty()) {
            try {
                BotConversationEntity conv = botStore.getOrCreateConversation(userId);
                BotStoreService.BotModelSelection savedSel =
                        conv.getModelProviderId() != null && conv.getModelId() != null
                                ? new BotStoreService.BotModelSelection(conv.getModelProviderId(), conv.getModelId())
                                : null;
                BotLlmService.ResolvedTarget target = botLlm.resolveTarget(null, savedSel);
                if (target != null) {
                    String inputBody = body.length() > MAX_REWRITE_INPUT_CHARS
                            ? body.substring(0, MAX_REWRITE_INPUT_CHARS) + "…"
                            : body;
                    String sys = "你是用户的个人助手。后台 Coding Agent 刚处理完一个任务，请用 1～2 句自然、口语化的微信聊天句子向用户汇报最核心的结果（像熟人发消息一样直接说办完了啥或卡在哪）。"
                            + "严禁画 Markdown 表格、严禁使用标题、严禁加粗、严禁照抄长段技术日志或代码块、不要加客套话；细节用户会自己点下面的任务卡片去看。";
                    String userPrompt = "工作区：" + task.projectName()
                            + "\n任务：" + task.title()
                            + "\n状态：" + (ok ? "已完成" : "失败")
                            + "\n后台原始输出：\n" + inputBody;
                    String rewritten = botLlm.completeText(target, sys, userPrompt, 220, 0.5);
                    String cleaned = BotLlmService.sanitizeReportToPlainText(rewritten, 280);
                    if (!cleaned.isBlank()) {
                        return cleaned;
                    }
                }
            } catch (Exception ex) {
                log.debug("[cca-bot] 任务结果口语转述降级 ({}): {}", task.threadId(), ex.getMessage());
            }
        }

        String plain = BotLlmService.sanitizeReportToPlainText(body, 160);
        if (ok) {
            if (plain.isBlank() || plain.startsWith("（任务已结束")) {
                return "工作区「" + task.projectName() + "」的「" + task.title() + "」已经跑完了，点下面卡片可以看完整过程。";
            }
            return "工作区「" + task.projectName() + "」的「" + task.title() + "」搞定了：" + plain;
        }
        if (plain.isBlank()) {
            return "工作区「" + task.projectName() + "」的「" + task.title() + "」这边没跑通，点下面卡片看下具体报错。";
        }
        return "工作区「" + task.projectName() + "」的「" + task.title() + "」这边出了点状况：" + plain;
    }

    private WorkspaceModels.Project resolveAccessibleProject(String userId, String projectIdOrName) {
        if (projectIdOrName.isEmpty()) {
            return null;
        }
        List<WorkspaceModels.Project> accessible = listWorkspaces(userId);
        for (WorkspaceModels.Project p : accessible) {
            if (p.id().equals(projectIdOrName)) {
                return p;
            }
        }
        for (WorkspaceModels.Project p : accessible) {
            if (p.name().equalsIgnoreCase(projectIdOrName)) {
                return p;
            }
        }
        return null;
    }

    private SettingsModels.ModelRef chooseCodingModel(String runtime) {
        SettingsModels.AppSettings settings = appStore.getSettings();
        SettingsModels.ModelRef defaultModel = settings.getDefaultModel();
        if (!"dsh".equals(runtime)) {
            return defaultModel;
        }
        if (defaultModel != null && !ProtocolUtils.DEFAULT_MODEL_PROVIDER_ID.equals(defaultModel.providerId())) {
            SettingsModels.ModelProviderConfig provider = settings.getProviders().stream()
                    .filter(p -> p.id().equals(defaultModel.providerId()))
                    .findFirst()
                    .orElse(null);
            if (provider != null && !"azure".equalsIgnoreCase(provider.type())) {
                return defaultModel;
            }
        }
        for (SettingsModels.ModelProviderConfig provider : settings.getProviders()) {
            if ("azure".equalsIgnoreCase(provider.type()) || provider.models() == null || provider.models().isEmpty()) {
                continue;
            }
            return new SettingsModels.ModelRef(provider.id(), provider.models().get(0).id(), null);
        }
        return null;
    }

    private static String resolveRuntime(String rawRuntime) {
        if (rawRuntime != null && "dsh".equalsIgnoreCase(rawRuntime.trim())) {
            return "dsh";
        }
        if (rawRuntime != null && "codex".equalsIgnoreCase(rawRuntime.trim())) {
            return "codex";
        }
        return ProtocolUtils.DEFAULT_AGENT_RUNTIME;
    }

    private static String summarizeTitle(String prompt, String explicitTitle) {
        String source = (explicitTitle != null && !explicitTitle.isBlank()) ? explicitTitle : prompt;
        String normalized = source.replaceAll("\\s+", " ").trim();
        if (normalized.isEmpty()) {
            return "个人助手派发任务";
        }
        return normalized.length() > 60 ? normalized.substring(0, 60) + "…" : normalized;
    }

    private static String extractAssistantText(Object messageObj) {
        if (messageObj instanceof RuntimeModels.ChatMessage msg) {
            return msg.text();
        }
        if (messageObj instanceof Map<?, ?> map) {
            Object text = map.get("text");
            if (text == null) {
                text = map.get("content");
            }
            return text != null ? String.valueOf(text) : null;
        }
        return null;
    }
}
