package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.bot.BotCodingBridgeService;
import cn.nolaurence.proxy.agent.bot.BotLlmService;
import cn.nolaurence.proxy.agent.bot.BotMemoryService;
import cn.nolaurence.proxy.agent.bot.BotPersonaSupport;
import cn.nolaurence.proxy.agent.bot.BotStoreService;
import cn.nolaurence.proxy.agent.bot.BotToolService;
import cn.nolaurence.proxy.agent.persistence.entity.BotConversationEntity;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService;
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
                .contains("dispatch_coding_task")
                .contains(BotPersonaSupport.BUBBLE_DELIMITER)
                .contains("【风格提醒】");

        String cronPrompt = BotLlmService.buildBotSystemPrompt("", false, true, "晨报", updated, 10);
        assertThat(cronPrompt)
                .doesNotContain(BotPersonaSupport.BUBBLE_DELIMITER)
                .doesNotContain("【风格提醒】");
    }

    @Test
    void listWorkspacesReturnsQuickReplyChoicesAndExposesDispatchTool() {
        String userId = "ws-choice-u-" + UUID.randomUUID();
        workspaceService.createUserWorkspace(userId, "grok-demo-repo");

        assertThat(toolService.getToolDefinitions(true))
                .extracting(BotLlmService.ToolDefinition::name)
                .contains("list_workspaces", "dispatch_coding_task");

        BotLlmService.ToolExecutionResult res = toolService.executeTool(
                userId,
                new BotLlmService.ToolCall("call-1", "list_workspaces", "{}")
        );
        assertThat(res.trace().ok()).isTrue();
        assertThat(res.quickReplies())
                .extracting(BotPersonaSupport.QuickReply::label)
                .contains("grok-demo-repo");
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

        BotToolService localTools = new BotToolService(memoryService, bridge, objectMapper);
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
                    .contains("Coding Agent 已完成工作区「Good」的任务")
                    .contains("已更新 README 并补充本地启动步骤");
            JsonNode meta = (JsonNode) callbackMsg.meta();
            assertThat(meta.path("kind").asText()).isEqualTo("task_result");
            assertThat(meta.path("tasks").get(0).path("status").asText()).isEqualTo("completed");
            assertThat(liveEvents).hasSize(2);
            assertThat(liveEvents.get(1).get("type")).isEqualTo("message_appended");
        } finally {
            unsub.run();
        }
    }
}
