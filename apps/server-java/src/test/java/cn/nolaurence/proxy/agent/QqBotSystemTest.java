package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.auth.AuthService;
import cn.nolaurence.proxy.agent.bot.BotStoreService;
import cn.nolaurence.proxy.agent.bot.QqBotController;
import cn.nolaurence.proxy.agent.bot.QqBotService;
import cn.nolaurence.proxy.agent.config.ApiException;
import cn.nolaurence.proxy.agent.connector.ConnectorClient;
import cn.nolaurence.proxy.agent.connector.ConnectorManagerService;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;

import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * QQ 连接器直连个人助手端到端测试：
 * 1. QQ 连接器无需绑定工作区即可启用；
 * 2. 私聊按人分线程、群聊按群分线程，不污染工作区 Coding Agent 会话列表；
 * 3. 所有已登录用户（包括非管理员普通用户）均可见全部 QQ 线程并可查看/重命名，仅管理员可删除。
 */
@SpringBootTest
@ActiveProfiles("test")
class QqBotSystemTest {

    @Autowired private AppStoreService appStore;
    @Autowired private AuthService authService;
    @Autowired private ConnectorManagerService connectorManagerService;
    @Autowired private QqBotService qqBotService;
    @Autowired private QqBotController qqBotController;
    @Autowired private BotStoreService botStore;
    @Autowired private cn.nolaurence.proxy.agent.bot.BotToolService botToolService;
    @Autowired private cn.nolaurence.proxy.agent.bot.BotLlmService botLlmService;
    @Autowired private cn.nolaurence.proxy.agent.bot.BotMemoryService botMemoryService;
    @Autowired private cn.nolaurence.proxy.agent.bot.BotMemoryConsolidationService botMemoryConsolidationService;
    @Autowired private cn.nolaurence.proxy.agent.bot.BotWebToolService botWebToolService;
    @Autowired private cn.nolaurence.proxy.agent.bot.BotThreadSearchService botThreadSearchService;
    @Autowired private cn.nolaurence.proxy.agent.persistence.mapper.QqBotThreadMapper qqBotThreadMapper;
    @Autowired private cn.nolaurence.proxy.agent.workspace.UploadService uploadService;
    @Autowired private ObjectMapper objectMapper;

    private final List<String> createdThreadIds = new CopyOnWriteArrayList<>();

    @AfterEach
    void cleanup() {
        connectorManagerService.applySettings(List.of());
        connectorManagerService.setClientFactoryOverride("qq", null);
        SettingsModels.AppSettings reset = appStore.getSettings().copy();
        reset.setConnectors(List.of());
        reset.setProviders(List.of());
        reset.setDefaultModel(null);
        appStore.saveSettings(reset);
        for (String id : createdThreadIds) {
            qqBotService.deleteThread(id);
        }
        createdThreadIds.clear();
    }

