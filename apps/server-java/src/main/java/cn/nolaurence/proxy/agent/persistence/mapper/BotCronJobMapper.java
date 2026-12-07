package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.entity.BotCronJobEntity;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.util.List;

@Mapper
public interface BotCronJobMapper {
    List<BotCronJobEntity> selectByUserId(@Param("userId") String userId);
    BotCronJobEntity selectById(@Param("id") String id);
    List<BotCronJobEntity> selectDueJobs(@Param("now") long now);
    int upsert(BotCronJobEntity entity);
    int deleteById(@Param("id") String id);
}
