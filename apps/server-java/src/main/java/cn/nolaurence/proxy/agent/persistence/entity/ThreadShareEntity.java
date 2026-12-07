package cn.nolaurence.proxy.agent.persistence.entity;

import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;

public class ThreadShareEntity {
    private String threadId;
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
