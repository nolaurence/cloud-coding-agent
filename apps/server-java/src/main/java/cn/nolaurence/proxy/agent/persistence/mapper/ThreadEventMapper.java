package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.entity.ThreadEventEntity;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.util.List;

@Mapper
public interface ThreadEventMapper {
    List<ThreadEventEntity> selectByThreadId(@Param("threadId") String threadId);
    int insertIgnoreBatch(@Param("events") List<ThreadEventEntity> events);
    int deleteByThreadId(@Param("threadId") String threadId);
    int copyEvents(@Param("sourceId") String sourceId, @Param("destId") String destId);
}
