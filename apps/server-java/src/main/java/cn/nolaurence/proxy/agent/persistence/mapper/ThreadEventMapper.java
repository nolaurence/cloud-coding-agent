package cn.nolaurence.proxy.agent.persistence.mapper;

import cn.nolaurence.proxy.agent.persistence.base.AppBaseMapper;
import cn.nolaurence.proxy.agent.persistence.entity.ThreadEventEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.util.List;

@Mapper
public interface ThreadEventMapper extends AppBaseMapper<ThreadEventEntity, String> {

    default List<ThreadEventEntity> selectByThreadId(String threadId) {
        return wrapper()
                .eq(ThreadEventEntity::getThreadId, threadId)
                .orderByAsc(ThreadEventEntity::getSequenceNumber)
                .list();
    }

    @Insert("""
            <script>
            INSERT IGNORE INTO thread_events (thread_id, event_id, sequence_number, event_type, occurred_at, data)
            VALUES
            <foreach collection="events" item="ev" separator=",">
                (#{ev.threadId}, #{ev.eventId}, #{ev.sequenceNumber}, #{ev.eventType}, #{ev.occurredAt}, #{ev.data})
            </foreach>
            </script>
            """)
    int insertIgnoreBatch(@Param("events") List<ThreadEventEntity> events);

    default int deleteByThreadId(String threadId) {
        return wrapper()
                .eq(ThreadEventEntity::getThreadId, threadId)
                .delete();
    }

    @Insert("""
            INSERT IGNORE INTO thread_events (thread_id, event_id, sequence_number, event_type, occurred_at, data)
            SELECT #{destId}, event_id, sequence_number, event_type, occurred_at, data
            FROM thread_events
            WHERE thread_id = #{sourceId}
            ORDER BY sequence_number ASC
            """)
    int copyEvents(@Param("sourceId") String sourceId, @Param("destId") String destId);
}
