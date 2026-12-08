package cn.nolaurence.proxy.agent.persistence.entity;

import io.mybatis.provider.Entity;
import io.mybatis.provider.Style;

@Entity.Table(value = "html_renders", style = Style.LOWER_UNDERSCORE, autoResultMap = true)
public class HtmlRenderEntity {
    @Entity.Column(value = "thread_id", id = true)
    private String threadId;
    @Entity.Column(value = "render_id", id = true)
    private String renderId;
    @Entity.Column("html")
    private String html;
    @Entity.Column("created_at")
    private long createdAt;

    public HtmlRenderEntity() {
    }

    public HtmlRenderEntity(String threadId, String renderId, String html, long createdAt) {
        this.threadId = threadId;
        this.renderId = renderId;
        this.html = html;
        this.createdAt = createdAt;
    }

    public String getThreadId() { return threadId; }
    public void setThreadId(String threadId) { this.threadId = threadId; }
    public String getRenderId() { return renderId; }
    public void setRenderId(String renderId) { this.renderId = renderId; }
    public String getHtml() { return html; }
    public void setHtml(String html) { this.html = html; }
    public long getCreatedAt() { return createdAt; }
    public void setCreatedAt(long createdAt) { this.createdAt = createdAt; }
}
