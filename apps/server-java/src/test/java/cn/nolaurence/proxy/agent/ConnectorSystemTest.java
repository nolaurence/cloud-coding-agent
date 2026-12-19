package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.bot.QqBotService;
import cn.nolaurence.proxy.agent.connector.ConnectorClient;
import cn.nolaurence.proxy.agent.connector.ConnectorManagerService;
import cn.nolaurence.proxy.agent.connector.FeishuConnectorClient;
import cn.nolaurence.proxy.agent.connector.FeishuFrameCodec;
import cn.nolaurence.proxy.agent.connector.QqConnectorClient;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.workspace.UploadService;
import cn.nolaurence.proxy.agent.workspace.WorkspaceProjectService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * QQ 与飞书连接器协议编解码、HTTP 鉴权收发、生命周期热更新、消息过滤去重与会话路由测试。
 */
@SpringBootTest
@ActiveProfiles("test")
class ConnectorSystemTest {

    @Autowired private AppStoreService store;
    @Autowired private WorkspaceProjectService workspaceProjectService;
    @Autowired private ConnectorManagerService connectorManagerService;
    @Autowired private QqBotService qqBotService;
    @Autowired private UploadService uploadService;
    @Autowired private ObjectMapper objectMapper;

    @AfterEach
    void cleanup() {
        connectorManagerService.applySettings(List.of());
        connectorManagerService.setClientFactoryOverride("qq", null);
        connectorManagerService.setClientFactoryOverride("feishu", null);
        SettingsModels.AppSettings reset = store.getSettings().copy();
        reset.setConnectors(List.of());
        store.saveSettings(reset);
    }

    @Test
    void qqNormalizationMarkdownAndImageDownloadWork() throws Exception {
        JsonNode groupData = objectMapper.readTree("""
                {
                  "id": "message-1",
                  "content": "  帮我检查代码  ",
                  "group_openid": "group-1",
                  "author": { "member_openid": "user-1" }
                }
                """);
        ConnectorClient.InboundConnectorMessage groupMsg =
                QqConnectorClient.normalizeQqMessage("GROUP_AT_MESSAGE_CREATE", groupData);
        assertThat(groupMsg).isNotNull();
        assertThat(groupMsg.conversationId()).isEqualTo("group:group-1");
        assertThat(groupMsg.conversationLabel()).isEqualTo("QQ群 group-1");
        assertThat(groupMsg.senderId()).isEqualTo("user-1");
        assertThat(groupMsg.text()).isEqualTo("帮我检查代码");
        assertThat(groupMsg.target()).isEqualTo(new ConnectorClient.ConnectorTarget("qq", "group", "group-1"));

        JsonNode imageOnly = objectMapper.readTree("""
                {
                  "id": "message-img",
                  "content": " ",
                  "author": { "user_openid": "user-1" },
                  "attachments": [{
                    "content_type": "image/png",
                    "filename": "screenshot.png",
                    "size": 8,
                    "url": "https://multimedia.nt.qq.com.cn/download/image"
                  }]
                }
                """);
        ConnectorClient.InboundConnectorMessage imgMsg =
                QqConnectorClient.normalizeQqMessage("C2C_MESSAGE_CREATE", imageOnly);
        assertThat(imgMsg).isNotNull();
        assertThat(imgMsg.conversationId()).isEqualTo("private:user-1");
        assertThat(QqConnectorClient.getQqImageAttachments(imageOnly)).hasSize(1);

        Map<String, Object> groupMd = QqConnectorClient.createQqMarkdownMessage(
                new ConnectorClient.ConnectorTarget("qq", "group", "g1"), "## 完成", 7, "m1"
        );
        assertThat(groupMd).containsEntry("msg_type", 2).containsEntry("msg_seq", 7).containsEntry("msg_id", "m1");
        Map<String, Object> channelMd = QqConnectorClient.createQqMarkdownMessage(
                new ConnectorClient.ConnectorTarget("qq", "channel", "c1"), "**完成**", 8, null
        );
        assertThat(channelMd).containsEntry("msg_type", 2).doesNotContainKey("msg_seq").doesNotContainKey("msg_id");
    }

