package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.base.AppBaseMapper;
import cn.nolaurence.proxy.agent.persistence.entity.BotConversationEntity;
import org.apache.ibatis.annotations.Mapper;

import java.util.List;

@Mapper
public interface BotConversationMapper extends AppBaseMapper<BotConversationEntity, String> {

    default List<BotConversationEntity> selectAll() {
        return wrapper().list();
    }

    default BotConversationEntity selectByUserId(String userId) {
        return selectByPrimaryKey(userId).orElse(null);
    }
}
