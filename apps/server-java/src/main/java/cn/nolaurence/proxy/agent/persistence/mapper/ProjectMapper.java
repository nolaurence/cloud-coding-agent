package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.base.AppBaseMapper;
import cn.nolaurence.proxy.agent.persistence.entity.ProjectEntity;
import org.apache.ibatis.annotations.Mapper;

import java.util.List;

@Mapper
public interface ProjectMapper extends AppBaseMapper<ProjectEntity, String> {

    default List<ProjectEntity> selectAll() {
        return wrapper().list();
    }

    default ProjectEntity selectById(String id) {
        return selectByPrimaryKey(id).orElse(null);
    }

    default int deleteById(String id) {
        return deleteByPrimaryKey(id);
    }

    default int migrateNullOwner(String ownerId) {
        return wrapper()
                .set(ProjectEntity::getOwnerId, ownerId)
                .isNull(ProjectEntity::getOwnerId)
                .or()
                .eq(ProjectEntity::getOwnerId, "")
                .update();
    }
}
