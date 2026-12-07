package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.persistence.entity.ThreadEventEntity;
import cn.nolaurence.proxy.agent.persistence.mapper.ThreadEventMapper;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService;
import cn.nolaurence.proxy.agent.runtime.dsh.DshEngineService;
import cn.nolaurence.proxy.agent.runtime.mcp.ThreadSearchService;
import cn.nolaurence.proxy.agent.workspace.WorkspaceProjectService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * 回归测试：验证原 TypeScript 后端写入 MySQL thread_events 的 @github/copilot-sdk SessionEvent
 * 能够被 Java 后端正确投影为前端 snapshot、轨迹页与搜索结果，绝不缺失 text/turnId/id/role 等必填字段。
 */
@SpringBootTest
@ActiveProfiles("test")
class SessionEventProjectorTest {

    @Autowired private WorkspaceProjectService workspaceProjectService;
    @Autowired private ThreadCoordinatorService coordinator;
    @Autowired private ThreadEventMapper threadEventMapper;
    @Autowired private DshEngineService dshEngine;
    @Autowired private ThreadSearchService threadSearchService;
    @Autowired private AppStoreService store;
    @Autowired private ObjectMapper objectMapper;

    @Test
    void projectsLegacyCopilotSdkSessionEventsIntoValidSnapshotAndTrajectory() throws Exception {
        WorkspaceModels.Project project = workspaceProjectService.createUserWorkspace("admin", "Legacy Projection WS");
        WorkspaceModels.ThreadMeta thread = coordinator.createThread("admin", project, "codex", null, "standard", "full");
        thread.setMessageAuthors(Map.of("ev-user-1", "nolaurence"));
        thread.setMessageAttachments(Map.of("ev-user-1", List.of(
                new WorkspaceModels.MessageAttachment("img-1", "weather.png", "image", "nolaurence")
        )));
        store.saveThread(thread);

        String tid = thread.getId();
        List<ThreadEventEntity> legacyRows = List.of(
                row(tid, "ev-skill-0", 1, "user.message", "2026-04-01T10:00:00.000Z", """
                        {"id":"ev-skill-0","type":"user.message","timestamp":"2026-04-01T10:00:00.000Z","data":{"source":"skill","content":"<skill-context>internal</skill-context>"}}"""),
                row(tid, "ev-user-1", 2, "user.message", "2026-04-01T10:00:01.000Z", """
                        {"id":"ev-user-1","type":"user.message","timestamp":"2026-04-01T10:00:01.000Z","data":{"content":"<mcp_app_context>ctx</mcp_app_context> 杭州今天天气怎么样"}}"""),
                row(tid, "ev-turn-1", 3, "assistant.turn_start", "2026-04-01T10:00:01.100Z", """
                        {"id":"ev-turn-1","type":"assistant.turn_start","timestamp":"2026-04-01T10:00:01.100Z","data":{"turnId":"t-codex-1"}}"""),
                row(tid, "ev-tool-1", 4, "tool.execution_start", "2026-04-01T10:00:02.000Z", """
                        {"id":"ev-tool-1","type":"tool.execution_start","timestamp":"2026-04-01T10:00:02.000Z","data":{"toolCallId":"call-weather-1","toolName":"html_render","mcpServerName":"cca_ui","arguments":{"title":"天气卡片"}}}"""),
                row(tid, "ev-tool-2", 5, "tool.execution_complete", "2026-04-01T10:00:03.000Z", """
                        {"id":"ev-tool-2","type":"tool.execution_complete","timestamp":"2026-04-01T10:00:03.000Z","data":{"toolCallId":"call-weather-1","success":true,"result":{"content":"{\\"htmlRender\\":{\\"id\\":\\"render_12345678\\",\\"title\\":\\"杭州天气\\",\\"height\\":360}}"}}}"""),
                row(tid, "ev-sub-start", 6, "subagent.started", "2026-04-01T10:00:03.500Z", """
                        {"id":"ev-sub-start","type":"subagent.started","agentId":"sub-1","timestamp":"2026-04-01T10:00:03.500Z","data":{"toolCallId":"call-sub-1","agentName":"research","agentDisplayName":"研究助手","agentDescription":"查天气预报"}}"""),
                row(tid, "ev-sub-msg", 7, "assistant.message", "2026-04-01T10:00:04.000Z", """
                        {"id":"ev-sub-msg","type":"assistant.message","agentId":"sub-1","timestamp":"2026-04-01T10:00:04.000Z","data":{"messageId":"sub-m1","content":"晴转多云 22℃"}}"""),
                row(tid, "ev-sub-end", 8, "subagent.completed", "2026-04-01T10:00:04.500Z", """
                        {"id":"ev-sub-end","type":"subagent.completed","agentId":"sub-1","timestamp":"2026-04-01T10:00:04.500Z","data":{"toolCallId":"call-sub-1","agentName":"research","agentDisplayName":"研究助手","durationMs":1000}}"""),
                row(tid, "ev-asst-1", 9, "assistant.message", "2026-04-01T10:00:05.000Z", """
                        {"id":"ev-asst-1","type":"assistant.message","timestamp":"2026-04-01T10:00:05.000Z","data":{"messageId":"asst-msg-1","content":"杭州今天晴转多云，气温 16~24℃。","reasoningText":"先查了实时天气接口"}}"""),
                row(tid, "ev-usage-1", 10, "session.usage_info", "2026-04-01T10:00:05.100Z", """
                        {"id":"ev-usage-1","type":"session.usage_info","timestamp":"2026-04-01T10:00:05.100Z","data":{"currentTokens":16258,"tokenLimit":258400}}"""),
                row(tid, "ev-idle-1", 11, "session.idle", "2026-04-01T10:00:05.200Z", """
                        {"id":"ev-idle-1","type":"session.idle","timestamp":"2026-04-01T10:00:05.200Z","data":{"aborted":false}}""")
        );
        threadEventMapper.insertIgnoreBatch(legacyRows);

        // 序列化为实际发给前端的 JSON 结构，检查所有必填字段均非 undefined
        Map<String, Object> snapMap = coordinator.buildSnapshot(tid);
        JsonNode snap = objectMapper.readTree(objectMapper.writeValueAsString(snapMap));

        assertThat(snap.path("kind").asText()).isEqualTo("snapshot");
        assertThat(snap.path("running").asBoolean()).isFalse();

        // 内部 skill 消息应被过滤，仅保留 1 条 user + 1 条 assistant
        JsonNode messages = snap.path("messages");
        assertThat(messages).hasSize(2);

        JsonNode userMsg = messages.get(0);
        assertThat(userMsg.path("id").asText()).isEqualTo("ev-user-1");
        assertThat(userMsg.path("role").asText()).isEqualTo("user");
        assertThat(userMsg.path("text").asText()).isEqualTo("杭州今天天气怎么样");
        assertThat(userMsg.path("authorId").asText()).isEqualTo("nolaurence");
        assertThat(userMsg.path("attachments")).hasSize(1);
        assertThat(userMsg.path("turnId").asText()).isNotBlank();
        assertThat(userMsg.path("createdAt").asLong()).isGreaterThan(0L);

        JsonNode asstMsg = messages.get(1);
        assertThat(asstMsg.path("id").asText()).isEqualTo("asst-msg-1");
        assertThat(asstMsg.path("role").asText()).isEqualTo("assistant");
        assertThat(asstMsg.path("text").asText()).isEqualTo("杭州今天晴转多云，气温 16~24℃。");
        assertThat(asstMsg.path("reasoning").asText()).isEqualTo("先查了实时天气接口");
        assertThat(asstMsg.path("turnId").asText()).isEqualTo(userMsg.path("turnId").asText());

        // 工具活动 + htmlRender 富卡片提取
        JsonNode activities = snap.path("activities");
        assertThat(activities).hasSize(1);
        JsonNode act = activities.get(0);
        assertThat(act.path("id").asText()).isEqualTo("call-weather-1");
        assertThat(act.path("toolName").asText()).isEqualTo("cca_ui/html_render");
        assertThat(act.path("status").asText()).isEqualTo("complete");
        assertThat(act.path("turnId").asText()).isEqualTo(userMsg.path("turnId").asText());
        assertThat(act.path("htmlRender").path("id").asText()).isEqualTo("render_12345678");
        assertThat(act.path("htmlRender").path("title").asText()).isEqualTo("杭州天气");

        // 子代理投影
        JsonNode subagents = snap.path("subagents");
        assertThat(subagents).hasSize(1);
        JsonNode sub = subagents.get(0);
        assertThat(sub.path("id").asText()).isEqualTo("sub-1");
        assertThat(sub.path("status").asText()).isEqualTo("complete");
        assertThat(sub.path("turnId").asText()).isEqualTo(userMsg.path("turnId").asText());
        assertThat(sub.path("messages")).hasSize(1);
        assertThat(sub.path("messages").get(0).path("text").asText()).isEqualTo("晴转多云 22℃");

        // 上下文用量
        assertThat(snap.path("contextUsage").path("usedTokens").asLong()).isEqualTo(16258L);
        assertThat(snap.path("contextUsage").path("maxTokens").asLong()).isEqualTo(258400L);

        // 轨迹投影
        RuntimeModels.DshTrajectoryPage traj = dshEngine.readTrajectoryPage(tid, null, null, 100, null);
        assertThat(traj.events()).extracting(RuntimeModels.DshTrajectoryEvent::type)
                .contains("turn/start", "user/message", "tool/call", "tool/result", "step/start", "assistant/message", "step/end", "turn/end");

        // 跨会话检索应能搜到 data.content
        List<Map<String, Object>> hits = threadSearchService.search("admin", "晴转多云", 10);
        assertThat(hits).anyMatch(hit -> tid.equals(hit.get("threadId")));

        coordinator.deleteThreadCompletely(tid);
        store.removeProject(project.id());
    }

    private static ThreadEventEntity row(String threadId, String eventId, long seq, String type, String occurredAt, String json) {
        return new ThreadEventEntity(threadId, eventId, seq, type, occurredAt, json);
    }
}
