package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.entity.SettingsEntity;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface SettingsMapper {
    SettingsEntity selectById(@Param("id") int id);
    int upsert(SettingsEntity entity);
}
