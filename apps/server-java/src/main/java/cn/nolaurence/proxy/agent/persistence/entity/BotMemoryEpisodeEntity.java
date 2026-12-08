package cn.nolaurence.proxy.agent.persistence.entity;

public class BotMemoryEpisodeEntity {
    private String id;
    private String userId;
    private long periodStart;
    private long periodEnd;
    private String title;
    private String summary;
    private int messageCount;
    private String relatedProjectIds;
    private String relatedThreadIds;
    private long createdAt;

    public BotMemoryEpisodeEntity() {
    }

    public String getId() { return id; }
    public void setId(String id) { this.id = id; }
    public String getUserId() { return userId; }
    public void setUserId(String userId) { this.userId = userId; }
    public long getPeriodStart() { return periodStart; }
    public void setPeriodStart(long periodStart) { this.periodStart = periodStart; }
    public long getPeriodEnd() { return periodEnd; }
    public void setPeriodEnd(long periodEnd) { this.periodEnd = periodEnd; }
    public String getTitle() { return title; }
    public void setTitle(String title) { this.title = title; }
    public String getSummary() { return summary; }
    public void setSummary(String summary) { this.summary = summary; }
    public int getMessageCount() { return messageCount; }
    public void setMessageCount(int messageCount) { this.messageCount = messageCount; }
    public String getRelatedProjectIds() { return relatedProjectIds; }
    public void setRelatedProjectIds(String relatedProjectIds) { this.relatedProjectIds = relatedProjectIds; }
    public String getRelatedThreadIds() { return relatedThreadIds; }
    public void setRelatedThreadIds(String relatedThreadIds) { this.relatedThreadIds = relatedThreadIds; }
    public long getCreatedAt() { return createdAt; }
    public void setCreatedAt(long createdAt) { this.createdAt = createdAt; }
}
