package cn.nolaurence.proxy.agent.persistence.entity;

import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;

public class ThreadEntity {
    private String id;
    private WorkspaceModels.ThreadMeta data;

    public ThreadEntity() {
    }

    public ThreadEntity(String id, WorkspaceModels.ThreadMeta data) {
        this.id = id;
        this.data = data;
    }

    public String getId() { return id; }
    public void setId(String id) { this.id = id; }
    public WorkspaceModels.ThreadMeta getData() { return data; }
    public void setData(WorkspaceModels.ThreadMeta data) { this.data = data; }
}
