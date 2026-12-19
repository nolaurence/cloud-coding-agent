package cn.nolaurence.proxy.agent.persistence.entity;

import io.mybatis.provider.Entity;
import io.mybatis.provider.Style;

@Entity.Table(value = "qq_bot_threads", style = Style.LOWER_UNDERSCORE, autoResultMap = true)
public class QqBotThreadEntity {

    @Entity.Column(value = "id", id = true)
    private String id;
    @Entity.Column("connector_id")
    private String connectorId;
    @Entity.Column("connector_name")
    private String connectorName;
    @Entity.Column("chat_kind")
    private String chatKind;
    @Entity.Column("peer_id")
    private String peerId;
    @Entity.Column("title")
    private String title;
    @Entity.Column("owner_id")
    private String ownerId;
    @Entity.Column("last_sender_id")
    private String lastSenderId;
    @Entity.Column("last_message_preview")
    private String lastMessagePreview;
    @Entity.Column("message_count")
    private long messageCount;
    @Entity.Column(value = "created_at", updatable = false)
    private long createdAt;
    @Entity.Column("updated_at")
    private long updatedAt;

    public QqBotThreadEntity() {
    }

    public String getId() { return id; }
    public void setId(String id) { this.id = id; }
    public String getConnectorId() { return connectorId; }
    public void setConnectorId(String connectorId) { this.connectorId = connectorId; }
    public String getConnectorName() { return connectorName; }
    public void setConnectorName(String connectorName) { this.connectorName = connectorName; }
    public String getChatKind() { return chatKind; }
    public void setChatKind(String chatKind) { this.chatKind = chatKind; }
    public String getPeerId() { return peerId; }
    public void setPeerId(String peerId) { this.peerId = peerId; }
    public String getTitle() { return title; }
    public void setTitle(String title) { this.title = title; }
    public String getOwnerId() { return ownerId; }
    public void setOwnerId(String ownerId) { this.ownerId = ownerId; }
    public String getLastSenderId() { return lastSenderId; }
    public void setLastSenderId(String lastSenderId) { this.lastSenderId = lastSenderId; }
    public String getLastMessagePreview() { return lastMessagePreview; }
    public void setLastMessagePreview(String lastMessagePreview) { this.lastMessagePreview = lastMessagePreview; }
    public long getMessageCount() { return messageCount; }
    public void setMessageCount(long messageCount) { this.messageCount = messageCount; }
    public long getCreatedAt() { return createdAt; }
    public void setCreatedAt(long createdAt) { this.createdAt = createdAt; }
    public long getUpdatedAt() { return updatedAt; }
    public void setUpdatedAt(long updatedAt) { this.updatedAt = updatedAt; }
}
