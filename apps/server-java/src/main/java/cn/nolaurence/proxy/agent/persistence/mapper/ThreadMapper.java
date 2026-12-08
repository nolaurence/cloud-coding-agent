package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.base.AppBaseMapper;
import cn.nolaurence.proxy.agent.persistence.entity.ThreadEntity;
import org.apache.ibatis.annotations.Mapper;

import java.util.List;

@Mapper
public interface ThreadMapper extends AppBaseMapper<ThreadEntity, String> {

    default List<ThreadEntity> selectAll() {
        return wrapper().list();
    }

    default ThreadEntity selectById(String id) {
        return selectByPrimaryKey(id).orElse(null);
    }

    default int deleteById(String id) {
        return deleteByPrimaryKey(id);
    }
}
