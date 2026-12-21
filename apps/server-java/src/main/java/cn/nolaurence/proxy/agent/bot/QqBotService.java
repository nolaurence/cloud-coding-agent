package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.connector.ConnectorClient;
import cn.nolaurence.proxy.agent.persistence.entity.BotConversationEntity;
import cn.nolaurence.proxy.agent.persistence.entity.QqBotThreadEntity;
import cn.nolaurence.proxy.agent.persistence.mapper.QqBotThreadMapper;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.workspace.UploadService;
import com.fasterxml.jackson.annotation.JsonInclude;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BiFunction;
import java.util.function.Consumer;

/**
 * QQ 连接器 -> 个人助手桥接服务。
 *
 * <p>规则：
 * <ul>
 *   <li>每个 QQ 私聊用户（C2C）对应一条独立对话线程（{@code chatKind = "private"}）。</li>
 *   <li>每个 QQ 群（Group）对应一条独立对话线程（{@code chatKind = "group"}）。</li>
 *   <li>每个 QQ 频道对应一条独立对话线程（{@code chatKind = "channel"}）。</li>
 *   <li>所有已登录用户均可在独立「QQ 会话」标签页查看全部 QQ 线程与实时消息流。</li>
 * </ul>
 */
@Service
public class QqBotService {

    private static final Logger log = LoggerFactory.getLogger(QqBotService.class);
    private static final int MAX_PREVIEW_CHARS = 140;
    private static final int MAX_TITLE_CHARS = 80;

    private final QqBotThreadMapper threadMapper;
    private final BotStoreService botStore;
    private final BotLlmService botLlm;
    private final BotMemoryService memoryService;
    private final BotMemoryConsolidationService consolidationService;
    private final BotToolService toolService;
    private final AppStoreService appStore;
    private final UploadService uploadService;

    private final Set<String> runningThreadIds = ConcurrentHashMap.newKeySet();
    private final List<Consumer<Map<String, Object>>> liveSubscribers = new CopyOnWriteArrayList<>();

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record QqThreadDto(
            String id,
            String connectorId,
            String connectorName,
            String chatKind,
            String peerId,
            String title,
            String ownerId,
            String lastSenderId,
            String lastMessagePreview,
            long messageCount,
            long createdAt,
            long updatedAt,
            boolean running
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record QqConnectorSummaryDto(
            String id,
            String name,
            boolean enabled,
            boolean preRelease
    ) {
    }

    public QqBotService(
            QqBotThreadMapper threadMapper,
            BotStoreService botStore,
            BotLlmService botLlm,
            BotMemoryService memoryService,
            BotMemoryConsolidationService consolidationService,
            BotToolService toolService,
            AppStoreService appStore,
            UploadService uploadService
    ) {
        this.threadMapper = threadMapper;
        this.botStore = botStore;
        this.botLlm = botLlm;
        this.memoryService = memoryService;
        this.consolidationService = consolidationService;
        this.toolService = toolService;
        this.appStore = appStore;
        this.uploadService = uploadService;
    }

    public static String computeThreadId(String connectorId, String chatKind, String peerId) {
        String raw = (connectorId != null ? connectorId : "") + "\u0000"
                + (chatKind != null ? chatKind : "") + "\u0000"
                + (peerId != null ? peerId : "");
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(raw.getBytes(StandardCharsets.UTF_8));
            return "qq_t_" + HexFormat.of().formatHex(digest).substring(0, 24);
        } catch (Exception ex) {
            return "qq_t_" + Integer.toHexString(raw.hashCode());
        }
    }

