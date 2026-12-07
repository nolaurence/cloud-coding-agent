package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.entity.ThreadEntity;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.util.List;

@Mapper
public interface ThreadMapper {
    List<ThreadEntity> selectAll();
    ThreadEntity selectById(@Param("id") String id);
    int upsert(ThreadEntity entity);
    int deleteById(@Param("id") String id);
}
