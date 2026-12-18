package cn.nolaurence.proxy.agent.bot;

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
 * 派发任务，并监听会话完成/失败事件将结果回推到个人助手对话流。
 */
@Service
public class BotCodingBridgeService {

    private static final Logger log = LoggerFactory.getLogger(BotCodingBridgeService.class);
    private static final long TASK_TIMEOUT_MS = 30L * 60 * 1000L;
    private static final int MAX_CALLBACK_BODY_CHARS = 3200;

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

    private static final class ActiveWatch {
        final String userId;
        final DispatchedTaskRef taskRef;
        final List<String> messages = Collections.synchronizedList(new ArrayList<>());
        volatile ScheduledFuture<?> timeoutFuture;

        ActiveWatch(String userId, DispatchedTaskRef taskRef) {
            this.userId = userId;
            this.taskRef = taskRef;
        }
    }

    private final AppStoreService appStore;
    private final ThreadCoordinatorService coordinator;
    private final BotStoreService botStore;
    private final Map<String, ActiveWatch> watches = new ConcurrentHashMap<>();
    private final ScheduledExecutorService timeoutScheduler = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "bot-coding-bridge-timeout");
        t.setDaemon(true);
        return t;
    });

    public BotCodingBridgeService(
            AppStoreService appStore,
            ThreadCoordinatorService coordinator,
            BotStoreService botStore
    ) {
        this.appStore = appStore;
        this.coordinator = coordinator;
        this.botStore = botStore;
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
        String targetRef = projectIdOrName != null ? projectIdOrName.trim() : "";
        WorkspaceModels.Project project = resolveAccessibleProject(userId, targetRef);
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
                userId,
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

        ActiveWatch watch = new ActiveWatch(userId, taskRef);
        watch.timeoutFuture = timeoutScheduler.schedule(
                () -> finishWatch(thread.getId(), "failed", "任务等待超时（30 分钟），可点击任务卡片查看最新进度"),
                TASK_TIMEOUT_MS,
                TimeUnit.MILLISECONDS
        );
        watches.put(thread.getId(), watch);

        try {
            coordinator.startTurn(thread, userId, new RuntimeModels.TurnInput(prompt, null));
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

        appendTaskDispatchedMessage(userId, taskRef, prompt);
        return taskRef;
    }

    private void appendTaskDispatchedMessage(String userId, DispatchedTaskRef taskRef, String prompt) {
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
                    userId,
                    "assistant",
                    content,
                    null,
                    null,
                    meta
            );
            botStore.publishLive(userId, Map.of("type", "message_appended", "message", saved));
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
        String headline = "completed".equals(status)
                ? "Coding Agent 已完成工作区「" + finalTask.projectName() + "」的任务：**" + finalTask.title() + "**"
                : "Coding Agent 执行工作区「" + finalTask.projectName() + "」的任务失败：**" + finalTask.title() + "**";
        String body = bodyText != null ? bodyText.trim() : "";
        String clipped = body.length() > MAX_CALLBACK_BODY_CHARS
                ? body.substring(0, MAX_CALLBACK_BODY_CHARS) + "\n\n…（完整过程请点击下方任务卡片查看）"
                : body;
        String content = clipped.isEmpty() ? headline : headline + "\n\n" + clipped;

        Map<String, Object> meta = new LinkedHashMap<>();
        meta.put("kind", "task_result");
        meta.put("tasks", List.of(finalTask));

        try {
            BotStoreService.BotMessageDto saved = botStore.appendMessage(
                    watch.userId,
                    "assistant",
                    content,
                    null,
                    null,
                    meta
            );
            botStore.publishLive(watch.userId, Map.of("type", "message_appended", "message", saved));
        } catch (Exception ex) {
            log.error("[cca-bot] 回写 Coding Agent 任务结果失败 ({}): {}", threadId, ex.getMessage());
        }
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