    public List<QqThreadDto> listThreads(String chatKindFilter, String query) {
        String normKind = normalizeOptionalKind(chatKindFilter);
        String normQuery = query != null && !query.isBlank() ? query.trim().toLowerCase(Locale.ROOT) : null;
        List<QqThreadDto> out = new ArrayList<>();
        for (QqBotThreadEntity entity : threadMapper.selectAllOrdered()) {
            if (normKind != null && !normKind.equals(entity.getChatKind())) {
                continue;
            }
            if (normQuery != null) {
                String haystack = ((entity.getTitle() != null ? entity.getTitle() : "") + " "
                        + (entity.getPeerId() != null ? entity.getPeerId() : "") + " "
                        + (entity.getConnectorName() != null ? entity.getConnectorName() : "") + " "
                        + (entity.getLastMessagePreview() != null ? entity.getLastMessagePreview() : ""))
                        .toLowerCase(Locale.ROOT);
                if (!haystack.contains(normQuery)) {
                    continue;
                }
            }
            out.add(toDto(entity));
        }
        return out;
    }

    public QqThreadDto getThread(String threadId) {
        if (threadId == null || threadId.isBlank()) {
            return null;
        }
        QqBotThreadEntity entity = threadMapper.selectById(threadId.trim());
        return entity != null ? toDto(entity) : null;
    }

    public List<BotStoreService.BotMessageDto> listThreadMessages(String threadId) {
        return botStore.listMessages(threadId);
    }

    public BotMemoryService.BotMemoryStatsDto getThreadMemoryStats(String threadId) {
        BotConversationEntity conv = botStore.getOrCreateConversation(threadId);
        return memoryService.getMemoryStats(threadId, conv.isAutoExtract());
    }

    public Set<String> getRunningThreadIds() {
        return Set.copyOf(runningThreadIds);
    }

    public List<QqConnectorSummaryDto> listQqConnectors() {
        List<QqConnectorSummaryDto> out = new ArrayList<>();
        for (SettingsModels.ConnectorConfig cfg : appStore.getSettings().getConnectors()) {
            if ("qq".equals(cfg.platform())) {
                out.add(new QqConnectorSummaryDto(
                        cfg.id(),
                        cfg.name() != null ? cfg.name() : cfg.id(),
                        cfg.enabled(),
                        Boolean.TRUE.equals(cfg.preRelease())
                ));
            }
        }
        return out;
    }

    public QqThreadDto renameThread(String threadId, String newTitle) {
        QqBotThreadEntity entity = threadMapper.selectById(threadId);
        if (entity == null) {
            return null;
        }
        String clean = newTitle != null ? newTitle.trim() : "";
        if (clean.isEmpty()) {
            throw new IllegalArgumentException("会话名称不能为空");
        }
        if (clean.length() > MAX_TITLE_CHARS) {
            clean = clean.substring(0, MAX_TITLE_CHARS);
        }
        entity.setTitle(clean);
        threadMapper.upsert(entity);
        QqThreadDto dto = toDto(entity);
        publishLive(Map.of("type", "thread_updated", "thread", dto));
        return dto;
    }

    public boolean deleteThread(String threadId) {
        QqBotThreadEntity existing = threadMapper.selectById(threadId);
        if (existing == null) {
            return false;
        }
        threadMapper.deleteById(threadId);
        botStore.clearMessages(threadId, true);
        memoryService.clearAllMemory(threadId);
        publishLive(Map.of("type", "thread_deleted", "threadId", threadId));
        return true;
    }

    public Runnable subscribeLive(Consumer<Map<String, Object>> listener) {
        liveSubscribers.add(listener);
        return () -> liveSubscribers.remove(listener);
    }

    public void publishLive(Map<String, Object> event) {
        for (Consumer<Map<String, Object>> listener : liveSubscribers) {
            try {
                listener.accept(event);
            } catch (Exception ignored) {
                // disconnected SSE subscriber
            }
        }
    }

