package cn.nolaurence.proxy.agent.persistence.entity;

import io.mybatis.provider.Entity;
import io.mybatis.provider.Style;

@Entity.Table(value = "thread_events", style = Style.LOWER_UNDERSCORE, autoResultMap = true)
public class ThreadEventEntity {
    @Entity.Column(value = "thread_id", id = true)
    private String threadId;
    @Entity.Column(value = "event_id", id = true)
    private String eventId;
    @Entity.Column("sequence_number")
    private long sequenceNumber;
    @Entity.Column("event_type")
    private String eventType;
    @Entity.Column("occurred_at")
    private String occurredAt;
    @Entity.Column("data")
    private String data;

    public ThreadEventEntity() {
    }

    public ThreadEventEntity(String threadId, String eventId, long sequenceNumber, String eventType, String occurredAt, String data) {
        this.threadId = threadId;
        this.eventId = eventId;
        this.sequenceNumber = sequenceNumber;
        this.eventType = eventType;
        this.occurredAt = occurredAt;
        this.data = data;
    }

    public String getThreadId() { return threadId; }
    public void setThreadId(String threadId) { this.threadId = threadId; }
    public String getEventId() { return eventId; }
    public void setEventId(String eventId) { this.eventId = eventId; }
    public long getSequenceNumber() { return sequenceNumber; }
    public void setSequenceNumber(long sequenceNumber) { this.sequenceNumber = sequenceNumber; }
    public String getEventType() { return eventType; }
    public void setEventType(String eventType) { this.eventType = eventType; }
    public String getOccurredAt() { return occurredAt; }
    public void setOccurredAt(String occurredAt) { this.occurredAt = occurredAt; }
    public String getData() { return data; }
    public void setData(String data) { this.data = data; }
}