    @Test
    void qqClientHandlesTokenRefreshTextChunksAndImageUpload() throws Exception {
        byte[] pngBytes = new byte[]{(byte) 0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0};
        AtomicInteger tokenCalls = new AtomicInteger();
        AtomicInteger msgCalls = new AtomicInteger();
        List<String> sentPaths = new CopyOnWriteArrayList<>();
        AtomicReference<String> lastMediaFileInfo = new AtomicReference<>();

        HttpServer mockQq = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockQq.createContext("/token", ex -> {
            int n = tokenCalls.incrementAndGet();
            sendJson(ex, 200, "{\"access_token\":\"tok-" + n + "\",\"expires_in\":7200}");
        });
        mockQq.createContext("/v2/groups/g1/messages", ex -> {
            String auth = ex.getRequestHeaders().getFirst("Authorization");
            if ("QQBot tok-1".equals(auth) && msgCalls.incrementAndGet() == 1) {
                sendJson(ex, 401, "{\"message\":\"token expired\"}");
                return;
            }
            String body = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            sentPaths.add(ex.getRequestURI().getPath());
            JsonNode node = objectMapper.readTree(body);
            if (node.path("msg_type").asInt() == 7) {
                lastMediaFileInfo.set(node.path("media").path("file_info").asText());
            }
            sendJson(ex, 200, "{\"id\":\"sent-1\"}");
        });
        mockQq.createContext("/v2/groups/g1/files", ex -> {
            sentPaths.add(ex.getRequestURI().getPath());
            sendJson(ex, 200, "{\"file_info\":\"fi-123\"}");
        });
        mockQq.createContext("/img.png", ex -> {
            ex.getResponseHeaders().set("Content-Type", "image/png");
            ex.sendResponseHeaders(200, pngBytes.length);
            try (OutputStream out = ex.getResponseBody()) {
                out.write(pngBytes);
            }
        });
        mockQq.start();

        String baseUrl = "http://127.0.0.1:" + mockQq.getAddress().getPort();
        SettingsModels.ConnectorConfig cfg = new SettingsModels.ConnectorConfig(
                "qq-test", "QQ Test", "qq", true, false, "app1", "sec1", "proj1",
                new SettingsModels.ModelRef("p1", "m1", null), List.of(), "admin"
        );
        QqConnectorClient client = new QqConnectorClient(
                cfg,
                new ConnectorClient.Callbacks() {
                    @Override public void onMessage(ConnectorClient.InboundConnectorMessage message) {}
                    @Override public void onStatus(String state, String message) {}
                },
                uploadService,
                objectMapper,
                baseUrl,
                baseUrl + "/token",
                false
        );

        try {
            // 下载图片并校验魔数
            QqConnectorClient.DownloadedImage downloaded = client.fetchQqImage(
                    new QqConnectorClient.QqImageAttachment("image/png", "shot.png", (long) pngBytes.length, baseUrl + "/img.png")
            );
            assertThat(downloaded.mimeType()).isEqualTo("image/png");
            assertThat(downloaded.displayName()).isEqualTo("shot.png");

            UploadService.StoredAttachment stored = uploadService.storeImage("admin", pngBytes, "image/png", "shot.png");
            try {
                client.send(
                        new ConnectorClient.ConnectorTarget("qq", "group", "g1"),
                        "第一段回答",
                        "orig-msg-1",
                        List.of(new WorkspaceModels.MessageAttachment(stored.id(), stored.displayName(), "image", "admin"))
                );
            } finally {
                uploadService.deleteUploadQuietly("admin", stored.id(), "image");
            }

            assertThat(tokenCalls.get()).isEqualTo(2); // 401 触发刷新重试
            assertThat(sentPaths).contains("/v2/groups/g1/messages", "/v2/groups/g1/files");
            assertThat(lastMediaFileInfo.get()).isEqualTo("fi-123");
        } finally {
            client.stop();
            mockQq.stop(0);
        }
    }