    /**
     * 处理来自 QQ 连接器的入站消息：定位/创建独立线程 -> 记录用户消息 -> 调用个人助手推理与工具 -> 保存并回发 QQ。
     */
    public void handleInboundMessage(
            SettingsModels.ConnectorConfig config,
            ConnectorClient.InboundConnectorMessage message,
            ConnectorClient replyClient
    ) {
        String chatKind = normalizeKind(message.target() != null ? message.target().kind() : null);
        String peerId = message.target() != null && message.target().id() != null && !message.target().id().isBlank()
                ? message.target().id().trim()
                : (message.senderId() != null ? message.senderId().trim() : "unknown");
        String senderId = message.senderId() != null ? message.senderId().trim() : peerId;
        String ownerId = config.ownerId() != null && !config.ownerId().isBlank() ? config.ownerId().trim() : "admin";

        QqBotThreadEntity thread = findOrCreateThread(config, chatKind, peerId, senderId, message.conversationLabel());
        String threadId = thread.getId();

        String incomingText = buildIncomingText(message);
        cleanupTempAttachments(ownerId, message);
        if (incomingText.isBlank()) {
            return;
        }

        long now = System.currentTimeMillis();
        Map<String, Object> userMeta = new LinkedHashMap<>();
        userMeta.put("kind", "qq_chat");
        Map<String, Object> qqInfo = new LinkedHashMap<>();
        qqInfo.put("chatKind", chatKind);
        qqInfo.put("peerId", peerId);
        qqInfo.put("senderId", senderId);
        qqInfo.put("messageId", message.messageId());
        qqInfo.put("connectorId", config.id());
        qqInfo.put("connectorName", config.name() != null ? config.name() : config.id());
        userMeta.put("qq", qqInfo);

        BotStoreService.BotMessageDto userMsg = botStore.appendMessage(
                threadId,
                "user",
                incomingText,
                null,
                null,
                userMeta,
                now
        );
        thread.setLastSenderId(senderId);
        thread.setLastMessagePreview(clipPreview(incomingText));
        thread.setMessageCount(thread.getMessageCount() + 1);
        thread.setUpdatedAt(now);
        threadMapper.upsert(thread);

        runningThreadIds.add(threadId);
        publishLive(Map.of(
                "type", "message_appended",
                "threadId", threadId,
                "message", userMsg,
                "thread", toDto(thread)
        ));
        publishLive(Map.of("type", "turn_start", "threadId", threadId));

        try {
            consolidationService.compactExpiredMessages(threadId);
            BotConversationEntity conv = botStore.getOrCreateConversation(threadId);

            BotStoreService.BotModelSelection connectorModel =
                    config.model() != null
                            && config.model().providerId() != null && !config.model().providerId().isBlank()
                            && config.model().modelId() != null && !config.model().modelId().isBlank()
                            ? new BotStoreService.BotModelSelection(config.model().providerId(), config.model().modelId())
                            : null;
            BotStoreService.BotModelSelection savedModel =
                    conv.getModelProviderId() != null && conv.getModelId() != null
                            ? new BotStoreService.BotModelSelection(conv.getModelProviderId(), conv.getModelId())
                            : null;
            BotLlmService.ResolvedTarget target = resolveQqModelTarget(connectorModel, savedModel);
            if (target == null) {
                throw new IllegalStateException("尚未配置可用的个人助手模型，请先在「设置 → 模型」中配置");
            }

            // 继承连接器所有者在个人助手中配置的风格人设（关闭多气泡拆条以免触碰 QQ 被动回复频控）
            BotConversationEntity ownerConv = botStore.getOrCreateConversation(ownerId);
            BotPersonaSupport.BotPersonaConfig ownerPersona = botStore.getPersona(ownerConv);
            BotPersonaSupport.BotPersonaConfig qqPersona = new BotPersonaSupport.BotPersonaConfig(
                    ownerPersona.preset(),
                    ownerPersona.customPrompt(),
                    false
            );

            List<BotStoreService.BotMessageDto> allMessages = botStore.listMessages(threadId);
            List<BotStoreService.BotMessageDto> workingContext =
                    BotLlmService.selectWorkingContextMessages(allMessages, conv.getCompactedUntilAt());
            if ("group".equals(chatKind) || "channel".equals(chatKind)) {
                workingContext = annotateGroupSenders(workingContext);
            }

            String memoryContext = memoryService.buildMemoryPromptContext(threadId, incomingText, conv.getSummary());
            String recentTaskContext = BotLlmService.buildRecentTaskContext(allMessages, conv.getCompactedUntilAt());
            String sceneContext = buildQqSceneContext(chatKind, thread.getTitle(), senderId);
            List<String> contextParts = new ArrayList<>();
            contextParts.add(sceneContext);
            if (memoryContext != null && !memoryContext.isBlank()) {
                contextParts.add(memoryContext.trim());
            }
            if (recentTaskContext != null && !recentTaskContext.isBlank()) {
                contextParts.add(recentTaskContext.trim());
            }
            String combinedContext = String.join("\n\n", contextParts);

            String systemPrompt = BotLlmService.buildBotSystemPrompt(
                    combinedContext,
                    true,
                    false,
                    null,
                    qqPersona,
                    workingContext.size(),
                    true
            );

            List<BotLlmService.ToolDefinition> tools = toolService.getQqToolDefinitions();
            AtomicBoolean cancelled = new AtomicBoolean(false);
            BotCodingBridgeService.TaskEventListener taskEventListener =
                    (eventKind, savedMsg, task) -> handleCodingTaskEvent(
                            threadId,
                            eventKind,
                            savedMsg,
                            message.target(),
                            message.messageId(),
                            replyClient
                    );

            BotLlmService.ToolTurnResult result = botLlm.streamTurnWithTools(
                    target,
                    systemPrompt,
                    workingContext,
                    tools,
                    call -> toolService.executeTool(threadId, ownerId, call, taskEventListener),
                    new BotLlmService.TurnCallbacks() {
                        @Override
                        public void onDelta(String delta) {
                            // QQ reply is delivered once complete; keep SSE lightweight
                        }

                        @Override
                        public void onReasoning(String delta) {
                            // ignored for live broadcast
                        }

                        @Override
                        public void onToolStart(String callId, String name, String label, String activity) {
                            Map<String, Object> ev = new LinkedHashMap<>();
                            ev.put("type", "tool_start");
                            ev.put("threadId", threadId);
                            ev.put("callId", callId);
                            ev.put("name", name);
                            ev.put("label", label);
                            if (activity != null && !activity.isBlank()) {
                                ev.put("activity", activity);
                            }
                            publishLive(ev);
                        }

                        @Override
                        public void onToolEnd(
                                String callId,
                                String name,
                                String label,
                                boolean ok,
                                String summary,
                                BotCodingBridgeService.DispatchedTaskRef dispatchedTask
                        ) {
                            Map<String, Object> ev = new LinkedHashMap<>();
                            ev.put("type", "tool_end");
                            ev.put("threadId", threadId);
                            ev.put("callId", callId);
                            ev.put("name", name);
                            ev.put("label", label);
                            ev.put("ok", ok);
                            ev.put("summary", summary);
                            if (dispatchedTask != null) {
                                ev.put("dispatchedTask", dispatchedTask);
                            }
                            publishLive(ev);
                        }
                    },
                    cancelled,
                    false
            );

            String replyText = result.content() != null ? result.content().trim() : "";
            if (replyText.isEmpty()) {
                replyText = "（无回复内容）";
            }

            Map<String, Object> assistantMeta = new LinkedHashMap<>();
            assistantMeta.put("kind", "qq_chat");
            assistantMeta.put("qq", qqInfo);
            if (result.tools() != null && !result.tools().isEmpty()) {
                assistantMeta.put("tools", result.tools());
            }
            if (result.tasks() != null && !result.tasks().isEmpty()) {
                assistantMeta.put("tasks", result.tasks());
            }

            long replyTs = Math.max(System.currentTimeMillis(), userMsg.createdAt() + 1);
            BotStoreService.BotMessageDto assistantMsg = botStore.appendMessage(
                    threadId,
                    "assistant",
                    replyText,
                    result.reasoning() != null && !result.reasoning().isBlank() ? result.reasoning() : null,
                    target.label(),
                    assistantMeta,
                    replyTs
            );

            QqBotThreadEntity latestAfterTurn = threadMapper.selectById(threadId);
            if (latestAfterTurn != null) {
                thread = latestAfterTurn;
            }
            thread.setLastMessagePreview(clipPreview(replyText));
            thread.setMessageCount(thread.getMessageCount() + 1);
            thread.setUpdatedAt(Math.max(thread.getUpdatedAt(), replyTs));
            threadMapper.upsert(thread);

            publishLive(Map.of(
                    "type", "message_appended",
                    "threadId", threadId,
                    "message", assistantMsg,
                    "thread", toDto(thread)
            ));

            consolidationService.scheduleAsyncConsolidation(threadId);

            if (replyClient != null) {
                replyClient.send(message.target(), replyText, message.messageId(), List.of());
            }
        } catch (Exception ex) {
            String errText = "处理消息失败：" + (ex.getMessage() != null && !ex.getMessage().isBlank()
                    ? ex.getMessage()
                    : ex.getClass().getSimpleName());
            log.error("[qq-bot:{}] {}", threadId, errText, ex);

            long errTs = Math.max(System.currentTimeMillis(), userMsg.createdAt() + 1);
            Map<String, Object> errMeta = new LinkedHashMap<>();
            errMeta.put("kind", "qq_chat");
            errMeta.put("qq", qqInfo);
            errMeta.put("error", true);
            BotStoreService.BotMessageDto errMsg = botStore.appendMessage(
                    threadId,
                    "assistant",
                    errText,
                    null,
                    null,
                    errMeta,
                    errTs
            );
            QqBotThreadEntity latestOnError = threadMapper.selectById(threadId);
            if (latestOnError != null) {
                thread = latestOnError;
            }
            thread.setLastMessagePreview(clipPreview(errText));
            thread.setMessageCount(thread.getMessageCount() + 1);
            thread.setUpdatedAt(Math.max(thread.getUpdatedAt(), errTs));
            threadMapper.upsert(thread);
            publishLive(Map.of(
                    "type", "message_appended",
                    "threadId", threadId,
                    "message", errMsg,
                    "thread", toDto(thread)
            ));

            if (replyClient != null) {
                try {
                    replyClient.send(message.target(), errText, message.messageId(), List.of());
                } catch (Exception sendErr) {
                    log.error("[qq-bot:{}] 错误消息回传 QQ 失败: {}", threadId, sendErr.getMessage());
                }
            }
        } finally {
            runningThreadIds.remove(threadId);
            QqBotThreadEntity latestOnEnd = threadMapper.selectById(threadId);
            publishLive(Map.of(
                    "type", "turn_end",
                    "threadId", threadId,
                    "thread", toDto(latestOnEnd != null ? latestOnEnd : thread)
            ));
        }
    }

