package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.bot.BotCodingBridgeService;
import cn.nolaurence.proxy.agent.bot.BotLlmService;
import cn.nolaurence.proxy.agent.bot.BotMemoryService;
import cn.nolaurence.proxy.agent.bot.BotPersonaSupport;
import cn.nolaurence.proxy.agent.bot.BotStoreService;
import cn.nolaurence.proxy.agent.bot.BotThreadSearchService;
import cn.nolaurence.proxy.agent.bot.BotToolService;
import cn.nolaurence.proxy.agent.bot.BotWebToolService;
import cn.nolaurence.proxy.agent.persistence.entity.BotConversationEntity;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService;
import cn.nolaurence.proxy.agent.runtime.ThreadEventStoreService;
import cn.nolaurence.proxy.agent.workspace.WorkspaceProjectService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.BiConsumer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@SpringBootTest
@ActiveProfiles("test")
class BotPersonaAndBubbleTest {

    @Autowired private BotStoreService botStore;
    @Autowired private BotToolService toolService;
    @Autowired private BotMemoryService memoryService;
    @Autowired private BotWebToolService webToolService;
    @Autowired private BotThreadSearchService threadSearchService;
    @Autowired private ThreadEventStoreService eventStore;
    @Autowired private AppStoreService appStore;
    @Autowired private WorkspaceProjectService workspaceService;
    @Autowired private ObjectMapper objectMapper;

    @Test
    void bubbleStreamSplitterHandlesChunkedDelimitersCodeFencesAndMaxLimit() {
        List<String> deltas = new ArrayList<>();
        List<String> committed = new ArrayList<>();

        BotPersonaSupport.BubbleStreamSplitter splitter = new BotPersonaSupport.BubbleStreamSplitter(
                true,
                3,
                deltas::add,
                (text, idx) -> committed.add(idx + ":" + text)
        );
        splitter.push("先说结论。<");
        splitter.push("<<");
        splitter.push("MSG>>>\n第二条气泡");
        splitter.push("<<<MSG>>>第三条气泡<<<MSG>>>第四条并入第三条");
        List<String> bubbles = splitter.finish(false);

        assertThat(committed).containsExactly("0:先说结论。", "1:第二条气泡");
        assertThat(bubbles).containsExactly("先说结论。", "第二条气泡", "第三条气泡\n\n第四条并入第三条");
        assertThat(String.join("", deltas)).doesNotContain(BotPersonaSupport.BUBBLE_DELIMITER);

        BotPersonaSupport.BubbleStreamSplitter fenceSplitter = new BotPersonaSupport.BubbleStreamSplitter(true, 3, null, null);
        fenceSplitter.push("```txt\nfoo\n<<<MSG>>>\nbar\n```\n<<<MSG>>>后面才拆");
        List<String> fenceBubbles = fenceSplitter.finish(false);
        assertThat(fenceBubbles).hasSize(2);
        assertThat(fenceBubbles.get(0)).contains(BotPersonaSupport.BUBBLE_DELIMITER);
        assertThat(fenceBubbles.get(1)).isEqualTo("后面才拆");
    }

    @Test
    void systemPromptAndPersonaPersistenceWorkEndToEnd() {
        String userId = "persona-u-" + UUID.randomUUID();
        BotConversationEntity initial = botStore.getOrCreateConversation(userId);
        assertThat(botStore.getPersona(initial)).isEqualTo(BotPersonaSupport.DEFAULT_PERSONA);

        BotPersonaSupport.BotPersonaConfig updated = botStore.setPersona(
                userId,
                new BotPersonaSupport.BotPersonaConfig("sharp", "先给结论，错了直接指出来。", true)
        );
        assertThat(updated.preset()).isEqualTo("sharp");
        assertThat(updated.customPrompt()).isEqualTo("先给结论，错了直接指出来。");
        assertThat(updated.multiBubble()).isTrue();

        BotConversationEntity reloaded = botStore.getOrCreateConversation(userId);
        assertThat(botStore.getPersona(reloaded)).isEqualTo(updated);

        String prompt = BotLlmService.buildBotSystemPrompt("", true, false, null, updated, 6);
        assertThat(prompt)
                .contains("极客搭档")
                .contains("先给结论，错了直接指出来。")
                .contains("web_search")
                .contains("search_threads")
                .contains("dispatch_coding_task")
                .contains("create_cron_job")
                .contains(BotPersonaSupport.BUBBLE_DELIMITER)
                .contains("【风格提醒】");

        String cronPrompt = BotLlmService.buildBotSystemPrompt("", true, true, "晨报", updated, 10);
        assertThat(cronPrompt)
                .contains("web_search")
                .doesNotContain(BotPersonaSupport.BUBBLE_DELIMITER)
                .doesNotContain("【风格提醒】");
    }

