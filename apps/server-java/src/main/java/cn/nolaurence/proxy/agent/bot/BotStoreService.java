package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.persistence.entity.BotConversationEntity;
import cn.nolaurence.proxy.agent.persistence.entity.BotCronJobEntity;
import cn.nolaurence.proxy.agent.persistence.entity.BotMessageEntity;
import cn.nolaurence.proxy.agent.persistence.mapper.BotConversationMapper;
import cn.nolaurence.proxy.agent.persistence.mapper.BotCronJobMapper;
import cn.nolaurence.proxy.agent.persistence.mapper.BotMessageMapper;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.scheduling.support.CronExpression;
import org.springframework.stereotype.Service;

import java.time.Instant;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Consumer;

/**
 * 对应 apps/server/src/bot/botStore.ts + botCron.ts，纯 MyBatis 持久化 + 实时 SSE 事件总线。
 */
@Service
public class BotStoreService {

    public static final int BOT_MESSAGE_RETENTION_HOURS = 48;
    public static final long BOT_MESSAGE_RETENTION_MS = BOT_MESSAGE_RETENTION_HOURS * 60L * 60L * 1000L;

    private final BotConversationMapper conversationMapper;
    private final BotMessageMapper messageMapper;
    private final BotCronJobMapper cronMapper;
    private final ObjectMapper objectMapper;