    private void handleCodingTaskEvent(
            String threadId,
            String eventKind,
            BotStoreService.BotMessageDto savedMsg,
            ConnectorClient.ConnectorTarget replyTarget,
            String replyMessageId,
            ConnectorClient replyClient
    ) {
        if (savedMsg == null) {
            return;
        }
        QqBotThreadEntity latest = threadMapper.selectById(threadId);
        if (latest != null) {
            latest.setLastMessagePreview(clipPreview(savedMsg.content()));
            latest.setMessageCount(latest.getMessageCount() + 1);
            latest.setUpdatedAt(Math.max(latest.getUpdatedAt(), savedMsg.createdAt()));
            threadMapper.upsert(latest);
            publishLive(Map.of(
                    "type", "message_appended",
                    "threadId", threadId,
                    "message", savedMsg,
                    "thread", toDto(latest)
            ));
        } else {
            publishLive(Map.of(
                    "type", "message_appended",
                    "threadId", threadId,
                    "message", savedMsg
            ));
        }

        if ("task_result".equals(eventKind)
                && replyClient != null
                && savedMsg.content() != null
                && !savedMsg.content().isBlank()) {
            try {
                replyClient.send(replyTarget, savedMsg.content(), replyMessageId, List.of());
            } catch (Exception ex) {
                if (replyMessageId != null && !replyMessageId.isBlank()) {
                    try {
                        replyClient.send(replyTarget, savedMsg.content(), null, List.of());
                        return;
                    } catch (Exception fallbackEx) {
                        log.error("[qq-bot:{}] 回推 Coding Agent 任务结果到 QQ 失败: {}", threadId, fallbackEx.getMessage());
                        return;
                    }
                }
                log.error("[qq-bot:{}] 回推 Coding Agent 任务结果到 QQ 失败: {}", threadId, ex.getMessage());
            }
        }
    }

