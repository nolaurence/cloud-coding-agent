package cn.nolaurence.proxy.agent.persistence.entity;

import io.mybatis.provider.Entity;
import io.mybatis.provider.Style;

@Entity.Table(value = "bot_messages", style = Style.LOWER_UNDERSCORE, autoResultMap = true)
public class BotMessageEntity {
    @Entity.Column(value = "id", id = true)
    private String id;
    @Entity.Column(value = "user_id", updatable = false)
    private String userId;
    @Entity.Column(value = "role", updatable = false)
    private String role;
    @Entity.Column("content")
    private String content;
    @Entity.Column("reasoning")
    private String reasoning;
    @Entity.Column("model_label")
    private String modelLabel;
    @Entity.Column("meta")
    private String meta;
    @Entity.Column(value = "created_at", updatable = false)
    private long createdAt;

    public BotMessageEntity() {
    }

    public String getId() { return id; }
    public void setId(String id) { this.id = id; }
    public String getUserId() { return userId; }
    public void setUserId(String userId) { this.userId = userId; }
    public String getRole() { return role; }
    public void setRole(String role) { this.role = role; }
    public String getContent() { return content; }
    public void setContent(String content) { this.content = content; }
    public String getReasoning() { return reasoning; }
    public void setReasoning(String reasoning) { this.reasoning = reasoning; }
    public String getModelLabel() { return modelLabel; }
    public void setModelLabel(String modelLabel) { this.modelLabel = modelLabel; }
    public String getMeta() { return meta; }
    public void setMeta(String meta) { this.meta = meta; }
    public long getCreatedAt() { return createdAt; }
    public void setCreatedAt(long createdAt) { this.createdAt = createdAt; }
}