    @Test
    @SuppressWarnings("unchecked")
    void qqRoutesToPersonalAssistantWithPerPersonAndPerGroupThreadsVisibleToAllUsers() throws Exception {
        // 1. 启动本地 Mock OpenAI SSE 服务端
        HttpServer mockLlm = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockLlm.createContext("/v1/chat/completions", ex -> {
            String reqBody = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            String reply = reqBody.contains("群聊") ? "群里收到啦！" : "私聊收到啦！";
            String sse = "data: " + objectMapper.writeValueAsString(Map.of(
                    "choices", List.of(Map.of("delta", Map.of("content", reply)))
            )) + "\n\ndata: [DONE]\n\n";
            byte[] bytes = sse.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
            ex.sendResponseHeaders(200, bytes.length);
            try (OutputStream out = ex.getResponseBody()) {
                out.write(bytes);
            }
        });
        mockLlm.start();

        String baseUrl = "http://127.0.0.1:" + mockLlm.getAddress().getPort() + "/v1";
        AtomicReference<ConnectorClient.Callbacks> callbacksRef = new AtomicReference<>();
        List<String> sentReplies = new CopyOnWriteArrayList<>();
        CountDownLatch repliesLatch = new CountDownLatch(4);

        connectorManagerService.setClientFactoryOverride("qq", (cfg, cb) -> {
            callbacksRef.set(cb);
            return new ConnectorClient() {
                @Override
                public void start() {
                    cb.onStatus("connected", null);
                }

                @Override
                public void stop() {
                }

                @Override
                public void send(ConnectorTarget target, String text, String replyToMessageId, List<WorkspaceModels.MessageAttachment> attachments) {
                    sentReplies.add(target.kind() + ":" + target.id() + "=>" + text);
                    repliesLatch.countDown();
                }
            };
        });

        try {
            // 配置模拟模型 + 无需 projectId 的 QQ 连接器
            SettingsModels.ModelProviderConfig provider = new SettingsModels.ModelProviderConfig(
                    "mock-qq-llm", "Mock LLM", "openai", baseUrl, "sk-test", "completions", null,
                    List.of(new SettingsModels.ModelEntry("gpt-test", "GPT Test", 128000, null, null, null))
            );
            SettingsModels.ConnectorConfig qqConnector = new SettingsModels.ConnectorConfig(
                    "qq-bot-main", "QQ 个人助手", "qq", true, false,
                    "10001", "secret-1", "", // 空 projectId，无需绑定工作区
                    new SettingsModels.ModelRef("mock-qq-llm", "gpt-test", null),
                    List.of(), "admin"
            );
            SettingsModels.AppSettings next = appStore.getSettings().copy();
            next.setProviders(List.of(provider));
            next.setDefaultModel(new SettingsModels.ModelRef("mock-qq-llm", "gpt-test", null));
            next.setConnectors(List.of(qqConnector));
            appStore.saveSettings(next);
            connectorManagerService.applySettings(List.of(qqConnector));

            // 2. 分别模拟两位私聊用户 + 同一个群里的两位成员发消息
            ConnectorClient.Callbacks cb = callbacksRef.get();
            assertThat(cb).isNotNull();

            cb.onMessage(new ConnectorClient.InboundConnectorMessage(
                    "ev-p1", "m-p1", "private:user_alice", "QQ 私聊 user_alice", "user_alice", "你好呀", null,
                    new ConnectorClient.ConnectorTarget("qq", "private", "user_alice")
            ));
            cb.onMessage(new ConnectorClient.InboundConnectorMessage(
                    "ev-p2", "m-p2", "private:user_bob", "QQ 私聊 user_bob", "user_bob", "帮我看看", null,
                    new ConnectorClient.ConnectorTarget("qq", "private", "user_bob")
            ));
            cb.onMessage(new ConnectorClient.InboundConnectorMessage(
                    "ev-g1", "m-g1", "group:group_alpha", "QQ群 group_alpha", "member_1", "群里第一个问题", null,
                    new ConnectorClient.ConnectorTarget("qq", "group", "group_alpha")
            ));
            cb.onMessage(new ConnectorClient.InboundConnectorMessage(
                    "ev-g2", "m-g2", "group:group_alpha", "QQ群 group_alpha", "member_2", "群里第二个问题", null,
                    new ConnectorClient.ConnectorTarget("qq", "group", "group_alpha")
            ));

            assertThat(repliesLatch.await(15, TimeUnit.SECONDS)).isTrue();
            assertThat(sentReplies).hasSize(4);

            // 3. 验证：不会创建工作区 ThreadMeta，而是在 qq_bot_threads 中生成 3 条独立线程（Alice私聊、Bob私聊、group_alpha群聊）
            long workspaceConnectorThreads = appStore.listThreads().stream()
                    .filter(t -> t.getConnector() != null && "qq-bot-main".equals(t.getConnector().connectorId()))
                    .count();
            assertThat(workspaceConnectorThreads).isZero();

            // 创建普通非管理员用户，验证「所有人都可见」
            String normalUsername = "viewer-" + UUID.randomUUID().toString().substring(0, 8);
            var registered = authService.registerUser(normalUsername, "pass1234", null);
            String normalBearer = "Bearer " + authService.issueToken(registered);

            Map<String, Object> listResp = qqBotController.listThreads(normalBearer, null, null);
            List<QqBotService.QqThreadDto> threads = (List<QqBotService.QqThreadDto>) listResp.get("threads");
            for (QqBotService.QqThreadDto t : threads) {
                createdThreadIds.add(t.id());
            }

            List<QqBotService.QqThreadDto> ourThreads = threads.stream()
                    .filter(t -> "qq-bot-main".equals(t.connectorId()))
                    .toList();
            assertThat(ourThreads).hasSize(3);
            assertThat(ourThreads).extracting(QqBotService.QqThreadDto::chatKind)
                    .containsExactlyInAnyOrder("private", "private", "group");
            assertThat(ourThreads).extracting(QqBotService.QqThreadDto::peerId)
                    .containsExactlyInAnyOrder("user_alice", "user_bob", "group_alpha");

            // 群聊线程应包含 2 轮共 4 条消息，且保留各自发言人 senderId
            QqBotService.QqThreadDto groupThread = ourThreads.stream()
                    .filter(t -> "group".equals(t.chatKind()))
                    .findFirst().orElseThrow();
            Map<String, Object> detail = qqBotController.getThreadDetail(normalBearer, groupThread.id());
            List<BotStoreService.BotMessageDto> groupMsgs = (List<BotStoreService.BotMessageDto>) detail.get("messages");
            assertThat(groupMsgs).hasSize(4);

            // 验证 syncDefaultThreadTitles 可为默认名称的群聊回填真实群名称
            int synced = qqBotService.syncDefaultThreadTitles("qq-bot-main", (kind, peer) ->
                    "group".equals(kind) && "group_alpha".equals(peer) ? "真实研发群名称" : null);
            assertThat(synced).isEqualTo(1);
            assertThat(qqBotService.getThread(groupThread.id()).title()).isEqualTo("真实研发群名称");

            // 普通用户可手动重命名线程，且后续同步不会覆盖手动名称
            Map<String, Object> renamed = qqBotController.renameThread(
                    normalBearer, groupThread.id(), new QqBotController.RenameThreadPayload("研发交流群")
            );
            QqBotService.QqThreadDto renamedDto = (QqBotService.QqThreadDto) renamed.get("thread");
            assertThat(renamedDto.title()).isEqualTo("研发交流群");

            int syncedAfterRename = qqBotService.syncDefaultThreadTitles("qq-bot-main", (kind, peer) -> "另一个群名");
            assertThat(syncedAfterRename).isZero();
            assertThat(qqBotService.getThread(groupThread.id()).title()).isEqualTo("研发交流群");

            assertThatThrownBy(() -> qqBotController.deleteThread(normalBearer, groupThread.id()))
                    .isInstanceOf(ApiException.class)
                    .hasMessageContaining("仅管理员可删除");

            // 管理员可删除线程
            var adminUser = authService.verifyUser("admin", "admin123");
            qqBotController.deleteThread("Bearer " + authService.issueToken(adminUser), groupThread.id());
            assertThat(qqBotService.getThread(groupThread.id())).isNull();
        } finally {
            mockLlm.stop(0);
        }
    }

