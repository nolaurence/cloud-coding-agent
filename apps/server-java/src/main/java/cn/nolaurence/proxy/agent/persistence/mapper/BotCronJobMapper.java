package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.base.AppBaseMapper;
import cn.nolaurence.proxy.agent.persistence.entity.BotCronJobEntity;
import org.apache.ibatis.annotations.Mapper;

import java.util.List;

@Mapper
public interface BotCronJobMapper extends AppBaseMapper<BotCronJobEntity, String> {

    default List<BotCronJobEntity> selectByUserId(String userId) {
        return wrapper()
                .eq(BotCronJobEntity::getUserId, userId)
                .orderByAsc(BotCronJobEntity::getCreatedAt)
                .list();
    }

    default BotCronJobEntity selectById(String id) {
        return selectByPrimaryKey(id).orElse(null);
    }

    default List<BotCronJobEntity> selectDueJobs(long now) {
        return wrapper()
                .eq(BotCronJobEntity::isEnabled, true)
                .isNotNull(BotCronJobEntity::getNextRunAt)
                .le(BotCronJobEntity::getNextRunAt, now)
                .orderByAsc(BotCronJobEntity::getNextRunAt)
                .list();
    }

    default int deleteById(String id) {
        return deleteByPrimaryKey(id);
    }
}
