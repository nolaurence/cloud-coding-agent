package cn.nolaurence.proxy.agent.persistence.entity;

public class BotConversationEntity {
    private String userId;
    private String summary;
    private long compactedCount;
    private Long lastCompactedAt;
    private String modelProviderId;
    private String modelId;
    private long updatedAt;

    public BotConversationEntity() {
    }

    public String getUserId() { return userId; }
    public void setUserId(String userId) { this.userId = userId; }
    public String getSummary() { return summary; }
    public void setSummary(String summary) { this.summary = summary; }
    public long getCompactedCount() { return compactedCount; }
    public void setCompactedCount(long compactedCount) { this.compactedCount = compactedCount; }
    public Long getLastCompactedAt() { return lastCompactedAt; }
    public void setLastCompactedAt(Long lastCompactedAt) { this.lastCompactedAt = lastCompactedAt; }
    public String getModelProviderId() { return modelProviderId; }
    public void setModelProviderId(String modelProviderId) { this.modelProviderId = modelProviderId; }
    public String getModelId() { return modelId; }
    public void setModelId(String modelId) { this.modelId = modelId; }
    public long getUpdatedAt() { return updatedAt; }
    public void setUpdatedAt(long updatedAt) { this.updatedAt = updatedAt; }
}
