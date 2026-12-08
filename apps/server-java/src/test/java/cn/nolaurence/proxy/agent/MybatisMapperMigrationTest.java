package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.persistence.entity.BotCronJobEntity;
import cn.nolaurence.proxy.agent.persistence.entity.BotMessageEntity;
import cn.nolaurence.proxy.agent.persistence.entity.HtmlRenderEntity;
import cn.nolaurence.proxy.agent.persistence.entity.ProjectEntity;
import cn.nolaurence.proxy.agent.persistence.entity.ThreadEventEntity;
import cn.nolaurence.proxy.agent.persistence.entity.ThreadRuntimeStateEntity;
import cn.nolaurence.proxy.agent.persistence.entity.ThreadShareEntity;
import cn.nolaurence.proxy.agent.persistence.mapper.BotCronJobMapper;
import cn.nolaurence.proxy.agent.persistence.mapper.BotMessageMapper;
import cn.nolaurence.proxy.agent.persistence.mapper.HtmlRenderMapper;
import cn.nolaurence.proxy.agent.persistence.mapper.ProjectMapper;
import cn.nolaurence.proxy.agent.persistence.mapper.ThreadEventMapper;
import cn.nolaurence.proxy.agent.persistence.mapper.ThreadRuntimeStateMapper;
import cn.nolaurence.proxy.agent.persistence.mapper.ThreadShareMapper;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest
@ActiveProfiles("test")
class MybatisMapperMigrationTest {

    @Autowired private HtmlRenderMapper htmlRenderMapper;
    @Autowired private ThreadRuntimeStateMapper runtimeStateMapper;
    @Autowired private ProjectMapper projectMapper;
    @Autowired private ThreadShareMapper threadShareMapper;
    @Autowired private ThreadEventMapper threadEventMapper;
    @Autowired private BotMessageMapper botMessageMapper;
    @Autowired private BotCronJobMapper botCronJobMapper;

