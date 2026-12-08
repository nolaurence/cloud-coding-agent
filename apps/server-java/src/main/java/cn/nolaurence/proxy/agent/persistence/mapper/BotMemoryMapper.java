package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.base.AppBaseMapper;
import cn.nolaurence.proxy.agent.persistence.entity.BotMemoryEntity;
import org.apache.ibatis.annotations.Mapper;

import java.util.List;

@Mapper
public interface BotMemoryMapper extends AppBaseMapper<BotMemoryEntity, String> {

    default List<BotMemoryEntity> selectByUserId(String userId) {
        return wrapper()
                .eq(BotMemoryEntity::getUserId, userId)
                .orderByDesc(BotMemoryEntity::isPinned, BotMemoryEntity::getImportance, BotMemoryEntity::getUpdatedAt)
                .list();
    }

    default List<BotMemoryEntity> selectByUserIdAndStatus(String userId, String status) {
        return wrapper()
                .eq(BotMemoryEntity::getUserId, userId)
                .eq(BotMemoryEntity::getStatus, status)
                .orderByDesc(BotMemoryEntity::isPinned, BotMemoryEntity::getImportance, BotMemoryEntity::getUpdatedAt)
                .list();
    }

    default BotMemoryEntity selectById(String id) {
        return selectByPrimaryKey(id).orElse(null);
    }

    default int incrementAccessCount(String userId, List<String> ids, long now) {
        if (ids == null || ids.isEmpty()) {
            return 0;
        }
        return wrapper()
                .set("access_count = access_count + 1")
                .set(BotMemoryEntity::getLastAccessedAt, now)
                .eq(BotMemoryEntity::getUserId, userId)
                .in(BotMemoryEntity::getId, ids)
                .update();
    }

    default int deleteById(String id) {
        return deleteByPrimaryKey(id);
    }

    default int deleteByUserId(String userId) {
        return wrapper()
                .eq(BotMemoryEntity::getUserId, userId)
                .delete();
    }
}
