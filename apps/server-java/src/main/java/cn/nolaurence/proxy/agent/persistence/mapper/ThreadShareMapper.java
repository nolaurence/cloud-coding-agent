package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.base.AppBaseMapper;
import cn.nolaurence.proxy.agent.persistence.entity.ThreadShareEntity;
import org.apache.ibatis.annotations.Mapper;

import java.util.List;

@Mapper
public interface ThreadShareMapper extends AppBaseMapper<ThreadShareEntity, String> {

    default List<ThreadShareEntity> selectAll() {
        return wrapper().list();
    }

    default ThreadShareEntity selectByThreadId(String threadId) {
        return selectByPrimaryKey(threadId).orElse(null);
    }

    default int deleteByThreadId(String threadId) {
        return deleteByPrimaryKey(threadId);
    }
}
