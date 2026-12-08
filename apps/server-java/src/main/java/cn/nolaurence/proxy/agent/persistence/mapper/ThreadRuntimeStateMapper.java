package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.base.AppBaseMapper;
import cn.nolaurence.proxy.agent.persistence.entity.ThreadRuntimeStateEntity;
import org.apache.ibatis.annotations.Mapper;

@Mapper
public interface ThreadRuntimeStateMapper extends AppBaseMapper<ThreadRuntimeStateEntity, String> {

    default ThreadRuntimeStateEntity selectByThreadId(String threadId) {
        return selectByPrimaryKey(threadId).orElse(null);
    }

    default int deleteByThreadId(String threadId) {
        return deleteByPrimaryKey(threadId);
    }
}