    private final Map<String, List<Consumer<Map<String, Object>>>> liveSubscribers = new ConcurrentHashMap<>();

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record BotModelSelection(String providerId, String modelId) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record BotModelOption(String providerId, String providerName, String modelId, String label) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record BotMessageDto(
            String id,
            String userId,
            String role,
            String content,
            String reasoning,
            String modelLabel,
            Object meta,
            long createdAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record BotCronJobDto(
            String id,
            String userId,
            String name,
            String cronExpr,
            String prompt,
            boolean enabled,
            Long lastRunAt,
            String lastStatus,
            String lastError,
            Long nextRunAt,
            long createdAt,
            long updatedAt
    ) {
    }

    public BotStoreService(
            BotConversationMapper conversationMapper,
            BotMessageMapper messageMapper,
            BotCronJobMapper cronMapper,
            ObjectMapper objectMapper
    ) {
        this.conversationMapper = conversationMapper;
        this.messageMapper = messageMapper;
        this.cronMapper = cronMapper;
        this.objectMapper = objectMapper;
    }

    public BotConversationEntity getOrCreateConversation(String userId) {
        BotConversationEntity existing = conversationMapper.selectByUserId(userId);
        if (existing != null) {
            return existing;
        }
        BotConversationEntity created = new BotConversationEntity();
        created.setUserId(userId);
        created.setSummary("");
        created.setCompactedCount(0);
        created.setAutoExtract(true);
        created.setUpdatedAt(System.currentTimeMillis());
        conversationMapper.upsert(created);
        return created;
    }

    public BotConversationEntity setAutoExtract(String userId, boolean autoExtract) {
        BotConversationEntity conv = getOrCreateConversation(userId);
        conv.setAutoExtract(autoExtract);
        conv.setUpdatedAt(System.currentTimeMillis());
        conversationMapper.upsert(conv);
        return conv;
    }

    public BotConversationEntity updateLastExtractedMsgAt(String userId, long msgTs) {
        BotConversationEntity conv = getOrCreateConversation(userId);
        Long prev = conv.getLastExtractedMsgAt();
        if (prev == null || msgTs > prev) {
            conv.setLastExtractedMsgAt(msgTs);
            conv.setUpdatedAt(System.currentTimeMillis());
            conversationMapper.upsert(conv);
        }
        return conv;
    }

    /**
     * 非破坏性 48h 压缩提交：保留 bot_messages 原文供用户回看，仅推进 compactedUntilAt 水位线并记录归档统计。
     */
    public BotConversationEntity commitCompaction(String userId, int compactedCountDelta, long compactedUntilAt, long compactedAt) {
        BotConversationEntity conv = getOrCreateConversation(userId);
        if (compactedCountDelta <= 0) {
            return conv;
        }
        conv.setCompactedCount(conv.getCompactedCount() + compactedCountDelta);
        conv.setLastCompactedAt(compactedAt);
        Long prevWatermark = conv.getCompactedUntilAt();
        conv.setCompactedUntilAt(prevWatermark == null ? compactedUntilAt : Math.max(prevWatermark, compactedUntilAt));
        conv.setUpdatedAt(Math.max(conv.getUpdatedAt(), compactedAt));
        conversationMapper.upsert(conv);
        return conv;
    }

    public BotConversationEntity setModel(String userId, BotModelSelection selection) {
        BotConversationEntity conv = getOrCreateConversation(userId);
        conv.setModelProviderId(selection.providerId());
        conv.setModelId(selection.modelId());
        conv.setUpdatedAt(System.currentTimeMillis());
        conversationMapper.upsert(conv);
        return conv;
    }

    public BotPersonaSupport.BotPersonaConfig getPersona(BotConversationEntity conv) {
        if (conv == null || conv.getPersona() == null || conv.getPersona().isBlank()) {
            return BotPersonaSupport.DEFAULT_PERSONA;
        }
        try {
            BotPersonaSupport.BotPersonaConfig parsed =
                    objectMapper.readValue(conv.getPersona(), BotPersonaSupport.BotPersonaConfig.class);
            return BotPersonaSupport.normalize(parsed);
        } catch (Exception ignored) {
            return BotPersonaSupport.DEFAULT_PERSONA;
        }
    }

    public BotPersonaSupport.BotPersonaConfig setPersona(String userId, BotPersonaSupport.BotPersonaConfig persona) {
        BotPersonaSupport.BotPersonaConfig normalized = BotPersonaSupport.normalize(persona);
        BotConversationEntity conv = getOrCreateConversation(userId);
        try {
            conv.setPersona(objectMapper.writeValueAsString(normalized));
        } catch (Exception ex) {
            throw new IllegalStateException("序列化对话风格配置失败", ex);
        }
        conv.setUpdatedAt(System.currentTimeMillis());
        conversationMapper.upsert(conv);
        return normalized;
    }

    public BotConversationEntity clearMemory(String userId) {
        BotConversationEntity conv = getOrCreateConversation(userId);
        conv.setSummary("");
        conv.setCompactedCount(0);
        conv.setLastCompactedAt(null);
        conv.setCompactedUntilAt(null);
        conv.setLastExtractedMsgAt(null);
        conv.setUpdatedAt(System.currentTimeMillis());
        conversationMapper.upsert(conv);
        return conv;
    }

    public BotConversationEntity clearMessages(String userId, boolean includeMemory) {
        messageMapper.deleteByUserId(userId);
        if (includeMemory) {
            return clearMemory(userId);
        }
        BotConversationEntity conv = getOrCreateConversation(userId);
        if (conv.getCompactedUntilAt() != null) {
            conv.setCompactedUntilAt(null);
            conv.setUpdatedAt(System.currentTimeMillis());
            conversationMapper.upsert(conv);
        }
        return conv;
    }

    public List<BotMessageDto> listMessages(String userId) {
        return messageMapper.selectByUserId(userId).stream()
                .map(this::toMessageDto)
                .toList();
    }

    public List<BotMessageDto> listMessagesAfter(String userId, long afterMs) {
        return messageMapper.selectByUserIdAfter(userId, afterMs).stream()
                .map(this::toMessageDto)
                .toList();
    }

    public List<BotMessageDto> listExpiredMessages(String userId, long cutoffMs) {
        BotConversationEntity conv = conversationMapper.selectByUserId(userId);
        Long watermark = conv != null ? conv.getCompactedUntilAt() : null;
        if (watermark != null) {
            if (watermark >= cutoffMs) {
                return List.of();
            }
            return messageMapper.selectUncompactedExpiredByUserId(userId, watermark, cutoffMs).stream()
                    .map(this::toMessageDto)
                    .toList();
        }
        return messageMapper.selectExpiredByUserId(userId, cutoffMs).stream()
                .map(this::toMessageDto)
                .toList();
    }

    public List<String> listUsersWithExpiredMessages(long cutoffMs) {
        return messageMapper.selectUsersWithExpiredMessages(cutoffMs).stream()
                .filter(uid -> !listExpiredMessages(uid, cutoffMs).isEmpty())
                .toList();
    }

    public BotMessageDto appendMessage(String userId, String role, String content, String reasoning, String modelLabel, Object meta) {
        return appendMessage(userId, role, content, reasoning, modelLabel, meta, System.currentTimeMillis());
    }

    public BotMessageDto appendMessage(
            String userId,
            String role,
            String content,
            String reasoning,
            String modelLabel,
            Object meta,
            long createdAt
    ) {
        BotMessageEntity entity = new BotMessageEntity();
        entity.setId("bot_msg_" + UUID.randomUUID());
        entity.setUserId(userId);
        entity.setRole(role);
        entity.setContent(content);
        entity.setReasoning(reasoning);
        entity.setModelLabel(modelLabel);
        if (meta != null) {
            try {
                entity.setMeta(objectMapper.writeValueAsString(meta));
            } catch (Exception ignored) {
                // ignore
            }
        }
        entity.setCreatedAt(createdAt);
        messageMapper.upsert(entity);
        return toMessageDto(entity);
    }

    public BotMessageDto updateMessage(BotMessageDto existing, String reasoning, Object meta) {
        BotMessageEntity entity = new BotMessageEntity();
        entity.setId(existing.id());
        entity.setUserId(existing.userId());
        entity.setRole(existing.role());
        entity.setContent(existing.content());
        entity.setReasoning(reasoning);
        entity.setModelLabel(existing.modelLabel());
        if (meta != null) {
            try {
                entity.setMeta(objectMapper.writeValueAsString(meta));
            } catch (Exception ignored) {
                // ignore
            }
        }
        entity.setCreatedAt(existing.createdAt());
        messageMapper.upsert(entity);
        return toMessageDto(entity);
    }

    public List<BotCronJobDto> listCrons(String userId) {
        return cronMapper.selectByUserId(userId).stream().map(this::toCronDto).toList();
    }

    public BotCronJobDto getCron(String userId, String id) {
        BotCronJobEntity entity = cronMapper.selectById(id);
        if (entity == null || !userId.equals(entity.getUserId())) {
            return null;
        }
        return toCronDto(entity);
    }

    public BotCronJobDto createCron(String userId, String name, String cronExpr, String prompt, boolean enabled) {
        String cleanName = name == null ? "" : name.trim();
        String cleanExpr = cronExpr == null ? "" : cronExpr.trim();
        String cleanPrompt = prompt == null ? "" : prompt.trim();
        if (cleanName.isEmpty() || cleanName.length() > 120) {
            throw new IllegalArgumentException("定时任务名称无效");
        }
        if (cleanPrompt.isEmpty()) {
            throw new IllegalArgumentException("定时任务提示词不能为空");
        }
        Long nextRun = enabled ? computeNextRunAt(cleanExpr, System.currentTimeMillis()) : null;
        long now = System.currentTimeMillis();
        BotCronJobEntity entity = new BotCronJobEntity();
        entity.setId("cron_" + UUID.randomUUID());
        entity.setUserId(userId);
        entity.setName(cleanName);
        entity.setCronExpr(cleanExpr);
        entity.setPrompt(cleanPrompt);
        entity.setEnabled(enabled);
        entity.setNextRunAt(nextRun);
        entity.setCreatedAt(now);
        entity.setUpdatedAt(now);
        cronMapper.upsert(entity);
        publishLive(userId, Map.of("type", "crons_changed", "crons", listCrons(userId)));
        return toCronDto(entity);
    }

    public BotCronJobDto updateCron(String userId, String id, String name, String cronExpr, String prompt, Boolean enabled) {
        BotCronJobEntity entity = cronMapper.selectById(id);
        if (entity == null || !userId.equals(entity.getUserId())) {
            throw new IllegalArgumentException("定时任务不存在");
        }
        if (name != null) {
            String trimmed = name.trim();
            if (trimmed.isEmpty() || trimmed.length() > 120) {
                throw new IllegalArgumentException("定时任务名称无效");
            }
            entity.setName(trimmed);
        }
        if (cronExpr != null) {
            entity.setCronExpr(cronExpr.trim());
        }
        if (prompt != null) {
            String trimmed = prompt.trim();
            if (trimmed.isEmpty()) {
                throw new IllegalArgumentException("定时任务提示词不能为空");
            }
            entity.setPrompt(trimmed);
        }
        if (enabled != null) {
            entity.setEnabled(enabled);
        }
        entity.setNextRunAt(entity.isEnabled() ? computeNextRunAt(entity.getCronExpr(), System.currentTimeMillis()) : null);
        entity.setUpdatedAt(System.currentTimeMillis());
        cronMapper.upsert(entity);
        publishLive(userId, Map.of("type", "crons_changed", "crons", listCrons(userId)));
        return toCronDto(entity);
    }

    public boolean deleteCron(String userId, String id) {
        BotCronJobEntity entity = cronMapper.selectById(id);
        if (entity == null || !userId.equals(entity.getUserId())) {
            return false;
        }
        cronMapper.deleteById(id);
        publishLive(userId, Map.of("type", "crons_changed", "crons", listCrons(userId)));
        return true;
    }

    public List<BotCronJobEntity> findDueJobs(long now) {
        return cronMapper.selectDueJobs(now);
    }

    public BotCronJobDto markJobExecuted(BotCronJobEntity entity, String status, String error) {
        long now = System.currentTimeMillis();
        entity.setLastRunAt(now);
        entity.setLastStatus(status);
        entity.setLastError(error);
        entity.setNextRunAt(entity.isEnabled() ? computeNextRunAt(entity.getCronExpr(), now) : null);
        entity.setUpdatedAt(now);
        cronMapper.upsert(entity);
        publishLive(entity.getUserId(), Map.of("type", "crons_changed", "crons", listCrons(entity.getUserId())));
        return toCronDto(entity);
    }

    public Runnable subscribeLive(String userId, Consumer<Map<String, Object>> consumer) {
        List<Consumer<Map<String, Object>>> list = liveSubscribers.computeIfAbsent(userId, k -> new CopyOnWriteArrayList<>());
        list.add(consumer);
        return () -> list.remove(consumer);
    }

    public void publishLive(String userId, Map<String, Object> event) {
        List<Consumer<Map<String, Object>>> list = liveSubscribers.get(userId);
        if (list == null) {
            return;
        }
        for (Consumer<Map<String, Object>> consumer : list) {
            try {
                consumer.accept(event);
            } catch (Exception ignored) {
                // listener closed
            }
        }
    }

    public static Long computeNextRunAt(String fiveFieldExpr, long fromEpochMs) {
        String normalized = fiveFieldExpr == null ? "" : fiveFieldExpr.trim();
        String[] fields = normalized.split("\\s+");
        String springExpr;
        if (fields.length == 5) {
            springExpr = "0 " + normalized;
        } else if (fields.length == 6) {
            springExpr = normalized;
        } else {
            throw new IllegalArgumentException("Cron 表达式格式无效（需要 5 段标准 Cron）");
        }
        try {
            CronExpression expr = CronExpression.parse(springExpr);
            ZonedDateTime base = Instant.ofEpochMilli(fromEpochMs).atZone(BotLlmService.resolveAppZone());
            ZonedDateTime next = expr.next(base);
            return next != null ? next.toInstant().toEpochMilli() : null;
        } catch (IllegalArgumentException ex) {
            throw new IllegalArgumentException("Cron 表达式无效: " + ex.getMessage());
        }
    }

    private BotMessageDto toMessageDto(BotMessageEntity entity) {
        Object parsedMeta = null;
        if (entity.getMeta() != null && !entity.getMeta().isBlank()) {
            try {
                parsedMeta = objectMapper.readTree(entity.getMeta());
            } catch (Exception ignored) {
                // ignore
            }
        }
        return new BotMessageDto(
                entity.getId(),
                entity.getUserId(),
                entity.getRole(),
                entity.getContent(),
                entity.getReasoning(),
                entity.getModelLabel(),
                parsedMeta,
                entity.getCreatedAt()
        );
    }

    private BotCronJobDto toCronDto(BotCronJobEntity e) {
        return new BotCronJobDto(
                e.getId(), e.getUserId(), e.getName(), e.getCronExpr(), e.getPrompt(),
                e.isEnabled(), e.getLastRunAt(), e.getLastStatus(), e.getLastError(),
                e.getNextRunAt(), e.getCreatedAt(), e.getUpdatedAt()
        );
    }
}
