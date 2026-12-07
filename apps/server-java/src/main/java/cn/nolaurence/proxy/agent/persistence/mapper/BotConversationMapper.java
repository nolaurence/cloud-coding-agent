package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.entity.BotConversationEntity;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.util.List;

@Mapper
public interface BotConversationMapper {
    List<BotConversationEntity> selectAll();
    BotConversationEntity selectByUserId(@Param("userId") String userId);
    int upsert(BotConversationEntity entity);
}