    private BotLlmService.ResolvedTarget resolveQqModelTarget(
            BotStoreService.BotModelSelection connectorModel,
            BotStoreService.BotModelSelection savedModel
    ) {
        if (connectorModel != null) {
            // 如果连接器显式指定了模型但提供方不存在，优先尝试回退到已配置模型；若系统无任何模型则返回 null
            BotLlmService.ResolvedTarget exact = botLlm.resolveTarget(connectorModel, null);
            if (exact != null
                    && exact.provider().id().equals(connectorModel.providerId())
                    && exact.modelId().equals(connectorModel.modelId())) {
                return exact;
            }
        }
        return botLlm.resolveTarget(savedModel, null);
    }

    /**
     * 尝试为指定 QQ 连接器下仍使用默认标题的群聊/频道线程回填真实名称（不会覆盖用户手动重命名的标题）。
     */
    public int syncDefaultThreadTitles(String connectorId, BiFunction<String, String, String> nameResolver) {
        if (connectorId == null || connectorId.isBlank() || nameResolver == null) {
            return 0;
        }
        int updated = 0;
        for (QqBotThreadEntity entity : threadMapper.selectAllOrdered()) {
            if (!connectorId.equals(entity.getConnectorId())) {
                continue;
            }
            String chatKind = entity.getChatKind();
            if (!"group".equals(chatKind) && !"channel".equals(chatKind)) {
                continue;
            }
            if (!isDefaultThreadTitle(entity.getTitle(), chatKind, entity.getPeerId())) {
                continue;
            }
            try {
                String resolved = extractResolvedTitle(chatKind, entity.getPeerId(),
                        nameResolver.apply(chatKind, entity.getPeerId()));
                if (resolved != null && !resolved.equals(entity.getTitle())) {
                    entity.setTitle(resolved);
                    threadMapper.upsert(entity);
                    publishLive(Map.of("type", "thread_updated", "thread", toDto(entity)));
                    updated += 1;
                }
            } catch (Exception ex) {
                log.debug("[qq-bot] 同步线程标题失败 ({}): {}", entity.getId(), ex.getMessage());
            }
        }
        return updated;
    }

