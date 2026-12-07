package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.entity.ProjectEntity;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.util.List;

@Mapper
public interface ProjectMapper {
    List<ProjectEntity> selectAll();
    ProjectEntity selectById(@Param("id") String id);
    int upsert(ProjectEntity project);
    int deleteById(@Param("id") String id);
    int migrateNullOwner(@Param("ownerId") String ownerId);
}
