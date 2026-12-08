package cn.nolaurence.proxy.agent.persistence.entity;

public class BotMemoryEntity {
    private String id;
    private String userId;
    private String category;
    private String scopeProjectId;
    private String content;
    private String tags;
    private String source;
    private int importance = 3;
    private boolean pinned;
    private String status = "active";
    private String supersededBy;
    private Long expiresAt;
    private long accessCount;
    private Long lastAccessedAt;
    private long createdAt;
    private long updatedAt;

    public BotMemoryEntity() {
    }

    public String getId() { return id; }
    public void setId(String id) { this.id = id; }
    public String getUserId() { return userId; }
    public void setUserId(String userId) { this.userId = userId; }
    public String getCategory() { return category; }
    public void setCategory(String category) { this.category = category; }
    public String getScopeProjectId() { return scopeProjectId; }
    public void setScopeProjectId(String scopeProjectId) { this.scopeProjectId = scopeProjectId; }
    public String getContent() { return content; }
    public void setContent(String content) { this.content = content; }
    public String getTags() { return tags; }
    public void setTags(String tags) { this.tags = tags; }
    public String getSource() { return source; }
    public void setSource(String source) { this.source = source; }
    public int getImportance() { return importance; }
    public void setImportance(int importance) { this.importance = importance; }
    public boolean isPinned() { return pinned; }
    public void setPinned(boolean pinned) { this.pinned = pinned; }
    public String getStatus() { return status; }
    public void setStatus(String status) { this.status = status; }
    public String getSupersededBy() { return supersededBy; }
    public void setSupersededBy(String supersededBy) { this.supersededBy = supersededBy; }
    public Long getExpiresAt() { return expiresAt; }
    public void setExpiresAt(Long expiresAt) { this.expiresAt = expiresAt; }
    public long getAccessCount() { return accessCount; }
    public void setAccessCount(long accessCount) { this.accessCount = accessCount; }
    public Long getLastAccessedAt() { return lastAccessedAt; }
    public void setLastAccessedAt(Long lastAccessedAt) { this.lastAccessedAt = lastAccessedAt; }
    public long getCreatedAt() { return createdAt; }
    public void setCreatedAt(long createdAt) { this.createdAt = createdAt; }
    public long getUpdatedAt() { return updatedAt; }
    public void setUpdatedAt(long updatedAt) { this.updatedAt = updatedAt; }
}