    @Test
    void feishuProtobufCodecNormalizationAndSendWork() throws Exception {
        byte[] payload = "{\"event\":\"ok\"}".getBytes(StandardCharsets.UTF_8);
        FeishuFrameCodec.Frame original = new FeishuFrameCodec.Frame(
                42L,
                1001L,
                33554433,
                FeishuFrameCodec.METHOD_DATA,
                List.of(
                        new FeishuFrameCodec.Header("type", "event"),
                        new FeishuFrameCodec.Header("message_id", "mid-1")
                ),
                "utf8",
                "json",
                payload,
                "log-new-1"
        );
        byte[] encoded = FeishuFrameCodec.encode(original);
        FeishuFrameCodec.Frame decoded = FeishuFrameCodec.decode(encoded);
        assertThat(decoded.seqId()).isEqualTo(42L);
        assertThat(decoded.logId()).isEqualTo(1001L);
        assertThat(decoded.service()).isEqualTo(33554433);
        assertThat(decoded.method()).isEqualTo(FeishuFrameCodec.METHOD_DATA);
        assertThat(decoded.header("type")).isEqualTo("event");
        assertThat(decoded.header("message_id")).isEqualTo("mid-1");
        assertThat(decoded.payloadEncoding()).isEqualTo("utf8");
        assertThat(decoded.payloadType()).isEqualTo("json");
        assertThat(new String(decoded.payload(), StandardCharsets.UTF_8)).isEqualTo("{\"event\":\"ok\"}");
        assertThat(decoded.logIdNew()).isEqualTo("log-new-1");

        FeishuFrameCodec.Frame ack = FeishuFrameCodec.decode(
                FeishuFrameCodec.encode(decoded.withAck("{\"code\":200}".getBytes(StandardCharsets.UTF_8), 3L))
        );
        assertThat(ack.header("biz_rt")).isEqualTo("3");
        assertThat(new String(ack.payload(), StandardCharsets.UTF_8)).isEqualTo("{\"code\":200}");

        // 文本和富文本解析
        assertThat(FeishuConnectorClient.parseFeishuText("text", "{\"text\":\" 你好 \"}", objectMapper)).isEqualTo("你好");
        assertThat(FeishuConnectorClient.parseFeishuText(
                "post",
                "{\"zh_cn\":{\"title\":\"标题\",\"content\":[[{\"tag\":\"text\",\"text\":\"第一行\"},{\"tag\":\"text\",\"text\":\"第二行\"}]]}}",
                objectMapper
        )).isEqualTo("第一行\n第二行");

        // v2 事件归一化 & 过滤 bot 自发消息
        JsonNode userEvent = objectMapper.readTree("""
                {
                  "header": { "event_id": "evt-1", "event_type": "im.message.receive_v1" },
                  "event": {
                    "sender": { "sender_type": "user", "sender_id": { "open_id": "ou_123" } },
                    "message": {
                      "message_id": "om_1",
                      "chat_id": "oc_999",
                      "chat_type": "p2p",
                      "message_type": "text",
                      "content": "{\\"text\\":\\"检查构建状态\\"}"
                    }
                  }
                }
                """);
        ConnectorClient.InboundConnectorMessage normalized = FeishuConnectorClient.normalizeFeishuMessage(userEvent, objectMapper);
        assertThat(normalized).isNotNull();
        assertThat(normalized.eventId()).isEqualTo("evt-1");
        assertThat(normalized.conversationId()).isEqualTo("chat:oc_999");
        assertThat(normalized.conversationLabel()).isEqualTo("飞书私聊 oc_999");
        assertThat(normalized.senderId()).isEqualTo("ou_123");
        assertThat(normalized.text()).isEqualTo("检查构建状态");

        JsonNode botEvent = objectMapper.readTree("""
                {
                  "header": { "event_id": "evt-2", "event_type": "im.message.receive_v1" },
                  "event": {
                    "sender": { "sender_type": "app", "sender_id": { "open_id": "ou_bot" } },
                    "message": { "message_id": "om_2", "chat_id": "oc_999", "chat_type": "p2p", "message_type": "text", "content": "{\\"text\\":\\"echo\\"}" }
                  }
                }
                """);
        assertThat(FeishuConnectorClient.normalizeFeishuMessage(botEvent, objectMapper)).isNull();

        // Mock 飞书发送接口 + token 失效自动刷新
        AtomicInteger tokenCalls = new AtomicInteger();
        AtomicInteger sendCalls = new AtomicInteger();
        List<String> sentTexts = new CopyOnWriteArrayList<>();
        HttpServer mockFeishu = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockFeishu.createContext("/open-apis/auth/v3/tenant_access_token/internal", ex -> {
            int n = tokenCalls.incrementAndGet();
            sendJson(ex, 200, "{\"code\":0,\"tenant_access_token\":\"ftok-" + n + "\",\"expire\":7200}");
        });
        mockFeishu.createContext("/open-apis/im/v1/messages", ex -> {
            String auth = ex.getRequestHeaders().getFirst("Authorization");
            if ("Bearer ftok-1".equals(auth) && sendCalls.incrementAndGet() == 1) {
                sendJson(ex, 200, "{\"code\":99991663,\"msg\":\"token invalid\"}");
                return;
            }
            JsonNode body = objectMapper.readTree(ex.getRequestBody().readAllBytes());
            JsonNode content = objectMapper.readTree(body.path("content").asText());
            sentTexts.add(content.path("text").asText());
            sendJson(ex, 200, "{\"code\":0,\"data\":{\"message_id\":\"om_reply_1\"}}");
        });
        mockFeishu.start();

        String baseUrl = "http://127.0.0.1:" + mockFeishu.getAddress().getPort();
        SettingsModels.ConnectorConfig cfg = new SettingsModels.ConnectorConfig(
                "feishu-test", "Feishu Test", "feishu", true, false, "cli_a", "sec_a", "proj1",
                new SettingsModels.ModelRef("p1", "m1", null), List.of(), "admin"
        );
        FeishuConnectorClient client = new FeishuConnectorClient(
                cfg,
                new ConnectorClient.Callbacks() {
                    @Override public void onMessage(ConnectorClient.InboundConnectorMessage message) {}
                    @Override public void onStatus(String state, String message) {}
                },
                objectMapper,
                baseUrl
        );
        try {
            client.send(new ConnectorClient.ConnectorTarget("feishu", "chat", "oc_999"), "飞书回复成功", null, List.of());
            assertThat(tokenCalls.get()).isEqualTo(2);
            assertThat(sentTexts).containsExactly("飞书回复成功");
        } finally {
            client.stop();
            mockFeishu.stop(0);
        }
    }