    @Test
    void listWorkspacesReturnsQuickReplyChoicesAndExposesFullToolset() {
        String userId = "ws-choice-u-" + UUID.randomUUID();
        workspaceService.createUserWorkspace(userId, "grok-demo-repo");

        assertThat(toolService.getToolDefinitions(true))
                .extracting(BotLlmService.ToolDefinition::name)
                .contains(
                        "web_search",
                        "web_fetch",
                        "search_threads",
                        "list_threads",
                        "read_thread",
                        "list_workspaces",
                        "dispatch_coding_task",
                        "list_cron_jobs",
                        "create_cron_job",
                        "toggle_cron_job",
                        "delete_cron_job",
                        "memory_search",
                        "memory_save"
                );

        BotLlmService.ToolExecutionResult res = toolService.executeTool(
                userId,
                new BotLlmService.ToolCall("call-1", "list_workspaces", "{}")
        );
        assertThat(res.trace().ok()).isTrue();
        assertThat(res.quickReplies())
                .extracting(BotPersonaSupport.QuickReply::label)
                .contains("grok-demo-repo");

        // 自然语言进行中状态描述
        assertThat(BotToolService.describeActivity(
                new BotLlmService.ToolCall("c1", "web_search", "{\"query\":\"杭州天气\"}"),
                objectMapper
        )).isEqualTo("正在上网查「杭州天气」…");
        assertThat(BotToolService.describeActivity(
                new BotLlmService.ToolCall("c2", "web_fetch", "{\"url\":\"https://www.weather.com.cn/weather/101210101.shtml\"}"),
                objectMapper
        )).isEqualTo("正在阅读 weather.com.cn 的内容…");
        assertThat(BotToolService.describeActivity(
                new BotLlmService.ToolCall("c3", "dispatch_coding_task", "{}"),
                objectMapper
        )).isEqualTo("正在把任务交给后台 Agent…");
    }

