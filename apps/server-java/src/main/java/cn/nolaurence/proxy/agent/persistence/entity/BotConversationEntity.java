package cn.nolaurence.proxy.agent.persistence.entity;

import io.mybatis.provider.Entity;
import io.mybatis.provider.Style;

@Entity.Table(value = "bot_conversations", style = Style.LOWER_UNDERSCORE, autoResultMap = true)
public class BotConversationEntity {
    @Entity.Column(value = "user_id", id = true)
    private String userId;
    @Entity.Column("summary")
    private String summary;
    @Entity.Column("compacted_count")
    private long compactedCount;
    @Entity.Column("last_compacted_at")
    private Long lastCompactedAt;
    @Entity.Column("compacted_until_at")
    private Long compactedUntilAt;
    @Entity.Column("model_provider_id")
    private String modelProviderId;
    @Entity.Column("model_id")
    private String modelId;
    @Entity.Column("auto_extract")
    private boolean autoExtract = true;
    @Entity.Column("last_extracted_msg_at")
    private Long lastExtractedMsgAt;
    @Entity.Column("persona")
    private String persona;
    @Entity.Column("updated_at")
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
    public Long getCompactedUntilAt() { return compactedUntilAt; }
    public void setCompactedUntilAt(Long compactedUntilAt) { this.compactedUntilAt = compactedUntilAt; }
    public String getModelProviderId() { return modelProviderId; }
    public void setModelProviderId(String modelProviderId) { this.modelProviderId = modelProviderId; }
    public String getModelId() { return modelId; }
    public void setModelId(String modelId) { this.modelId = modelId; }
    public boolean isAutoExtract() { return autoExtract; }
    public void setAutoExtract(boolean autoExtract) { this.autoExtract = autoExtract; }
    public Long getLastExtractedMsgAt() { return lastExtractedMsgAt; }
    public void setLastExtractedMsgAt(Long lastExtractedMsgAt) { this.lastExtractedMsgAt = lastExtractedMsgAt; }
    public String getPersona() { return persona; }
    public void setPersona(String persona) { this.persona = persona; }
    public long getUpdatedAt() { return updatedAt; }
    public void setUpdatedAt(long updatedAt) { this.updatedAt = updatedAt; }
}
