package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.entity.RegistrationSettingsEntity;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface RegistrationSettingsMapper {
    RegistrationSettingsEntity selectById(@Param("id") int id);
    int upsert(RegistrationSettingsEntity entity);
}
