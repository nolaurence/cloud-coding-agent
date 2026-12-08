package cn.nolaurence.proxy.agent.persistence.entity;

import io.mybatis.provider.Entity;
import io.mybatis.provider.Style;

@Entity.Table(value = "bot_memory_episodes", style = Style.LOWER_UNDERSCORE, autoResultMap = true)
public class BotMemoryEpisodeEntity {
    @Entity.Column(value = "id", id = true)
    private String id;
    @Entity.Column(value = "user_id", updatable = false)
    private String userId;
    @Entity.Column("period_start")
    private long periodStart;
    @Entity.Column("period_end")
    private long periodEnd;
    @Entity.Column("title")
    private String title;
    @Entity.Column("summary")
    private String summary;
    @Entity.Column("message_count")
    private int messageCount;
    @Entity.Column("related_project_ids")
    private String relatedProjectIds;
    @Entity.Column("related_thread_ids")
    private String relatedThreadIds;
    @Entity.Column(value = "created_at", updatable = false)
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
