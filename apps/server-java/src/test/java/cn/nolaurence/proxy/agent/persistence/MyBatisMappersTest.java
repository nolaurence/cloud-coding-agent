package cn.nolaurence.proxy.agent.persistence;

import cn.nolaurence.proxy.agent.persistence.entity.*;
import cn.nolaurence.proxy.agent.persistence.mapper.*;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest
@ActiveProfiles("test")
class MyBatisMappersTest {

    @Autowired private SettingsMapper settingsMapper;
    @Autowired private ProjectMapper projectMapper;
    @Autowired private ThreadMapper threadMapper;
    @Autowired private ThreadEventMapper threadEventMapper;
    @Autowired private ThreadRuntimeStateMapper threadRuntimeStateMapper;
    @Autowired private ThreadShareMapper threadShareMapper;
    @Autowired private HtmlRenderMapper htmlRenderMapper;
    @Autowired private BotConversationMapper botConversationMapper;
    @Autowired private BotMessageMapper botMessageMapper;
    @Autowired private BotCronJobMapper botCronJobMapper;

    @Test
    void allTwelveTableMappersWorkOnMySqlMode() {
        long now = System.currentTimeMillis();

        // settings
        SettingsModels.AppSettings appSettings = SettingsModels.AppSettings.defaultSettings();
        appSettings.setSkillDirectories(List.of("/tmp/skills"));
        settingsMapper.upsert(new SettingsEntity(1, appSettings));
        assertThat(settingsMapper.selectById(1).getData().getSkillDirectories()).containsExactly("/tmp/skills");

        // projects
        projectMapper.upsert(new ProjectEntity("p-1", "Demo", "/tmp/demo", "admin"));
        assertThat(projectMapper.selectById("p-1").getName()).isEqualTo("Demo");

        // threads
        WorkspaceModels.ThreadMeta meta = new WorkspaceModels.ThreadMeta();
        meta.setId("t-1");
        meta.setProjectId("p-1");
        meta.setTitle("Hello Thread");
        meta.setRuntime("codex");
        meta.setUserId("admin");
        meta.setCreatedAt(now);
        meta.setUpdatedAt(now);
        threadMapper.upsert(new ThreadEntity("t-1", meta));
        assertThat(threadMapper.selectById("t-1").getData().getTitle()).isEqualTo("Hello Thread");

        // thread_events batch + copy
        List<ThreadEventEntity> events = List.of(
                new ThreadEventEntity("t-1", "e-1", 1L, "user.message", "2026-01-01T00:00:00Z", "{\"type\":\"user.message\"}"),
                new ThreadEventEntity("t-1", "e-2", 2L, "assistant.message", "2026-01-01T00:00:01Z", "{\"type\":\"assistant.message\"}")
        );
        threadEventMapper.insertIgnoreBatch(events);
        threadEventMapper.insertIgnoreBatch(events); // idempotent
        assertThat(threadEventMapper.selectByThreadId("t-1")).hasSize(2);
        threadEventMapper.copyEvents("t-1", "t-2");
        assertThat(threadEventMapper.selectByThreadId("t-2")).hasSize(2);

        // thread_runtime_state
        ThreadRuntimeStateEntity rts = new ThreadRuntimeStateEntity();
        rts.setThreadId("t-1");
        rts.setRuntime("dsh");
        rts.setNativeThreadId("native-1");
        rts.setCwd("/tmp/demo");
        rts.setSnapshot("zip-bytes".getBytes(StandardCharsets.UTF_8));
        rts.setUpdatedAt(now);
        threadRuntimeStateMapper.upsert(rts);
        assertThat(threadRuntimeStateMapper.selectByThreadId("t-1").getSnapshot())
                .isEqualTo("zip-bytes".getBytes(StandardCharsets.UTF_8));

        // thread_shares
        WorkspaceModels.ThreadShareRecord share = new WorkspaceModels.ThreadShareRecord(
                "t-1", "readonly", "a".repeat(64), "admin", now, Map.of("alice", now)
        );
        threadShareMapper.upsert(new ThreadShareEntity("t-1", share));
        assertThat(threadShareMapper.selectByThreadId("t-1").getData().members()).containsKey("alice");

        // html_renders
        htmlRenderMapper.upsert(new HtmlRenderEntity("t-1", "render_12345678", "<html>ok</html>", now));
        assertThat(htmlRenderMapper.countById("t-1", "render_12345678")).isEqualTo(1);
        assertThat(htmlRenderMapper.selectById("t-1", "render_12345678").getHtml()).isEqualTo("<html>ok</html>");

        // bot_conversations, bot_messages, bot_cron_jobs
        BotConversationEntity conv = new BotConversationEntity();
        conv.setUserId("mapper-test-user");
        conv.setSummary("summary");
        conv.setCompactedCount(1);
        conv.setUpdatedAt(now);
        botConversationMapper.upsert(conv);
        assertThat(botConversationMapper.selectByUserId("mapper-test-user").getSummary()).isEqualTo("summary");

        BotMessageEntity bmsg = new BotMessageEntity();
        bmsg.setId("bm-1");
        bmsg.setUserId("mapper-test-user");
        bmsg.setRole("user");
        bmsg.setContent("hi");
        bmsg.setCreatedAt(now);
        botMessageMapper.upsert(bmsg);
        assertThat(botMessageMapper.selectByUserId("mapper-test-user")).hasSize(1);

        BotCronJobEntity cron = new BotCronJobEntity();
        cron.setId("cron-1");
        cron.setUserId("mapper-test-user");
        cron.setName("Daily");
        cron.setCronExpr("0 9 * * *");
        cron.setPrompt("report");
        cron.setEnabled(true);
        cron.setNextRunAt(now - 1000);
        cron.setCreatedAt(now);
        cron.setUpdatedAt(now);
        botCronJobMapper.upsert(cron);
        assertThat(botCronJobMapper.selectDueJobs(now)).hasSize(1);

        // cleanup
        botCronJobMapper.deleteById("cron-1");
        botMessageMapper.deleteByUserId("mapper-test-user");
        htmlRenderMapper.deleteByThreadId("t-1");
        threadShareMapper.deleteByThreadId("t-1");
        threadRuntimeStateMapper.deleteByThreadId("t-1");
        threadEventMapper.deleteByThreadId("t-1");
        threadEventMapper.deleteByThreadId("t-2");
        threadMapper.deleteById("t-1");
        projectMapper.deleteById("p-1");
    }
}
