package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.base.AppBaseMapper;
import cn.nolaurence.proxy.agent.persistence.entity.HtmlRenderEntity;
import org.apache.ibatis.annotations.Mapper;

@Mapper
public interface HtmlRenderMapper extends AppBaseMapper<HtmlRenderEntity, String> {

    default HtmlRenderEntity selectById(String threadId, String renderId) {
        return wrapper()
                .eq(HtmlRenderEntity::getThreadId, threadId)
                .eq(HtmlRenderEntity::getRenderId, renderId)
                .one()
                .orElse(null);
    }

    default int countById(String threadId, String renderId) {
        return (int) wrapper()
                .eq(HtmlRenderEntity::getThreadId, threadId)
                .eq(HtmlRenderEntity::getRenderId, renderId)
                .count();
    }

    default int deleteByThreadId(String threadId) {
        return wrapper()
                .eq(HtmlRenderEntity::getThreadId, threadId)
                .delete();
    }
}
