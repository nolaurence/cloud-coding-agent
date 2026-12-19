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
}
