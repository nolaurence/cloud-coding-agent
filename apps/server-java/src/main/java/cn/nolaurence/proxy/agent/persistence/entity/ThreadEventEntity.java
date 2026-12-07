package cn.nolaurence.proxy.agent.persistence.entity;

public class ThreadEventEntity {
    private String threadId;
    private String eventId;
    private long sequenceNumber;
    private String eventType;
    private String occurredAt;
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
