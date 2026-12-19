package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.base.AppBaseMapper;
import cn.nolaurence.proxy.agent.persistence.entity.QqBotThreadEntity;
import org.apache.ibatis.annotations.Mapper;

import java.util.List;

@Mapper
public interface QqBotThreadMapper extends AppBaseMapper<QqBotThreadEntity, String> {

    default List<QqBotThreadEntity> selectAllOrdered() {
        return wrapper()
                .orderByDesc(QqBotThreadEntity::getUpdatedAt, QqBotThreadEntity::getId)
                .list();
    }

    default QqBotThreadEntity selectById(String id) {
        return selectByPrimaryKey(id).orElse(null);
    }

    default QqBotThreadEntity selectByConnectorAndPeer(String connectorId, String chatKind, String peerId) {
        List<QqBotThreadEntity> rows = wrapper()
                .eq(QqBotThreadEntity::getConnectorId, connectorId)
                .eq(QqBotThreadEntity::getChatKind, chatKind)
                .eq(QqBotThreadEntity::getPeerId, peerId)
                .list();
        return rows.isEmpty() ? null : rows.get(0);
    }

    default int deleteById(String id) {
        return deleteByPrimaryKey(id);
    }
}
