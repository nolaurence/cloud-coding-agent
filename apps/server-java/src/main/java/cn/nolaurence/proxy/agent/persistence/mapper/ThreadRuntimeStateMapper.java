package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.entity.ThreadRuntimeStateEntity;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface ThreadRuntimeStateMapper {
    ThreadRuntimeStateEntity selectByThreadId(@Param("threadId") String threadId);
    int upsert(ThreadRuntimeStateEntity entity);
    int deleteByThreadId(@Param("threadId") String threadId);
}
