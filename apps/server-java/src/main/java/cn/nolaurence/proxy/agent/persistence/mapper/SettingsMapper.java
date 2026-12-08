package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.base.AppBaseMapper;
import cn.nolaurence.proxy.agent.persistence.entity.SettingsEntity;
import org.apache.ibatis.annotations.Mapper;

@Mapper
public interface SettingsMapper extends AppBaseMapper<SettingsEntity, Integer> {

    default SettingsEntity selectById(int id) {
        return selectByPrimaryKey(id).orElse(null);
    }
}
