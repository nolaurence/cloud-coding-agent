package cn.nolaurence.proxy.agent.persistence.entity;

import cn.nolaurence.proxy.agent.persistence.typehandler.ThreadShareRecordTypeHandler;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import io.mybatis.provider.Entity;
import io.mybatis.provider.Style;

@Entity.Table(value = "thread_shares", style = Style.LOWER_UNDERSCORE, autoResultMap = true)
public class ThreadShareEntity {
    @Entity.Column(value = "thread_id", id = true)
    private String threadId;
    @Entity.Column(value = "data", typeHandler = ThreadShareRecordTypeHandler.class)
    private WorkspaceModels.ThreadShareRecord data;

    public ThreadShareEntity() {
    }

    public ThreadShareEntity(String threadId, WorkspaceModels.ThreadShareRecord data) {
        this.threadId = threadId;
        this.data = data;
    }

    public String getThreadId() { return threadId; }
    public void setThreadId(String threadId) { this.threadId = threadId; }
    public WorkspaceModels.ThreadShareRecord getData() { return data; }
    public void setData(WorkspaceModels.ThreadShareRecord data) { this.data = data; }
}
