package cn.nolaurence.proxy.agent.persistence.typehandler;

import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import org.apache.ibatis.type.MappedTypes;

@MappedTypes(WorkspaceModels.ThreadShareRecord.class)
public class ThreadShareRecordTypeHandler extends JacksonJsonTypeHandler<WorkspaceModels.ThreadShareRecord> {
    public ThreadShareRecordTypeHandler() {
        super(WorkspaceModels.ThreadShareRecord.class);
    }
}
