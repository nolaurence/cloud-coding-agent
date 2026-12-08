package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.entity.BotMemoryEpisodeEntity;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.util.List;

@Mapper
public interface BotMemoryEpisodeMapper {
    List<BotMemoryEpisodeEntity> selectByUserId(@Param("userId") String userId);
    BotMemoryEpisodeEntity selectById(@Param("id") String id);
    int upsert(BotMemoryEpisodeEntity entity);
    int deleteById(@Param("id") String id);
    int deleteByUserId(@Param("userId") String userId);
}