    @Test
    void compositeKeyBlobTypeHandlerAndSpecialQueriesWorkWithoutXml() {
        String suffix = UUID.randomUUID().toString();

        // 1. HtmlRenderMapper: 复合主键 (thread_id, render_id) upsert + select + count + delete
        String tId = "t-html-" + suffix;
        htmlRenderMapper.upsert(new HtmlRenderEntity(tId, "r1", "<h1>v1</h1>", 100L));
        htmlRenderMapper.upsert(new HtmlRenderEntity(tId, "r1", "<h1>v2</h1>", 200L));
        assertThat(htmlRenderMapper.countById(tId, "r1")).isEqualTo(1);
        assertThat(htmlRenderMapper.selectById(tId, "r1").getHtml()).isEqualTo("<h1>v2</h1>");
        assertThat(htmlRenderMapper.deleteByThreadId(tId)).isEqualTo(1);
        assertThat(htmlRenderMapper.selectById(tId, "r1")).isNull();

        // 2. ThreadRuntimeStateMapper: BLOB 字段 upsert 往返
        String rtId = "t-rt-" + suffix;
        ThreadRuntimeStateEntity st = new ThreadRuntimeStateEntity();
        st.setThreadId(rtId);
        st.setRuntime("codex");
        st.setNativeThreadId("native-1");
        st.setCwd("/workspace/demo");
        st.setSnapshot("blob-v1".getBytes(StandardCharsets.UTF_8));
        st.setUpdatedAt(1000L);
        runtimeStateMapper.upsert(st);
        st.setSnapshot("blob-v2".getBytes(StandardCharsets.UTF_8));
        st.setUpdatedAt(2000L);
        runtimeStateMapper.upsert(st);
        ThreadRuntimeStateEntity loadedRt = runtimeStateMapper.selectByThreadId(rtId);
        assertThat(loadedRt).isNotNull();
        assertThat(new String(loadedRt.getSnapshot(), StandardCharsets.UTF_8)).isEqualTo("blob-v2");
        assertThat(runtimeStateMapper.deleteByThreadId(rtId)).isEqualTo(1);

        // 3. ProjectMapper.migrateNullOwner: NULL 与空串均被迁移
        String pNull = "p-null-" + suffix;
        String pEmpty = "p-empty-" + suffix;
        projectMapper.upsert(new ProjectEntity(pNull, "NullOwner", "/tmp/n", null));
        projectMapper.upsert(new ProjectEntity(pEmpty, "EmptyOwner", "/tmp/e", ""));
        assertThat(projectMapper.migrateNullOwner("admin")).isGreaterThanOrEqualTo(2);
        assertThat(projectMapper.selectById(pNull).getOwnerId()).isEqualTo("admin");
        assertThat(projectMapper.selectById(pEmpty).getOwnerId()).isEqualTo("admin");
        projectMapper.deleteById(pNull);
        projectMapper.deleteById(pEmpty);

        // 4. ThreadShareMapper: 自定义 JSON TypeHandler 往返
        String shareThreadId = "t-share-" + suffix;
        WorkspaceModels.ThreadShareRecord rec = new WorkspaceModels.ThreadShareRecord(
                shareThreadId, "collaborate", "hash-1", "admin", 100L, Map.of("alice", 100L)
        );
        threadShareMapper.upsert(new ThreadShareEntity(shareThreadId, rec));
        ThreadShareEntity loadedShare = threadShareMapper.selectByThreadId(shareThreadId);
        assertThat(loadedShare).isNotNull();
        assertThat(loadedShare.getData().members()).containsKey("alice");
        assertThat(threadShareMapper.deleteByThreadId(shareThreadId)).isEqualTo(1);

        // 5. ThreadEventMapper: INSERT IGNORE 批量插入 + 幂等去重 + copyEvents
        String srcThread = "t-ev-src-" + suffix;
        String dstThread = "t-ev-dst-" + suffix;
        List<ThreadEventEntity> batch = List.of(
                new ThreadEventEntity(srcThread, "e1", 1L, "user", "2026-12-08T00:00:00Z", "{}"),
                new ThreadEventEntity(srcThread, "e2", 2L, "assistant", "2026-12-08T00:00:01Z", "{}")
        );
        threadEventMapper.insertIgnoreBatch(batch);
        threadEventMapper.insertIgnoreBatch(batch); // 重复插入应被忽略
        assertThat(threadEventMapper.selectByThreadId(srcThread)).hasSize(2);
        threadEventMapper.copyEvents(srcThread, dstThread);
        assertThat(threadEventMapper.selectByThreadId(dstThread))
                .extracting(ThreadEventEntity::getEventId)
                .containsExactly("e1", "e2");
        threadEventMapper.deleteByThreadId(srcThread);
        threadEventMapper.deleteByThreadId(dstThread);

        // 6. BotMessageMapper.selectUsersWithExpiredMessages: DISTINCT 去重
        String expUser = "u-exp-" + suffix;
        BotMessageEntity m1 = new BotMessageEntity();
        m1.setId("m1-" + suffix);
        m1.setUserId(expUser);
        m1.setRole("user");
        m1.setContent("old1");
        m1.setCreatedAt(1000L);
        BotMessageEntity m2 = new BotMessageEntity();
        m2.setId("m2-" + suffix);
        m2.setUserId(expUser);
        m2.setRole("assistant");
        m2.setContent("old2");
        m2.setCreatedAt(2000L);
        botMessageMapper.upsert(m1);
        botMessageMapper.upsert(m2);
        List<String> users = botMessageMapper.selectUsersWithExpiredMessages(5000L);
        assertThat(users.stream().filter(expUser::equals).count()).isEqualTo(1L);
        botMessageMapper.deleteByUserId(expUser);

        // 7. BotCronJobMapper.selectDueJobs
        String cronId = "cron-" + suffix;
        BotCronJobEntity job = new BotCronJobEntity();
        job.setId(cronId);
        job.setUserId(expUser);
        job.setName("due-test");
        job.setCronExpr("0 9 * * *");
        job.setPrompt("hi");
        job.setEnabled(true);
        job.setNextRunAt(1000L);
        job.setCreatedAt(500L);
        job.setUpdatedAt(500L);
        botCronJobMapper.upsert(job);
        assertThat(botCronJobMapper.selectDueJobs(2000L))
                .extracting(BotCronJobEntity::getId)
                .contains(cronId);
        botCronJobMapper.deleteById(cronId);
    }
}
