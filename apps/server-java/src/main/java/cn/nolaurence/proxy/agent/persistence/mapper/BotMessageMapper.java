package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.base.AppBaseMapper;
import cn.nolaurence.proxy.agent.persistence.entity.BotMessageEntity;
import org.apache.ibatis.annotations.Mapper;

import java.util.List;

@Mapper
public interface BotMessageMapper extends AppBaseMapper<BotMessageEntity, String> {

    default List<BotMessageEntity> selectByUserId(String userId) {
        return wrapper()
                .eq(BotMessageEntity::getUserId, userId)
                .orderByAsc(BotMessageEntity::getCreatedAt, BotMessageEntity::getId)
                .list();
    }

    default List<BotMessageEntity> selectByUserIdAfter(String userId, long afterMs) {
        return wrapper()
                .eq(BotMessageEntity::getUserId, userId)
                .gt(BotMessageEntity::getCreatedAt, afterMs)
                .orderByAsc(BotMessageEntity::getCreatedAt, BotMessageEntity::getId)
                .list();
    }

    default List<BotMessageEntity> selectExpiredByUserId(String userId, long cutoffMs) {
        return wrapper()
                .eq(BotMessageEntity::getUserId, userId)
                .le(BotMessageEntity::getCreatedAt, cutoffMs)
                .orderByAsc(BotMessageEntity::getCreatedAt, BotMessageEntity::getId)
                .list();
    }

    default List<BotMessageEntity> selectUncompactedExpiredByUserId(String userId, long afterMs, long cutoffMs) {
        return wrapper()
                .eq(BotMessageEntity::getUserId, userId)
                .gt(BotMessageEntity::getCreatedAt, afterMs)
                .le(BotMessageEntity::getCreatedAt, cutoffMs)
                .orderByAsc(BotMessageEntity::getCreatedAt, BotMessageEntity::getId)
                .list();
    }

    default List<String> selectUsersWithExpiredMessages(long cutoffMs) {
        return wrapper()
                .distinct()
                .select(BotMessageEntity::getUserId)
                .le(BotMessageEntity::getCreatedAt, cutoffMs)
                .list()
                .stream()
                .map(BotMessageEntity::getUserId)
                .toList();
    }

    default int deleteByUserId(String userId) {
        return wrapper()
                .eq(BotMessageEntity::getUserId, userId)
                .delete();
    }

    default int deleteByIds(List<String> ids) {
        if (ids == null || ids.isEmpty()) {
            return 0;
        }
        return deleteByFieldList(BotMessageEntity::getId, ids);
    }
}
