package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.entity.BotMemoryEntity;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.util.List;

@Mapper
public interface BotMemoryMapper {
    List<BotMemoryEntity> selectByUserId(@Param("userId") String userId);
    List<BotMemoryEntity> selectByUserIdAndStatus(@Param("userId") String userId, @Param("status") String status);
    BotMemoryEntity selectById(@Param("id") String id);
    int upsert(BotMemoryEntity entity);
    int incrementAccessCount(@Param("userId") String userId, @Param("ids") List<String> ids, @Param("now") long now);
    int deleteById(@Param("id") String id);
    int deleteByUserId(@Param("userId") String userId);
}