    @Test
    void qqBotCanListOwnerWorkspacesDispatchCodingTaskAndPushResultBackToQq() throws Exception {
        // 1. 验证 QQ 助手工具集包含 list_workspaces / dispatch_coding_task 及会话查询工具
        List<String> qqToolNames = botToolService.getQqToolDefinitions().stream()
                .map(cn.nolaurence.proxy.agent.bot.BotLlmService.ToolDefinition::name)
                .toList();
        assertThat(qqToolNames).contains(
                "list_workspaces",
                "dispatch_coding_task",
                "list_threads",
                "search_threads",
                "read_thread"
        );

        // 2. 准备归属 admin 的工作区（模拟 QQ 连接器 ownerId = admin）
        String projectId = "proj-qq-dispatch-" + UUID.randomUUID().toString().substring(0, 8);
        WorkspaceModels.Project project = new WorkspaceModels.Project(projectId, "QqDemoRepo", "/tmp/qq-demo", "admin");
        appStore.addProject(project);

        // 3. 构造 mock ThreadCoordinatorService 与本地 QqBotService 验证端到端派发与回推
        cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService mockCoordinator =
                org.mockito.Mockito.mock(cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService.class);
        @SuppressWarnings("unchecked")
        org.mockito.ArgumentCaptor<java.util.function.BiConsumer<String, Map<String, Object>>> listenerCaptor =
                org.mockito.ArgumentCaptor.forClass(java.util.function.BiConsumer.class);

        WorkspaceModels.ThreadMeta fakeCodingThread = new WorkspaceModels.ThreadMeta();
        fakeCodingThread.setId("th-qq-" + UUID.randomUUID());
        fakeCodingThread.setProjectId(project.id());
        fakeCodingThread.setTitle("新会话");
        fakeCodingThread.setRuntime("codex");

        org.mockito.Mockito.when(mockCoordinator.createThread(
                org.mockito.ArgumentMatchers.eq("admin"),
                org.mockito.ArgumentMatchers.eq(project),
                org.mockito.ArgumentMatchers.eq("codex"),
                org.mockito.ArgumentMatchers.any(),
                org.mockito.ArgumentMatchers.eq("standard"),
                org.mockito.ArgumentMatchers.eq("full")
        )).thenReturn(fakeCodingThread);
        org.mockito.Mockito.when(mockCoordinator.renameThread(
                org.mockito.ArgumentMatchers.eq(fakeCodingThread),
                org.mockito.ArgumentMatchers.anyString()
        )).thenAnswer(inv -> {
            fakeCodingThread.setTitle(inv.getArgument(1));
            return fakeCodingThread;
        });

        cn.nolaurence.proxy.agent.bot.BotCodingBridgeService localBridge =
                new cn.nolaurence.proxy.agent.bot.BotCodingBridgeService(appStore, mockCoordinator, botStore);
        var initMethod = cn.nolaurence.proxy.agent.bot.BotCodingBridgeService.class.getDeclaredMethod("init");
        initMethod.setAccessible(true);
        initMethod.invoke(localBridge);
        org.mockito.Mockito.verify(mockCoordinator).addThreadEventListener(listenerCaptor.capture());

        cn.nolaurence.proxy.agent.bot.BotToolService localToolService =
                new cn.nolaurence.proxy.agent.bot.BotToolService(
                        botMemoryService,
                        localBridge,
                        botWebToolService,
                        botThreadSearchService,
                        botStore,
                        objectMapper
                );
        QqBotService localQqBot = new QqBotService(
                qqBotThreadMapper,
                botStore,
                botLlmService,
                botMemoryService,
                botMemoryConsolidationService,
                localToolService,
                appStore,
                uploadService
        );

        // 4. 启动本地 Mock LLM：第 1 轮调 list_workspaces，第 2 轮调 dispatch_coding_task，第 3 轮自然回复
        java.util.concurrent.atomic.AtomicInteger round = new java.util.concurrent.atomic.AtomicInteger(0);
        List<String> capturedRequests = new CopyOnWriteArrayList<>();
        HttpServer mockLlm = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockLlm.createContext("/v1/chat/completions", ex -> {
            String reqBody = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            capturedRequests.add(reqBody);
            int step = round.incrementAndGet();
            String sse;
            if (step == 1) {
                sse = "data: " + objectMapper.writeValueAsString(Map.of(
                        "choices", List.of(Map.of("delta", Map.of(
                                "tool_calls", List.of(Map.of(
                                        "index", 0,
                                        "id", "call_ws_1",
                                        "type", "function",
                                        "function", Map.of("name", "list_workspaces", "arguments", "{}")
                                ))
                        )))
                )) + "\n\ndata: [DONE]\n\n";
            } else if (step == 2) {
                String toolArgs = objectMapper.writeValueAsString(Map.of(
                        "projectId", "QqDemoRepo",
                        "prompt", "修复 QQ 派发 Coding Agent 的 bug",
                        "title", "修复 QQ 派发"
                ));
                sse = "data: " + objectMapper.writeValueAsString(Map.of(
                        "choices", List.of(Map.of("delta", Map.of(
                                "tool_calls", List.of(Map.of(
                                        "index", 0,
                                        "id", "call_dispatch_1",
                                        "type", "function",
                                        "function", Map.of("name", "dispatch_coding_task", "arguments", toolArgs)
                                ))
                        )))
                )) + "\n\ndata: [DONE]\n\n";
            } else {
                sse = "data: " + objectMapper.writeValueAsString(Map.of(
                        "choices", List.of(Map.of("delta", Map.of(
                                "content", "已经派给 QqDemoRepo 后台去修了，完事我发回群里。"
                        )))
                )) + "\n\ndata: [DONE]\n\n";
            }
            byte[] bytes = sse.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
            ex.sendResponseHeaders(200, bytes.length);
            try (OutputStream out = ex.getResponseBody()) {
                out.write(bytes);
            }
        });
        mockLlm.start();

        String baseUrl = "http://127.0.0.1:" + mockLlm.getAddress().getPort() + "/v1";
        List<String> sentReplies = new CopyOnWriteArrayList<>();
        ConnectorClient fakeClient = new ConnectorClient() {
            @Override
            public void start() {
            }

            @Override
            public void stop() {
            }

            @Override
            public void send(ConnectorTarget target, String text, String replyToMessageId, List<WorkspaceModels.MessageAttachment> attachments) {
                sentReplies.add((replyToMessageId != null ? replyToMessageId : "proactive") + "=>" + text);
            }
        };

        String qqThreadId = QqBotService.computeThreadId("qq-dispatch-conn", "group", "grp-dispatch");
        createdThreadIds.add(qqThreadId);

        try {
            SettingsModels.ModelProviderConfig provider = new SettingsModels.ModelProviderConfig(
                    "mock-qq-dispatch", "Mock Dispatch LLM", "openai", baseUrl, "sk-test", "completions", null,
                    List.of(new SettingsModels.ModelEntry("gpt-test", "GPT Test", 128000, null, null, null))
            );
            SettingsModels.ConnectorConfig qqConnector = new SettingsModels.ConnectorConfig(
                    "qq-dispatch-conn", "QQ 派发助手", "qq", true, false,
                    "10002", "secret-2", "",
                    new SettingsModels.ModelRef("mock-qq-dispatch", "gpt-test", null),
                    List.of(), "admin"
            );
            SettingsModels.AppSettings next = appStore.getSettings().copy();
            next.setProviders(List.of(provider));
            next.setDefaultModel(new SettingsModels.ModelRef("mock-qq-dispatch", "gpt-test", null));
            next.setConnectors(List.of(qqConnector));
            appStore.saveSettings(next);

            localQqBot.handleInboundMessage(
                    qqConnector,
                    new ConnectorClient.InboundConnectorMessage(
                            "ev-dispatch-1", "m-dispatch-1", "group:grp-dispatch", "QQ 研发群", "member-9",
                            "帮我在 QqDemoRepo 修一下 QQ 派发 bug", null,
                            new ConnectorClient.ConnectorTarget("qq", "group", "grp-dispatch")
                    ),
                    fakeClient
            );

            // 验证第 2 轮拿到了 admin 下的工作区，且 Coding Agent 任务以 admin 身份启动
            assertThat(capturedRequests).hasSize(3);
            assertThat(capturedRequests.get(0)).contains("dispatch_coding_task");
            assertThat(capturedRequests.get(1)).contains(projectId).contains("QqDemoRepo");
            org.mockito.Mockito.verify(mockCoordinator).startTurn(
                    org.mockito.ArgumentMatchers.eq(fakeCodingThread),
                    org.mockito.ArgumentMatchers.eq("admin"),
                    org.mockito.ArgumentMatchers.eq(new cn.nolaurence.proxy.agent.protocol.model.RuntimeModels.TurnInput(
                            "修复 QQ 派发 Coding Agent 的 bug", null
                    ))
            );
            assertThat(sentReplies).hasSize(1);
            assertThat(sentReplies.get(0)).contains("QqDemoRepo");

            // 模拟后台 Coding Agent 执行完成 -> 自动写入 QQ 会话流并回推 QQ
            listenerCaptor.getValue().accept(fakeCodingThread.getId(), Map.of(
                    "kind", "assistant.message",
                    "message", new cn.nolaurence.proxy.agent.protocol.model.RuntimeModels.ChatMessage(
                            "cm-1", "assistant", "已修复 QQ 任务派发并通过测试。", null, null, null, null, "t-1", System.currentTimeMillis()
                    )
            ));
            listenerCaptor.getValue().accept(fakeCodingThread.getId(), Map.of("kind", "turn.end"));

            assertThat(sentReplies).hasSize(2);
            assertThat(sentReplies.get(1)).contains("QqDemoRepo").contains("已修复 QQ 任务派发");

            List<BotStoreService.BotMessageDto> qqMsgs = botStore.listMessages(qqThreadId);
            assertThat(qqMsgs).anySatisfy(m -> assertThat(String.valueOf(m.meta())).contains("task_dispatched"));
            assertThat(qqMsgs).anySatisfy(m -> assertThat(String.valueOf(m.meta())).contains("task_result"));
        } finally {
            mockLlm.stop(0);
            appStore.removeProject(projectId);
        }
    }

