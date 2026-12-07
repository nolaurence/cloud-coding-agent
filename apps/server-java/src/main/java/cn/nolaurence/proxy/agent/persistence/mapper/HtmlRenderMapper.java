package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.entity.HtmlRenderEntity;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface HtmlRenderMapper {
    HtmlRenderEntity selectById(@Param("threadId") String threadId, @Param("renderId") String renderId);
    int countById(@Param("threadId") String threadId, @Param("renderId") String renderId);
    int upsert(HtmlRenderEntity entity);
    int deleteByThreadId(@Param("threadId") String threadId);
}