    private synchronized QqBotThreadEntity findOrCreateThread(
            SettingsModels.ConnectorConfig config,
            String chatKind,
            String peerId,
            String senderId,
            String incomingLabel
    ) {
        String resolvedTitle = extractResolvedTitle(chatKind, peerId, incomingLabel);
        QqBotThreadEntity existing = threadMapper.selectByConnectorAndPeer(config.id(), chatKind, peerId);
        if (existing != null) {
            boolean changed = false;
            String nextConnName = config.name() != null && !config.name().isBlank() ? config.name().trim() : config.id();
            if (!nextConnName.equals(existing.getConnectorName())) {
                existing.setConnectorName(nextConnName);
                changed = true;
            }
            if (resolvedTitle != null && isDefaultThreadTitle(existing.getTitle(), chatKind, peerId)
                    && !resolvedTitle.equals(existing.getTitle())) {
                existing.setTitle(resolvedTitle);
                changed = true;
            }
            if (changed) {
                threadMapper.upsert(existing);
                publishLive(Map.of("type", "thread_updated", "thread", toDto(existing)));
            }
            return existing;
        }
        long now = System.currentTimeMillis();
        QqBotThreadEntity created = new QqBotThreadEntity();
        created.setId(computeThreadId(config.id(), chatKind, peerId));
        created.setConnectorId(config.id());
        created.setConnectorName(config.name() != null && !config.name().isBlank() ? config.name().trim() : config.id());
        created.setChatKind(chatKind);
        created.setPeerId(peerId);
        created.setTitle(resolvedTitle != null ? resolvedTitle : defaultThreadTitle(chatKind, peerId));
        created.setOwnerId(config.ownerId() != null && !config.ownerId().isBlank() ? config.ownerId().trim() : "admin");
        created.setLastSenderId(senderId);
        created.setLastMessagePreview("");
        created.setMessageCount(0);
        created.setCreatedAt(now);
        created.setUpdatedAt(now);
        threadMapper.upsert(created);
        botStore.getOrCreateConversation(created.getId());
        publishLive(Map.of("type", "thread_updated", "thread", toDto(created)));
        return created;
    }

