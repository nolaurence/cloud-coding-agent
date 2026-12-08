package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.base.AppBaseMapper;
import cn.nolaurence.proxy.agent.persistence.entity.UserEntity;
import org.apache.ibatis.annotations.Mapper;

import java.util.List;

@Mapper
public interface UserMapper extends AppBaseMapper<UserEntity, String> {

    default List<UserEntity> selectAll() {
        return wrapper().list();
    }

    default UserEntity selectByUsername(String username) {
        return selectByPrimaryKey(username).orElse(null);
    }
}
