package cn.nolaurence.proxy.agent.runtime;

import cn.nolaurence.proxy.agent.persistence.entity.ThreadEventEntity;
import cn.nolaurence.proxy.agent.persistence.mapper.ThreadEventMapper;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 对应 apps/server/src/threadEvents.ts，管理 thread_events 表有序事件持久化与分叉复制。
 */
@Service
public class ThreadEventStoreService {

    private final ThreadEventMapper mapper;
    private final ObjectMapper objectMapper;
    private final Map<String, AtomicLong> sequenceCounters = new ConcurrentHashMap<>();

    public ThreadEventStoreService(ThreadEventMapper mapper, ObjectMapper objectMapper) {
        this.mapper = mapper;
        this.objectMapper = objectMapper;
    }

    public long nextSequence(String threadId) {
        return sequenceCounters.computeIfAbsent(threadId, id -> {
            List<ThreadEventEntity> existing = mapper.selectByThreadId(id);
            long maxSeq = existing.stream().mapToLong(ThreadEventEntity::getSequenceNumber).max().orElse(0L);
            return new AtomicLong(maxSeq);
        }).incrementAndGet();
    }

    @Transactional
    public void appendEvent(String threadId, String eventType, Object eventPayload) {
        appendEvent(threadId, UUID.randomUUID().toString(), eventType, eventPayload);
    }

    @Transactional
    public void appendEvent(String threadId, String eventId, String eventType, Object eventPayload) {
        try {
            String effectiveEventId = (eventId == null || eventId.isBlank()) ? UUID.randomUUID().toString() : eventId;
            String occurredAt = Instant.now().toString();
            long seq = nextSequence(threadId);
            Map<String, Object> envelope = Map.of(
                    "id", effectiveEventId,
                    "type", eventType,
                    "timestamp", occurredAt,
                    "data", eventPayload
            );
            String json = objectMapper.writeValueAsString(envelope);
            mapper.insertIgnoreBatch(List.of(new ThreadEventEntity(threadId, effectiveEventId, seq, eventType, occurredAt, json)));
        } catch (Exception ex) {
            throw new IllegalStateException("持久化会话事件失败: " + ex.getMessage(), ex);
        }
    }

    public List<JsonNode> readEvents(String threadId) {
        List<ThreadEventEntity> rows = mapper.selectByThreadId(threadId);
        List<JsonNode> out = new ArrayList<>(rows.size());
        for (ThreadEventEntity row : rows) {
            try {
                out.add(objectMapper.readTree(row.getData()));
            } catch (Exception ignored) {
                // skip malformed row
            }
        }
        return out;
    }

    @Transactional
    public void copyEvents(String sourceThreadId, String destThreadId) {
        if (sourceThreadId.equals(destThreadId)) {
            throw new IllegalArgumentException("不能分叉到同一会话");
        }
        mapper.copyEvents(sourceThreadId, destThreadId);
        sequenceCounters.remove(destThreadId);
    }

    @Transactional
    public void deleteEvents(String threadId) {
        mapper.deleteByThreadId(threadId);
        sequenceCounters.remove(threadId);
    }
}
