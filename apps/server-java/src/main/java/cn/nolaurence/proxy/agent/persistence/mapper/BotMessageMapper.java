package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.entity.BotMessageEntity;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.util.List;

@Mapper
public interface BotMessageMapper {
    List<BotMessageEntity> selectByUserId(@Param("userId") String userId);
    List<BotMessageEntity> selectByUserIdAfter(@Param("userId") String userId, @Param("afterMs") long afterMs);
    List<BotMessageEntity> selectExpiredByUserId(@Param("userId") String userId, @Param("cutoffMs") long cutoffMs);
    List<String> selectUsersWithExpiredMessages(@Param("cutoffMs") long cutoffMs);
    int upsert(BotMessageEntity entity);
    int deleteByUserId(@Param("userId") String userId);
    int deleteByIds(@Param("ids") List<String> ids);
}
