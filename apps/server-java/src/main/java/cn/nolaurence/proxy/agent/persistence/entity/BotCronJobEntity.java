package cn.nolaurence.proxy.agent.persistence.entity;

import io.mybatis.provider.Entity;
import io.mybatis.provider.Style;

@Entity.Table(value = "bot_cron_jobs", style = Style.LOWER_UNDERSCORE, autoResultMap = true)
public class BotCronJobEntity {
    @Entity.Column(value = "id", id = true)
    private String id;
    @Entity.Column(value = "user_id", updatable = false)
    private String userId;
    @Entity.Column("name")
    private String name;
    @Entity.Column("cron_expr")
    private String cronExpr;
    @Entity.Column("prompt")
    private String prompt;
    @Entity.Column("enabled")
    private boolean enabled;
    @Entity.Column("last_run_at")
    private Long lastRunAt;
    @Entity.Column("last_status")
    private String lastStatus;
    @Entity.Column("last_error")
    private String lastError;
    @Entity.Column("next_run_at")
    private Long nextRunAt;
    @Entity.Column(value = "created_at", updatable = false)
    private long createdAt;
    @Entity.Column("updated_at")
    private long updatedAt;

    public BotCronJobEntity() {
    }

    public String getId() { return id; }
    public void setId(String id) { this.id = id; }
    public String getUserId() { return userId; }
    public void setUserId(String userId) { this.userId = userId; }
    public String getName() { return name; }
    public void setName(String name) { this.name = name; }
    public String getCronExpr() { return cronExpr; }
    public void setCronExpr(String cronExpr) { this.cronExpr = cronExpr; }
    public String getPrompt() { return prompt; }
    public void setPrompt(String prompt) { this.prompt = prompt; }
    public boolean isEnabled() { return enabled; }
    public void setEnabled(boolean enabled) { this.enabled = enabled; }
    public Long getLastRunAt() { return lastRunAt; }
    public void setLastRunAt(Long lastRunAt) { this.lastRunAt = lastRunAt; }
    public String getLastStatus() { return lastStatus; }
    public void setLastStatus(String lastStatus) { this.lastStatus = lastStatus; }
    public String getLastError() { return lastError; }
    public void setLastError(String lastError) { this.lastError = lastError; }
    public Long getNextRunAt() { return nextRunAt; }
    public void setNextRunAt(Long nextRunAt) { this.nextRunAt = nextRunAt; }
    public long getCreatedAt() { return createdAt; }
    public void setCreatedAt(long createdAt) { this.createdAt = createdAt; }
    public long getUpdatedAt() { return updatedAt; }
    public void setUpdatedAt(long updatedAt) { this.updatedAt = updatedAt; }
}
