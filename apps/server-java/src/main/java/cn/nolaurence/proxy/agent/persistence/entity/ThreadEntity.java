package cn.nolaurence.proxy.agent.persistence.entity;

import cn.nolaurence.proxy.agent.persistence.typehandler.ThreadMetaTypeHandler;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import io.mybatis.provider.Entity;
import io.mybatis.provider.Style;

@Entity.Table(value = "threads", style = Style.LOWER_UNDERSCORE, autoResultMap = true)
public class ThreadEntity {
    @Entity.Column(value = "id", id = true)
    private String id;
    @Entity.Column(value = "data", typeHandler = ThreadMetaTypeHandler.class)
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
