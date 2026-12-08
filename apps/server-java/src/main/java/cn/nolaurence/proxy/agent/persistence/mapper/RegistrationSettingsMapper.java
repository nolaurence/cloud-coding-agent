package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.base.AppBaseMapper;
import cn.nolaurence.proxy.agent.persistence.entity.RegistrationSettingsEntity;
import org.apache.ibatis.annotations.Mapper;

@Mapper
public interface RegistrationSettingsMapper extends AppBaseMapper<RegistrationSettingsEntity, Integer> {

    default RegistrationSettingsEntity selectById(int id) {
        return selectByPrimaryKey(id).orElse(null);
    }
}