    @Test
    void codingBridgeDoesNotWritePhantomTaskResultWhenStartTurnFailsAfterEmittingError() throws Exception {
        String projectId = "proj-bridge-fail-" + UUID.randomUUID().toString().substring(0, 8);
        WorkspaceModels.Project project = new WorkspaceModels.Project(projectId, "FailBridgeRepo", "/tmp/fail-bridge", "admin");
        appStore.addProject(project);
        String convId = "qq_t_bridge_fail_" + UUID.randomUUID().toString().substring(0, 8);

        cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService mockCoordinator =
                org.mockito.Mockito.mock(cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService.class);
        @SuppressWarnings("unchecked")
        org.mockito.ArgumentCaptor<java.util.function.BiConsumer<String, Map<String, Object>>> listenerCaptor =
                org.mockito.ArgumentCaptor.forClass(java.util.function.BiConsumer.class);

        WorkspaceModels.ThreadMeta fakeThread = new WorkspaceModels.ThreadMeta();
        fakeThread.setId("th-fail-" + UUID.randomUUID());
        fakeThread.setProjectId(project.id());
        fakeThread.setTitle("新会话");
        fakeThread.setRuntime("codex");

        org.mockito.Mockito.when(mockCoordinator.createThread(
                org.mockito.ArgumentMatchers.eq("admin"),
                org.mockito.ArgumentMatchers.eq(project),
                org.mockito.ArgumentMatchers.eq("codex"),
                org.mockito.ArgumentMatchers.any(),
                org.mockito.ArgumentMatchers.eq("standard"),
                org.mockito.ArgumentMatchers.eq("full")
        )).thenReturn(fakeThread);
        org.mockito.Mockito.when(mockCoordinator.renameThread(
                org.mockito.ArgumentMatchers.eq(fakeThread),
                org.mockito.ArgumentMatchers.anyString()
        )).thenAnswer(inv -> {
            fakeThread.setTitle(inv.getArgument(1));
            return fakeThread;
        });

        cn.nolaurence.proxy.agent.bot.BotCodingBridgeService localBridge =
                new cn.nolaurence.proxy.agent.bot.BotCodingBridgeService(appStore, mockCoordinator, botStore);
        var initMethod = cn.nolaurence.proxy.agent.bot.BotCodingBridgeService.class.getDeclaredMethod("init");
        initMethod.setAccessible(true);
        initMethod.invoke(localBridge);
        org.mockito.Mockito.verify(mockCoordinator).addThreadEventListener(listenerCaptor.capture());

        org.mockito.Mockito.doAnswer(inv -> {
            listenerCaptor.getValue().accept(fakeThread.getId(), Map.of("kind", "error", "message", "engine startup crash"));
            listenerCaptor.getValue().accept(fakeThread.getId(), Map.of("kind", "turn.end", "turnId", "t1"));
            throw new IllegalStateException("engine startup crash");
        }).when(mockCoordinator).startTurn(
                org.mockito.ArgumentMatchers.eq(fakeThread),
                org.mockito.ArgumentMatchers.eq("admin"),
                org.mockito.ArgumentMatchers.any()
        );

        List<String> observedEvents = new CopyOnWriteArrayList<>();
        try {
            assertThatThrownBy(() -> localBridge.dispatchTask(
                    "admin",
                    convId,
                    project.id(),
                    "触发启动失败",
                    "启动失败测试",
                    "codex",
                    (kind, msg, task) -> observedEvents.add(kind)
            )).isInstanceOf(IllegalStateException.class).hasMessageContaining("engine startup crash");

            assertThat(observedEvents).isEmpty();
            assertThat(botStore.listMessages(convId)).isEmpty();
            org.mockito.Mockito.verify(mockCoordinator).deleteThreadCompletely(fakeThread.getId());
        } finally {
            appStore.removeProject(projectId);
            botStore.clearMessages(convId, true);
        }
    }
}
