package cn.nolaurence.proxy.agent.persistence.entity;

import io.mybatis.provider.Entity;
import io.mybatis.provider.Style;

@Entity.Table(value = "bot_memories", style = Style.LOWER_UNDERSCORE, autoResultMap = true)
public class BotMemoryEntity {
    @Entity.Column(value = "id", id = true)
    private String id;
    @Entity.Column(value = "user_id", updatable = false)
    private String userId;
    @Entity.Column("category")
    private String category;
    @Entity.Column("scope_project_id")
    private String scopeProjectId;
    @Entity.Column("content")
    private String content;
    @Entity.Column("tags")
    private String tags;
    @Entity.Column("source")
    private String source;
    @Entity.Column("importance")
    private int importance = 3;
    @Entity.Column("pinned")
    private boolean pinned;
    @Entity.Column("status")
    private String status = "active";
    @Entity.Column("superseded_by")
    private String supersededBy;
    @Entity.Column("expires_at")
    private Long expiresAt;
    @Entity.Column("access_count")
    private long accessCount;
    @Entity.Column("last_accessed_at")
    private Long lastAccessedAt;
    @Entity.Column(value = "created_at", updatable = false)
    private long createdAt;
    @Entity.Column("updated_at")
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
