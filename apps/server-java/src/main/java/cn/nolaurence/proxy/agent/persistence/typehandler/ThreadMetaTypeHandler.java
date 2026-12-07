package cn.nolaurence.proxy.agent.persistence.typehandler;

import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import org.apache.ibatis.type.MappedTypes;

@MappedTypes(WorkspaceModels.ThreadMeta.class)
public class ThreadMetaTypeHandler extends JacksonJsonTypeHandler<WorkspaceModels.ThreadMeta> {
    public ThreadMetaTypeHandler() {
        super(WorkspaceModels.ThreadMeta.class);
    }
}
