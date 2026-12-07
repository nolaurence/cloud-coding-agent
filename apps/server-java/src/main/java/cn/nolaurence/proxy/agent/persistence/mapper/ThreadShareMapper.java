package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.entity.ThreadShareEntity;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.util.List;

@Mapper
public interface ThreadShareMapper {
    List<ThreadShareEntity> selectAll();
    ThreadShareEntity selectByThreadId(@Param("threadId") String threadId);
    int upsert(ThreadShareEntity entity);
    int deleteByThreadId(@Param("threadId") String threadId);
}
