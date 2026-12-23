package cn.nolaurence.proxy.agent;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.http.*;
import org.springframework.test.context.ActiveProfiles;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
class M1EndToEndTest {

    @LocalServerPort
    private int port;

    @Autowired
    private TestRestTemplate restTemplate;

    @Autowired
    private ObjectMapper objectMapper;

    @Test
    void restAuthAdminAndWsFlowWorkEndToEnd() throws Exception {
        // 1. /health
        ResponseEntity<JsonNode> health = restTemplate.getForEntity("/health", JsonNode.class);
        assertThat(health.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(health.getBody().path("ok").asBoolean()).isTrue();

        // 2. Login as bootstrap admin
        ResponseEntity<JsonNode> loginResp = restTemplate.postForEntity(
                "/api/auth/login",
                Map.of("username", "admin", "password", "admin123"),
                JsonNode.class
        );
        assertThat(loginResp.getStatusCode()).isEqualTo(HttpStatus.OK);
        String adminToken = loginResp.getBody().path("token").asText();
        assertThat(adminToken).contains(".");
        assertThat(loginResp.getBody().path("user").path("role").asText()).isEqualTo("admin");

        // 3. /api/auth/me
        HttpHeaders adminHeaders = new HttpHeaders();
        adminHeaders.setBearerAuth(adminToken);
        ResponseEntity<JsonNode> meResp = restTemplate.exchange(
                "/api/auth/me", HttpMethod.GET, new HttpEntity<>(adminHeaders), JsonNode.class
        );
        assertThat(meResp.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(meResp.getBody().path("user").path("username").asText()).isEqualTo("admin");

        // 4. Enable invite-only registration, create invite, register user
        ResponseEntity<JsonNode> regPut = restTemplate.exchange(
                "/api/admin/registration",
                HttpMethod.PUT,
                new HttpEntity<>(Map.of("inviteRequired", true), adminHeaders),
                JsonNode.class
        );
        assertThat(regPut.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(regPut.getBody().path("inviteRequired").asBoolean()).isTrue();

        // Register without invite fails
        ResponseEntity<JsonNode> badReg = restTemplate.postForEntity(
                "/api/auth/register",
                Map.of("username", "alice", "password", "secret123"),
                JsonNode.class
        );
        assertThat(badReg.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST);
        assertThat(badReg.getBody().path("error").asText()).contains("邀请码");

        // Create invite & register alice
        ResponseEntity<JsonNode> inviteResp = restTemplate.exchange(
                "/api/admin/invites", HttpMethod.POST, new HttpEntity<>(adminHeaders), JsonNode.class
        );
        assertThat(inviteResp.getStatusCode()).isEqualTo(HttpStatus.OK);
        String inviteCode = inviteResp.getBody().path("code").asText();

        ResponseEntity<JsonNode> aliceReg = restTemplate.postForEntity(
                "/api/auth/register",
                Map.of("username", "alice", "password", "secret123", "inviteCode", inviteCode),
                JsonNode.class
        );
        assertThat(aliceReg.getStatusCode()).isEqualTo(HttpStatus.OK);
        String aliceToken = aliceReg.getBody().path("token").asText();

        // 5. WebSocket with invalid token closes with 4401 after auth.error
        TestWsClient invalidWs = TestWsClient.connect(port, "invalid.token");
        String authErrRaw = invalidWs.nextMessage(5);
        JsonNode authErr = objectMapper.readTree(authErrRaw);
        assertThat(authErr.path("type").asText()).isEqualTo("auth.error");
        assertThat(invalidWs.closeCode.get(5, TimeUnit.SECONDS)).isEqualTo(4401);

        // 6. Admin WebSocket: shell.subscribe -> workspace.create -> settings.update -> models.list -> workspace.remove
        TestWsClient adminWs = TestWsClient.connect(port, adminToken);
        adminWs.send(Map.of("id", "req-1", "type", "shell.subscribe"), objectMapper);
        JsonNode reply1 = waitForReply(adminWs, "req-1");
        assertThat(reply1.path("ok").asBoolean()).isTrue();

        adminWs.send(Map.of("id", "req-2", "type", "workspace.create", "name", "Java Demo"), objectMapper);
        JsonNode reply2 = waitForReply(adminWs, "req-2");
        assertThat(reply2.path("ok").asBoolean()).isTrue();
        String projectId = reply2.path("data").path("id").asText();
        assertThat(projectId).isNotBlank();

        Map<String, Object> newSettings = Map.of(
                "providers", List.of(Map.of(
                        "id", "openai-main",
                        "name", "OpenAI",
                        "type", "openai",
                        "baseUrl", "https://api.openai.com/v1",
                        "apiKey", "sk-secret-key",
                        "models", List.of(Map.of("id", "gpt-5.4", "name", "GPT 5.4"))
                )),
                "imageGenerationEnabled", true,
                "connectors", List.of(),
                "mcpServers", List.of(),
                "skillDirectories", List.of(),
                "disabledSkills", List.of()
        );
        adminWs.send(Map.of("id", "req-3", "type", "settings.update", "settings", newSettings), objectMapper);
        assertThat(waitForReply(adminWs, "req-3").path("ok").asBoolean()).isTrue();

        adminWs.send(Map.of("id", "req-4", "type", "models.list"), objectMapper);
        JsonNode modelsReply = waitForReply(adminWs, "req-4");
        assertThat(modelsReply.path("ok").asBoolean()).isTrue();
        assertThat(modelsReply.path("data")).hasSize(1);
        assertThat(modelsReply.path("data").get(0).path("label").asText()).isEqualTo("OpenAI / GPT 5.4");
        assertThat(modelsReply.path("data").get(0).path("supportedReasoningEfforts")).hasSize(5);

        // 6b. QQ connector saves cleanly without workspace (projectId=""), while Feishu still requires workspace
        Map<String, Object> qqConnector = Map.of(
                "id", "conn-qq-1",
                "name", "qq",
                "platform", "qq",
                "enabled", false,
                "preRelease", false,
                "appId", "102905218",
                "appSecret", "qq-secret-1",
                "projectId", "",
                "model", Map.of("providerId", "openai-main", "modelId", "gpt-5.4"),
                "allowedUserIds", List.of()
        );
        Map<String, Object> qqSettings = new java.util.LinkedHashMap<>(newSettings);
        qqSettings.put("connectors", List.of(qqConnector));
        adminWs.send(Map.of("id", "req-qq-save", "type", "settings.update", "settings", qqSettings), objectMapper);
        assertThat(waitForReply(adminWs, "req-qq-save").path("ok").asBoolean()).isTrue();

        Map<String, Object> feishuWithoutProject = Map.of(
                "id", "conn-feishu-1",
                "name", "feishu",
                "platform", "feishu",
                "enabled", false,
                "preRelease", false,
                "appId", "cli_xxx",
                "appSecret", "feishu-secret-1",
                "projectId", "",
                "model", Map.of("providerId", "openai-main", "modelId", "gpt-5.4"),
                "allowedUserIds", List.of()
        );
        Map<String, Object> badFeishuSettings = new java.util.LinkedHashMap<>(newSettings);
        badFeishuSettings.put("connectors", List.of(feishuWithoutProject));
        adminWs.send(Map.of("id", "req-feishu-bad", "type", "settings.update", "settings", badFeishuSettings), objectMapper);
        JsonNode badFeishuReply = waitForReply(adminWs, "req-feishu-bad");
        assertThat(badFeishuReply.path("ok").asBoolean()).isFalse();
        assertThat(badFeishuReply.path("error").asText()).contains("工作区必填");

        // 7. Regular user alice gets sanitized settings (no apiKey)
        TestWsClient aliceWs = TestWsClient.connect(port, aliceToken);
        aliceWs.send(Map.of("id", "a-1", "type", "settings.get"), objectMapper);
        JsonNode aliceSettings = waitForReply(aliceWs, "a-1");
        assertThat(aliceSettings.path("ok").asBoolean()).isTrue();
        assertThat(aliceSettings.path("data").path("providers").get(0).has("apiKey")).isFalse();

        // Cleanup workspace (QQ connector without workspace should not block removing project)
        adminWs.send(Map.of("id", "req-5", "type", "workspace.remove", "projectId", projectId), objectMapper);
        assertThat(waitForReply(adminWs, "req-5").path("ok").asBoolean()).isTrue();

        // Clear test connector
        adminWs.send(Map.of("id", "req-6", "type", "settings.update", "settings", newSettings), objectMapper);
        assertThat(waitForReply(adminWs, "req-6").path("ok").asBoolean()).isTrue();

        adminWs.close();
        aliceWs.close();
    }

    private JsonNode waitForReply(TestWsClient client, String id) throws Exception {
        long deadline = System.currentTimeMillis() + 5000;
        while (System.currentTimeMillis() < deadline) {
            String raw = client.nextMessage(2);
            JsonNode node = objectMapper.readTree(raw);
            if ("reply".equals(node.path("type").asText()) && id.equals(node.path("id").asText())) {
                return node;
            }
        }
        throw new AssertionError("Timed out waiting for reply id=" + id);
    }

    private static class TestWsClient {
        private final WebSocket socket;
        private final BlockingQueue<String> messages = new LinkedBlockingQueue<>();
        private final CompletableFuture<Integer> closeCode = new CompletableFuture<>();
        private final StringBuilder partial = new StringBuilder();

        private TestWsClient(WebSocket socket) {
            this.socket = socket;
        }

        static TestWsClient connect(int port, String token) throws Exception {
            TestWsClient[] holder = new TestWsClient[1];
            BlockingQueue<String> queue = new LinkedBlockingQueue<>();
            CompletableFuture<Integer> closeFuture = new CompletableFuture<>();
            StringBuilder buffer = new StringBuilder();

            WebSocket ws = HttpClient.newHttpClient()
                    .newWebSocketBuilder()
                    .buildAsync(URI.create("ws://127.0.0.1:" + port + "/ws?token=" + token), new WebSocket.Listener() {
                        @Override
                        public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
                            buffer.append(data);
                            if (last) {
                                queue.offer(buffer.toString());
                                buffer.setLength(0);
                            }
                            webSocket.request(1);
                            return null;
                        }

                        @Override
                        public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
                            closeFuture.complete(statusCode);
                            return null;
                        }
                    })
                    .get(5, TimeUnit.SECONDS);

            TestWsClient client = new TestWsClient(ws);
            client.messages.addAll(queue);
            holder[0] = client;
            // rewire via subclass? Let's keep direct queues on instance instead
            return new DirectTestWsClient(ws, queue, closeFuture);
        }

        void send(Object payload, ObjectMapper mapper) throws Exception {
            socket.sendText(mapper.writeValueAsString(payload), true).get(5, TimeUnit.SECONDS);
        }

        String nextMessage(long timeoutSeconds) throws Exception {
            String msg = messages.poll(timeoutSeconds, TimeUnit.SECONDS);
            if (msg == null) {
                throw new AssertionError("Timed out waiting for WebSocket message");
            }
            return msg;
        }

        void close() {
            socket.sendClose(WebSocket.NORMAL_CLOSURE, "done");
        }
    }

    private static class DirectTestWsClient extends TestWsClient {
        private final BlockingQueue<String> liveQueue;
        private final CompletableFuture<Integer> liveClose;

        DirectTestWsClient(WebSocket socket, BlockingQueue<String> queue, CompletableFuture<Integer> close) {
            super(socket);
            this.liveQueue = queue;
            this.liveClose = close;
            close.whenComplete((code, err) -> {
                if (code != null) super.closeCode.complete(code);
            });
        }

        @Override
        String nextMessage(long timeoutSeconds) throws Exception {
            String msg = liveQueue.poll(timeoutSeconds, TimeUnit.SECONDS);
            if (msg == null) {
                throw new AssertionError("Timed out waiting for WebSocket message");
            }
            return msg;
        }
    }
}