    @Test
    void webParsersSsrfGuardThreadSearchAndCronToolsWork() throws Exception {
        String bingXml = """
                <rss><channel>
                  <item>
                    <title><![CDATA[杭州天气预报_中国天气网]]></title>
                    <link>https://www.weather.com.cn/weather/101210101.shtml</link>
                    <description><![CDATA[今天多云转晴，气温 5℃~14℃。]]></description>
                  </item>
                </channel></rss>
                """;
        var bingItems = BotWebToolService.parseBingRssXml(bingXml, 5);
        assertThat(bingItems).hasSize(1);
        assertThat(bingItems.get(0).title()).contains("杭州天气预报");
        assertThat(bingItems.get(0).snippet()).contains("5℃~14℃");

        String ddgHtml = """
                <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fweather">Example Weather</a>
                <a class="result__snippet">Sunny 16C</a>
                """;
        var ddgItems = BotWebToolService.parseDuckDuckGoHtml(ddgHtml, 5);
        assertThat(ddgItems).hasSize(1);
        assertThat(ddgItems.get(0).url()).isEqualTo("https://example.com/weather");

        assertThatThrownBy(() -> BotWebToolService.assertSafePublicUrl("http://127.0.0.1:8787/api"))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> BotWebToolService.assertSafePublicUrl("http://localhost/test"))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> BotWebToolService.assertSafePublicUrl("http://192.168.1.10/admin"))
                .isInstanceOf(IllegalArgumentException.class);

        // 跨工作区会话检索 + 定时任务工具
        String userId = "tools-u-" + UUID.randomUUID();
        WorkspaceModels.Project project = workspaceService.createUserWorkspace(userId, "good");
        WorkspaceModels.ThreadMeta thread = new WorkspaceModels.ThreadMeta();
        thread.setId("th-search-" + UUID.randomUUID());
        thread.setProjectId(project.id());
        thread.setTitle("排查部署脚本问题");
        thread.setRuntime("codex");
        thread.setUserId(userId);
        long now = System.currentTimeMillis();
        thread.setCreatedAt(now);
        thread.setUpdatedAt(now);
        appStore.saveThread(thread);
        eventStore.appendEvent(thread.getId(), "user.message", Map.of("content", "帮我检查一下 Dockerfile_pipeline_java"));
        eventStore.appendEvent(thread.getId(), "assistant.message", Map.of("content", "已经定位到 Flyway 迁移版本冲突并修复。"));

        BotLlmService.ToolExecutionResult searchRes = toolService.executeTool(
                userId,
                new BotLlmService.ToolCall("s1", "search_threads", "{\"query\":\"Flyway\"}")
        );
        assertThat(searchRes.trace().ok()).isTrue();
        assertThat(searchRes.output()).contains(thread.getId()).contains("Flyway");

        BotLlmService.ToolExecutionResult readRes = toolService.executeTool(
                userId,
                new BotLlmService.ToolCall("r1", "read_thread", "{\"threadId\":\"" + thread.getId() + "\"}")
        );
        assertThat(readRes.trace().ok()).isTrue();
        assertThat(readRes.output()).contains("Dockerfile_pipeline_java").contains("Flyway 迁移版本冲突");

        BotLlmService.ToolExecutionResult createCronRes = toolService.executeTool(
                userId,
                new BotLlmService.ToolCall("c1", "create_cron_job", "{\"name\":\"每日杭州天气\",\"cronExpr\":\"0 8 * * *\",\"prompt\":\"查询杭州今日天气\"}")
        );
        assertThat(createCronRes.trace().ok()).isTrue();
        String cronId = objectMapper.readTree(createCronRes.output()).path("job").path("id").asText();
        assertThat(cronId).startsWith("cron_");

        BotLlmService.ToolExecutionResult delCronRes = toolService.executeTool(
                userId,
                new BotLlmService.ToolCall("c2", "delete_cron_job", "{\"jobId\":\"" + cronId + "\"}")
        );
        assertThat(delCronRes.trace().ok()).isTrue();
    }

    @Test
    @SuppressWarnings("unchecked")
    void dispatchCodingTaskCreatesThreadStartsTurnAndPushesCompletionCallback() throws Exception {
        String userId = "dispatch-u-" + UUID.randomUUID();
        WorkspaceModels.Project project = workspaceService.createUserWorkspace(userId, "Good");

        ThreadCoordinatorService mockCoordinator = mock(ThreadCoordinatorService.class);
        ArgumentCaptor<BiConsumer<String, Map<String, Object>>> listenerCaptor = ArgumentCaptor.forClass(BiConsumer.class);

        WorkspaceModels.ThreadMeta fakeThread = new WorkspaceModels.ThreadMeta();
        fakeThread.setId("th-" + UUID.randomUUID());
        fakeThread.setProjectId(project.id());
        fakeThread.setTitle("新会话");
        fakeThread.setRuntime("codex");

        when(mockCoordinator.createThread(eq(userId), eq(project), eq("codex"), any(), eq("standard"), eq("full")))
                .thenReturn(fakeThread);
        when(mockCoordinator.renameThread(eq(fakeThread), anyString())).thenAnswer(inv -> {
            fakeThread.setTitle(inv.getArgument(1));
            return fakeThread;
        });

        BotCodingBridgeService bridge = new BotCodingBridgeService(appStore, mockCoordinator, botStore);
        // Simulate @PostConstruct registration
        var initMethod = BotCodingBridgeService.class.getDeclaredMethod("init");
        initMethod.setAccessible(true);
        initMethod.invoke(bridge);
        verify(mockCoordinator).addThreadEventListener(listenerCaptor.capture());

        BotToolService localTools = new BotToolService(
                memoryService,
                bridge,
                webToolService,
                threadSearchService,
                botStore,
                objectMapper
        );
        List<Map<String, Object>> liveEvents = new ArrayList<>();
        Runnable unsub = botStore.subscribeLive(userId, liveEvents::add);
        try {
            // Pass lowercase workspace name "good" to verify case-insensitive matching
            String args = objectMapper.writeValueAsString(Map.of(
                    "projectId", "good",
                    "prompt", "检查 README 并补充运行步骤",
                    "title", "补充 README"
            ));
            BotLlmService.ToolExecutionResult exec = localTools.executeTool(
                    userId,
                    new BotLlmService.ToolCall("call-dispatch-1", "dispatch_coding_task", args)
            );

            assertThat(exec.trace().ok()).isTrue();
            assertThat(exec.dispatchedTask()).isNotNull();
            assertThat(exec.dispatchedTask().threadId()).isEqualTo(fakeThread.getId());
            assertThat(exec.dispatchedTask().projectId()).isEqualTo(project.id());
            assertThat(exec.dispatchedTask().projectName()).isEqualTo("Good");
            assertThat(exec.dispatchedTask().status()).isEqualTo("running");
            assertThat(exec.dispatchedTask().link()).isEqualTo("/thread/" + fakeThread.getId());

            verify(mockCoordinator).startTurn(
                    eq(fakeThread),
                    eq(userId),
                    eq(new RuntimeModels.TurnInput("检查 README 并补充运行步骤", null))
            );

            // 提交任务后立即在对话流中写入一条可跳转的 task_dispatched 消息并实时推送
            List<BotStoreService.BotMessageDto> afterDispatch = botStore.listMessages(userId);
            assertThat(afterDispatch).hasSize(1);
            BotStoreService.BotMessageDto dispatchedMsg = afterDispatch.get(0);
            assertThat(dispatchedMsg.content())
                    .contains("已向工作区「Good」提交新任务")
                    .contains("补充 README");
            JsonNode dispatchedMeta = (JsonNode) dispatchedMsg.meta();
            assertThat(dispatchedMeta.path("kind").asText()).isEqualTo("task_dispatched");
            assertThat(dispatchedMeta.path("tasks").get(0).path("link").asText()).isEqualTo("/thread/" + fakeThread.getId());
            assertThat(dispatchedMeta.path("tasks").get(0).path("status").asText()).isEqualTo("running");
            assertThat(liveEvents).hasSize(1);
            assertThat(liveEvents.get(0).get("type")).isEqualTo("message_appended");

            // Simulate Coding Agent finishing the turn
            BiConsumer<String, Map<String, Object>> listener = listenerCaptor.getValue();
            listener.accept(fakeThread.getId(), Map.of(
                    "kind", "assistant.message",
                    "message", new RuntimeModels.ChatMessage(
                            "m1", "assistant", "已更新 README 并补充本地启动步骤。", null, null, null, null, "t1", System.currentTimeMillis()
                    )
            ));
            listener.accept(fakeThread.getId(), Map.of("kind", "turn.end"));

            List<BotStoreService.BotMessageDto> botMessages = botStore.listMessages(userId);
            assertThat(botMessages).hasSize(2);
            BotStoreService.BotMessageDto callbackMsg = botMessages.get(1);
            assertThat(callbackMsg.content())
                    .contains("工作区「Good」")
                    .contains("已更新 README 并补充本地启动步骤")
                    .doesNotContain("**")
                    .doesNotContain("|");
            JsonNode meta = (JsonNode) callbackMsg.meta();
            assertThat(meta.path("kind").asText()).isEqualTo("task_result");
            assertThat(meta.path("tasks").get(0).path("status").asText()).isEqualTo("completed");
            assertThat(liveEvents).hasSize(2);
            assertThat(liveEvents.get(1).get("type")).isEqualTo("message_appended");
        } finally {
            unsub.run();
        }
    }

    @Test
    void taskEventMessagesAreIsolatedFromAssistantTurnsAndCleanedForSystemContext() {
        long now = System.currentTimeMillis();
        BotStoreService.BotMessageDto userAsk = new BotStoreService.BotMessageDto(
                "m1", "alice", "user", "帮我排查一下分支差异", null, null, null, now - 4000
        );
        BotStoreService.BotMessageDto dispatched = new BotStoreService.BotMessageDto(
                "m2", "alice", "assistant", "已向工作区「demo」提交新任务：**检查差异**", null, null,
                Map.of("kind", "task_dispatched"), now - 3000
        );
        BotStoreService.BotMessageDto taskResultWithTable = new BotStoreService.BotMessageDto(
                "m3", "alice", "assistant",
                "### 检查完成\n| 引用 | Fetch 前 | Fetch 后 |\n| --- | --- | --- |\n| main | `abc` | `def` |\n**同步已完成**",
                null, null, Map.of("kind", "task_result"), now - 2000
        );
        BotStoreService.BotMessageDto weatherAsk = new BotStoreService.BotMessageDto(
                "m4", "alice", "user", "杭州未来七天天气怎么样", null, null, null, now - 1000
        );

        List<BotStoreService.BotMessageDto> all = List.of(userAsk, dispatched, taskResultWithTable, weatherAsk);
        List<BotStoreService.BotMessageDto> working = BotLlmService.selectWorkingContextMessages(all, null);
        assertThat(working)
                .extracting(BotStoreService.BotMessageDto::id)
                .containsExactly("m1", "m4");

        String taskCtx = BotLlmService.buildRecentTaskContext(all, null);
        assertThat(taskCtx)
                .contains("【后台 Coding Agent 近期动态")
                .contains("已派发任务")
                .contains("任务结果")
                .contains("同步已完成")
                .doesNotContain("|")
                .doesNotContain("**")
                .doesNotContain("###");

        String firstTurnPrompt = BotLlmService.buildBotSystemPrompt(taskCtx, true, false, null, BotPersonaSupport.DEFAULT_PERSONA, 1);
        assertThat(firstTurnPrompt)
                .contains("严禁画 Markdown 表格")
                .contains("严禁随手加粗")
                .contains("【风格提醒】")
                .contains("【后台 Coding Agent 近期动态")
                .doesNotContain("当前时间：");

        String cronPrompt = BotLlmService.buildBotSystemPrompt("", true, true, "早报", BotPersonaSupport.DEFAULT_PERSONA, 1);
        assertThat(cronPrompt).contains("当前时间：");
    }

    @Test
    void dynamicTimeGapSearchChatHistoryAskUserAndMemoryRestoreWork() throws Exception {
        long now = System.currentTimeMillis();
        BotStoreService.BotMessageDto earlier = new BotStoreService.BotMessageDto(
                "t1", "bob", "assistant", "好的，明天聊", null, null, null, now - 3L * 3600L * 1000L
        );
        BotStoreService.BotMessageDto latest = new BotStoreService.BotMessageDto(
                "t2", "bob", "user", "我回来啦", null, null, null, now
        );
        String timeNote = BotLlmService.formatDynamicTimeNote(List.of(earlier, latest), now);
        assertThat(timeNote)
                .contains("[当前时间：")
                .contains("距上次聊天已过 3 小时");

        // search_chat_history 跨 48h 压缩水位线检索原文并支持 aroundMessageId 展开
        String userId = "dsbot-u-" + UUID.randomUUID();
        BotStoreService.BotMessageDto oldMsg = botStore.appendMessage(
                userId, "user", "记一下生产接口地址是 https://api.example.internal/v2/health", null, null, null, now - 72L * 3600L * 1000L
        );
        botStore.appendMessage(userId, "assistant", "收到，记住啦。", null, null, null, now - 72L * 3600L * 1000L + 1000);
        botStore.commitCompaction(userId, 2, now - 48L * 3600L * 1000L, now);

        BotLlmService.ToolExecutionResult histSearch = toolService.executeTool(
                userId,
                new BotLlmService.ToolCall("h1", "search_chat_history", "{\"query\":\"health\"}")
        );
        assertThat(histSearch.trace().ok()).isTrue();
        assertThat(histSearch.output()).contains(oldMsg.id()).contains("api.example.internal/v2/health");

        BotLlmService.ToolExecutionResult histAround = toolService.executeTool(
                userId,
                new BotLlmService.ToolCall("h2", "search_chat_history", "{\"aroundMessageId\":\"" + oldMsg.id() + "\"}")
        );
        assertThat(histAround.trace().ok()).isTrue();
        assertThat(histAround.output()).contains("收到，记住啦");

        // ask_user 工具返回前端快捷点选胶囊
        BotLlmService.ToolExecutionResult askRes = toolService.executeTool(
                userId,
                new BotLlmService.ToolCall(
                        "a1",
                        "ask_user",
                        "{\"question\":\"每天几点提醒你？\",\"options\":[{\"label\":\"早上 9 点\"},{\"label\":\"晚上 8 点\",\"value\":\"每天晚上8点提醒我\"}]}"
                )
        );
        assertThat(askRes.trace().ok()).isTrue();
        assertThat(askRes.quickReplies())
                .extracting(BotPersonaSupport.QuickReply::label)
                .containsExactly("早上 9 点", "晚上 8 点");

        // 软归档记忆恢复 + L1 预算溢流提示
        BotMemoryService.BotMemoryDto mem = memoryService.createMemory(
                userId,
                new BotMemoryService.CreateMemoryInput("喜欢用中文简短回复", "preference", null, List.of("风格"), "manual", 4, false, null)
        );
        assertThat(memoryService.deleteMemory(userId, mem.id(), false)).isTrue();
        assertThat(memoryService.listArchivedMemories(userId, 10))
                .extracting(BotMemoryService.BotMemoryDto::id)
                .contains(mem.id());

        BotMemoryService.BotMemoryDto restored = memoryService.restoreMemory(userId, mem.id());
        assertThat(restored.status()).isEqualTo("active");
        assertThat(memoryService.listArchivedMemories(userId, 10)).isEmpty();
    }
}
