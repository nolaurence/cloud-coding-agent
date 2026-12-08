package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.base.AppBaseMapper;
import cn.nolaurence.proxy.agent.persistence.entity.BotMemoryEpisodeEntity;
import org.apache.ibatis.annotations.Mapper;

import java.util.List;

@Mapper
public interface BotMemoryEpisodeMapper extends AppBaseMapper<BotMemoryEpisodeEntity, String> {

    default List<BotMemoryEpisodeEntity> selectByUserId(String userId) {
        return wrapper()
                .eq(BotMemoryEpisodeEntity::getUserId, userId)
                .orderByDesc(BotMemoryEpisodeEntity::getPeriodEnd, BotMemoryEpisodeEntity::getCreatedAt)
                .list();
    }

    default BotMemoryEpisodeEntity selectById(String id) {
        return selectByPrimaryKey(id).orElse(null);
    }

    default int deleteById(String id) {
        return deleteByPrimaryKey(id);
    }

    default int deleteByUserId(String userId) {
        return wrapper()
                .eq(BotMemoryEpisodeEntity::getUserId, userId)
                .delete();
    }
}
