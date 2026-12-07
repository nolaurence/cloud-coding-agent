package cn.nolaurence.proxy.agent.persistence.entity;

public class BotMessageEntity {
    private String id;
    private String userId;
    private String role;
    private String content;
    private String reasoning;
    private String modelLabel;
    private String meta;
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