    private QqThreadDto toDto(QqBotThreadEntity e) {
        return new QqThreadDto(
                e.getId(),
                e.getConnectorId(),
                e.getConnectorName(),
                e.getChatKind(),
                e.getPeerId(),
                e.getTitle(),
                e.getOwnerId(),
                e.getLastSenderId(),
                e.getLastMessagePreview(),
                e.getMessageCount(),
                e.getCreatedAt(),
                e.getUpdatedAt(),
                runningThreadIds.contains(e.getId())
        );
    }

    private static List<BotStoreService.BotMessageDto> annotateGroupSenders(List<BotStoreService.BotMessageDto> messages) {
        List<BotStoreService.BotMessageDto> out = new ArrayList<>(messages.size());
        for (BotStoreService.BotMessageDto m : messages) {
            if (!"user".equals(m.role())) {
                out.add(m);
                continue;
            }
            String sender = extractSenderId(m.meta());
            if (sender == null || sender.isBlank()) {
                out.add(m);
                continue;
            }
            String content = "[QQ成员 " + shortId(sender) + "]: " + (m.content() != null ? m.content() : "");
            out.add(new BotStoreService.BotMessageDto(
                    m.id(), m.userId(), m.role(), content, m.reasoning(), m.modelLabel(), m.meta(), m.createdAt()
            ));
        }
        return out;
    }

    @SuppressWarnings("unchecked")
    private static String extractSenderId(Object meta) {
        if (!(meta instanceof Map<?, ?> map)) {
            return null;
        }
        Object qqObj = map.get("qq");
        if (qqObj instanceof Map<?, ?> qqMap) {
            Object sender = qqMap.get("senderId");
            return sender != null ? String.valueOf(sender) : null;
        }
        return null;
    }

    private static String buildQqSceneContext(String chatKind, String title, String currentSenderId) {
        if ("group".equals(chatKind)) {
            return "【当前场景：QQ 群聊】\n"
                    + "你正在 QQ 群「" + title + "」里和群友聊天（群友 @你 时触发回复）。"
                    + "消息前缀 `[QQ成员 xxx]` 只是用来区分群里谁在说话，回复时不要把前缀原样念出来。"
                    + "像群里熟悉的活人朋友一样接话：短句、松弛、口语化，日常 1～2 句说完，别写分段小作文或自我检讨。";
        }
        if ("channel".equals(chatKind)) {
            return "【当前场景：QQ 频道】\n"
                    + "你正在 QQ 频道「" + title + "」里聊天，保持活人朋友的松弛口语，简短直接。";
        }
        return "【当前场景：QQ 私聊】\n"
                + "你正在 QQ 私聊里和好友（" + shortId(currentSenderId) + "）一对一聊天，像微信/QQ 熟人一样短句自然聊，别写长篇报告或 AI 官话。";
    }