    @Test
    void managerHotReloadsSelectivelyEnforcesAllowlistDedupAndOwnership() throws Exception {
        WorkspaceModels.Project project = workspaceProjectService.createUserWorkspace("admin", "ConnProj-" + UUID.randomUUID());
        AtomicInteger starts = new AtomicInteger();
        AtomicInteger stops = new AtomicInteger();
        AtomicReference<ConnectorClient.Callbacks> activeCallbacks = new AtomicReference<>();
        List<String> replies = new CopyOnWriteArrayList<>();
        CountDownLatch replyLatch = new CountDownLatch(1);

        connectorManagerService.setClientFactoryOverride("qq", (cfg, cb) -> {
            activeCallbacks.set(cb);
            return new ConnectorClient() {
                @Override
                public void start() {
                    starts.incrementAndGet();
                    cb.onStatus("connected", null);
                }

                @Override
                public void stop() {
                    stops.incrementAndGet();
                }

                @Override
                public void send(ConnectorTarget target, String text, String replyToMessageId, List<WorkspaceModels.MessageAttachment> attachments) {
                    replies.add(text);
                    replyLatch.countDown();
                }
            };
        });

        try {
            // QQ 连接器直连个人助手：无需绑定工作区，入站消息应生成独立 QQ 线程而非工作区 ThreadMeta
            SettingsModels.ConnectorConfig cfg = new SettingsModels.ConnectorConfig(
                    "conn-qq-1", "QQ 助手", "qq", true, false,
                    "10001", "secret-1", "",
                    new SettingsModels.ModelRef("missing-provider", "missing-model", null),
                    List.of("allowed-user"), "admin"
            );
            SettingsModels.AppSettings s = store.getSettings().copy();
            s.setConnectors(List.of(cfg));
            store.saveSettings(s);

            // 首次应用：启动 1 次
            connectorManagerService.applySettings(List.of(cfg));
            assertThat(starts.get()).isEqualTo(1);
            assertThat(connectorManagerService.getStatusesForOwner("admin"))
                    .anyMatch(st -> "conn-qq-1".equals(st.id()) && "connected".equals(st.state()));

            // 相同配置再次 applySettings：不重启旧连接
            connectorManagerService.applySettings(List.of(cfg));
            assertThat(starts.get()).isEqualTo(1);
            assertThat(stops.get()).isEqualTo(0);

            // 白名单拒绝其他用户
            activeCallbacks.get().onMessage(new ConnectorClient.InboundConnectorMessage(
                    "evt-blocked", "m-blocked", "private:other", "QQ 私聊 other", "other-user", "hello", null,
                    new ConnectorClient.ConnectorTarget("qq", "private", "other")
            ));

            // 允许的用户发送消息（因模型提供方不存在，个人助手会把错误回传给用户且创建独立的 QQ 私聊线程）
            ConnectorClient.InboundConnectorMessage inbound = new ConnectorClient.InboundConnectorMessage(
                    "evt-ok-1", "m-ok-1", "private:allowed-user", "QQ 私聊 allowed-user", "allowed-user", "你好", null,
                    new ConnectorClient.ConnectorTarget("qq", "private", "allowed-user")
            );
            activeCallbacks.get().onMessage(inbound);
            // 重复 eventId 应被去重忽略
            activeCallbacks.get().onMessage(inbound);

            assertThat(replyLatch.await(10, TimeUnit.SECONDS)).isTrue();
            assertThat(replies).hasSize(1);
            assertThat(replies.get(0)).startsWith("处理消息失败：");

            // 验证已为该 QQ 私聊持久化了独立的 QqBotThread，而不是工作区 ThreadMeta
            String expectedQqThreadId = QqBotService.computeThreadId("conn-qq-1", "private", "allowed-user");
            assertThat(qqBotService.getThread(expectedQqThreadId)).isNotNull();
            assertThat(store.listThreads().stream()
                    .filter(t -> t.getConnector() != null && "conn-qq-1".equals(t.getConnector().connectorId()))
                    .count()).isZero();

            // 停用连接器：停止客户端并置 disabled
            SettingsModels.ConnectorConfig disabled = new SettingsModels.ConnectorConfig(
                    cfg.id(), cfg.name(), cfg.platform(), false, false,
                    cfg.appId(), cfg.appSecret(), cfg.projectId(), cfg.model(), cfg.allowedUserIds(), cfg.ownerId()
            );
            s.setConnectors(List.of(disabled));
            store.saveSettings(s);
            connectorManagerService.applySettings(List.of(disabled));
            assertThat(stops.get()).isEqualTo(1);
            assertThat(connectorManagerService.getStatusesForOwner("admin"))
                    .anyMatch(st -> "conn-qq-1".equals(st.id()) && "disabled".equals(st.state()));

            // 飞书连接器工作区与所有者不匹配应拒绝
            SettingsModels.ConnectorConfig wrongOwner = new SettingsModels.ConnectorConfig(
                    "conn-bad", "Bad", "feishu", true, false,
                    "10002", "secret-2", project.id(), cfg.model(), List.of(), "another-admin"
            );
            assertThatThrownBy(() -> connectorManagerService.applySettings(List.of(wrongOwner)))
                    .isInstanceOf(IllegalArgumentException.class)
                    .hasMessageContaining("工作区与所有者不匹配");

            // 清理创建的测试 QQ 线程
            qqBotService.deleteThread(expectedQqThreadId);
        } finally {
            store.removeProject(project.id());
        }
    }

    private static void sendJson(HttpExchange ex, int status, String json) throws IOException {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream out = ex.getResponseBody()) {
            out.write(bytes);
        }
    }
}