    private static String buildIncomingText(ConnectorClient.InboundConnectorMessage message) {
        String text = message.text() != null ? message.text().trim() : "";
        List<RuntimeModels.TurnAttachment> attachments = message.attachments();
        if (attachments == null || attachments.isEmpty()) {
            return text;
        }
        List<String> names = new ArrayList<>();
        for (RuntimeModels.TurnAttachment att : attachments) {
            if (att != null && att.displayName() != null && !att.displayName().isBlank()) {
                names.add(att.displayName().trim());
            } else {
                names.add("图片");
            }
        }
        String attNote = "[收到图片附件：" + String.join("、", names) + "]";
        return text.isEmpty() ? attNote : text + "\n" + attNote;
    }

    private void cleanupTempAttachments(String ownerId, ConnectorClient.InboundConnectorMessage message) {
        if (ownerId == null || ownerId.isBlank() || message.attachments() == null) {
            return;
        }
        for (RuntimeModels.TurnAttachment att : message.attachments()) {
            if (att != null && att.imageId() != null && !att.imageId().isBlank()) {
                uploadService.deleteUploadQuietly(ownerId, att.imageId(), "image");
            }
        }
    }

    private static String defaultThreadTitle(String chatKind, String peerId) {
        String shortPeer = shortId(peerId);
        return switch (chatKind) {
            case "group" -> "QQ 群聊 · " + shortPeer;
            case "channel" -> "QQ 频道 · " + shortPeer;
            default -> "QQ 私聊 · " + shortPeer;
        };
    }

    private static boolean isDefaultThreadTitle(String title, String chatKind, String peerId) {
        if (title == null || title.isBlank()) {
            return true;
        }
        String trimmed = title.trim();
        if (trimmed.equals(defaultThreadTitle(chatKind, peerId))) {
            return true;
        }
        String cleanPeer = peerId != null ? peerId.trim() : "";
        return trimmed.equals("QQ群 " + cleanPeer)
                || trimmed.equals("QQ 群聊 " + cleanPeer)
                || trimmed.equals("QQ 私聊 " + cleanPeer)
                || trimmed.equals("QQ 频道 " + cleanPeer)
                || trimmed.equals("QQ频道 " + cleanPeer);
    }

    private static String extractResolvedTitle(String chatKind, String peerId, String rawLabel) {
        if (rawLabel == null || rawLabel.isBlank()) {
            return null;
        }
        String clean = rawLabel.trim();
        if (isDefaultThreadTitle(clean, chatKind, peerId)) {
            return null;
        }
        return clean.length() > MAX_TITLE_CHARS ? clean.substring(0, MAX_TITLE_CHARS) : clean;
    }

    private static String shortId(String id) {
        if (id == null || id.isBlank()) {
            return "unknown";
        }
        String trimmed = id.trim();
        if (trimmed.length() <= 10) {
            return trimmed;
        }
        return trimmed.substring(0, 6) + "…" + trimmed.substring(trimmed.length() - 4);
    }

    private static String normalizeKind(String raw) {
        if ("group".equalsIgnoreCase(raw)) {
            return "group";
        }
        if ("channel".equalsIgnoreCase(raw)) {
            return "channel";
        }
        return "private";
    }

    private static String normalizeOptionalKind(String raw) {
        if (raw == null || raw.isBlank() || "all".equalsIgnoreCase(raw.trim())) {
            return null;
        }
        return normalizeKind(raw.trim());
    }

    private static String clipPreview(String text) {
        if (text == null || text.isBlank()) {
            return "";
        }
        String single = text.replaceAll("\\s+", " ").trim();
        return single.length() > MAX_PREVIEW_CHARS ? single.substring(0, MAX_PREVIEW_CHARS) + "…" : single;
    }
}
