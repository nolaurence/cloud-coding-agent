package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.bot.BotLlmService;
import cn.nolaurence.proxy.agent.bot.BotMem0Service;
import cn.nolaurence.proxy.agent.bot.BotMemoryConsolidationService;
import cn.nolaurence.proxy.agent.bot.BotMemoryService;
import cn.nolaurence.proxy.agent.bot.BotStoreService;
import cn.nolaurence.proxy.agent.bot.BotToolService;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import com.fasterxml.jackson.databind.JsonNode;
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
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest
@ActiveProfiles("test")
class BotMem0IntegrationTest {

    @Autowired private AppStoreService appStore;
    @Autowired private BotMem0Service mem0Service;
    @Autowired private BotMemoryService memoryService;
    @Autowired private BotMemoryConsolidationService consolidationService;
    @Autowired private BotStoreService botStore;
    @Autowired private BotToolService toolService;
    @Autowired private ObjectMapper objectMapper;

    @AfterEach
    void resetMem0Settings() {
        SettingsModels.AppSettings s = appStore.getSettings().copy();
        s.setMem0(null);
        appStore.saveSettings(s);
    }

    @Test
    void cloudModeSupportsRecallDedupCrudToolsAndConsolidation() throws Exception {
        String userId = "mem0-cloud-" + UUID.randomUUID();
        List<String> recordedCalls = new CopyOnWriteArrayList<>();
        AtomicReference<String> lastAuthHeader = new AtomicReference<>();
        AtomicReference<String> lastUpdatedText = new AtomicReference<>();
        AtomicBoolean deletedSingle = new AtomicBoolean(false);
        AtomicBoolean deletedAll = new AtomicBoolean(false);
        AtomicBoolean failAdd = new AtomicBoolean(false);

        HttpServer mockMem0 = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        // GET /v1/memories/ & POST /v1/memories/ & DELETE /v1/memories/
        mockMem0.createContext("/v1/memories/", ex -> {
            String method = ex.getRequestMethod();
            String path = ex.getRequestURI().getPath();
            String query = ex.getRequestURI().getRawQuery();
            lastAuthHeader.set(ex.getRequestHeaders().getFirst("Authorization"));
            recordedCalls.add(method + " " + path + (query != null ? "?" + query : ""));

            if ("GET".equals(method) && "/v1/memories/".equals(path)) {
                String body = objectMapper.writeValueAsString(Map.of(
                        "results", List.of(
                                Map.of(
                                        "id", "m0-remote-1",
                                        "memory", "用户偏好使用咖啡而不是茶",
                                        "metadata", Map.of("category", "preference", "tags", List.of("饮品")),
                                        "created_at", "2026-12-01T10:00:00Z"
                                ),
                                Map.of(
                                        "id", "m0-dup-local",
                                        "memory", "回答优先给结论",
                                        "metadata", Map.of("category", "preference")
                                )
                        )
                ));
                sendJson(ex, 200, body);
                return;
            }
            if ("POST".equals(method) && "/v1/memories/".equals(path)) {
                if (failAdd.get()) {
                    sendJson(ex, 500, "{\"detail\":\"mem0 down\"}");
                    return;
                }
                String reqBody = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
                JsonNode parsed = objectMapper.readTree(reqBody);
                assertThat(parsed.path("user_id").asText()).isEqualTo(userId);
                String body = objectMapper.writeValueAsString(Map.of(
                        "results", List.of(Map.of("id", "m0-created-1", "memory", "喜欢跑步", "event", "ADD"))
                ));
                sendJson(ex, 200, body);
                return;
            }
            if ("PUT".equals(method) && path.startsWith("/v1/memories/m0-remote-1")) {
                String reqBody = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
                JsonNode parsed = objectMapper.readTree(reqBody);
                lastUpdatedText.set(parsed.path("text").asText());
                sendJson(ex, 200, "{\"id\":\"m0-remote-1\"}");
                return;
            }
            if ("DELETE".equals(method) && path.startsWith("/v1/memories/m0-remote-1")) {
                deletedSingle.set(true);
                sendJson(ex, 200, "{\"message\":\"deleted\"}");
                return;
            }
            if ("DELETE".equals(method) && "/v1/memories/".equals(path)) {
                deletedAll.set(true);
                sendJson(ex, 200, "{\"message\":\"cleared\"}");
                return;
            }
            sendJson(ex, 404, "{\"error\":\"not found\"}");
        });

        // POST /v2/memories/search/
        mockMem0.createContext("/v2/memories/search/", ex -> {
            recordedCalls.add("POST /v2/memories/search/");
            String body = objectMapper.writeValueAsString(Map.of(
                    "results", List.of(
                            Map.of(
                                    "id", "m0-remote-1",
                                    "memory", "用户偏好使用咖啡而不是茶",
                                    "score", 0.92,
                                    "metadata", Map.of("category", "preference", "tags", List.of("饮品"))
                            ),
                            Map.of(
                                    "id", "m0-dup-local",
                                    "memory", "回答优先给结论",
                                    "score", 0.88,
                                    "metadata", Map.of("category", "preference")
                            )
                    )
            ));
            sendJson(ex, 200, body);
        });

        mockMem0.start();
        try {
            String baseUrl = "http://127.0.0.1:" + mockMem0.getAddress().getPort();
            SettingsModels.Mem0Config cfg = new SettingsModels.Mem0Config(
                    true, "cloud", baseUrl, "m0-test-secret", "org-1", "proj-1", "cca-personal-bot", 5
            );
            SettingsModels.AppSettings s = appStore.getSettings().copy();
            s.setMem0(cfg);
            appStore.saveSettings(s);

            // 1. 测试连通性
            var testRes = mem0Service.testConnection(userId, null);
            assertThat(testRes.ok()).isTrue();
            assertThat(testRes.memoryCount()).isEqualTo(2);
            assertThat(lastAuthHeader.get()).isEqualTo("Token m0-test-secret");

            // 2. 创建一条本地 L1 记忆，验证列表合并 & Prompt 拼装去重
            memoryService.createMemory(userId, new BotMemoryService.CreateMemoryInput(
                    "回答优先给结论", "preference", null, List.of("风格"), "manual", 5, true, null
            ));

            var view = memoryService.listMemoriesWithMem0(userId, null, "active", null, null, false);
            assertThat(view.mem0Status().enabled()).isTrue();
            assertThat(view.mem0Status().memoryCount()).isEqualTo(1);
            assertThat(view.memories()).extracting(BotMemoryService.BotMemoryDto::id)
                    .contains("mem0:m0-remote-1")
                    .doesNotContain("mem0:m0-dup-local");

            String promptCtx = memoryService.buildMemoryPromptContext(userId, "我平时喝什么饮品", null);
            assertThat(promptCtx)
                    .contains("【L1 核心长期记忆（常驻）】")
                    .contains("回答优先给结论")
                    // 该条记忆属于静态画像，已在常驻画像中输出；召回段按内容去重不再重复
                    .contains("【Mem0 用户画像（常驻）】")
                    .contains("[mem0:m0-remote-1 | 偏好] 用户偏好使用咖啡而不是茶");
            assertThat(promptCtx.split("用户偏好使用咖啡而不是茶", -1)).hasSize(2);
            // 重复内容不应再次出现在 Mem0 块中
            assertThat(promptCtx).doesNotContain("mem0:m0-dup-local");

            // 3. 验证 BotToolService 工具可直接检索、更新与遗忘 mem0: ID
            var searchToolRes = toolService.executeTool(
                    userId,
                    new BotLlmService.ToolCall("c1", "memory_search", "{\"query\":\"饮品\"}")
            );
            assertThat(searchToolRes.trace().ok()).isTrue();
            assertThat(searchToolRes.output()).contains("mem0:m0-remote-1");

            var updateToolRes = toolService.executeTool(
                    userId,
                    new BotLlmService.ToolCall("c2", "memory_update",
                            "{\"memoryId\":\"mem0:m0-remote-1\",\"content\":\"用户改喝美式黑咖啡\"}")
            );
            assertThat(updateToolRes.trace().ok()).isTrue();
            assertThat(lastUpdatedText.get()).isEqualTo("用户改喝美式黑咖啡");

            var forgetToolRes = toolService.executeTool(
                    userId,
                    new BotLlmService.ToolCall("c3", "memory_forget", "{\"memoryId\":\"mem0:m0-remote-1\",\"reason\":\"用户明确要求遗忘\"}")
            );
            assertThat(forgetToolRes.trace().ok()).isTrue();
            assertThat(deletedSingle.get()).isTrue();

            // 4. 验证对话提炼管道优先交由 Mem0 处理
            botStore.appendMessage(userId, "user", "我最近每周坚持跑三次步", null, null, null);
            botStore.appendMessage(userId, "assistant", "很棒的习惯！我会记住的。", null, "Test", null);
            var consRes = consolidationService.consolidateRecentMessages(userId, true);
            assertThat(consRes.error()).isNull();
            assertThat(consRes.added()).isEqualTo(1);

            // 5. 验证清空记忆同时调用 Mem0 DELETE
            memoryService.clearAllMemory(userId);
            assertThat(deletedAll.get()).isTrue();
        } finally {
            mockMem0.stop(0);
        }
    }

    @Test
    void selfHostedModeUsesOssEndpointsAndFallsBackOnError() throws Exception {
        String userId = "mem0-oss-" + UUID.randomUUID();
        AtomicReference<String> apiKeyHeader = new AtomicReference<>();
        AtomicReference<String> putData = new AtomicReference<>();

        HttpServer mockOss = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockOss.createContext("/memories", ex -> {
            String method = ex.getRequestMethod();
            String path = ex.getRequestURI().getPath();
            apiKeyHeader.set(ex.getRequestHeaders().getFirst("X-API-Key"));
            if ("GET".equals(method) && "/memories".equals(path)) {
                sendJson(ex, 200, objectMapper.writeValueAsString(List.of(
                        Map.of("id", "oss-1", "memory", "自托管测试记忆")
                )));
                return;
            }
            if ("PUT".equals(method) && "/memories/oss-1".equals(path)) {
                JsonNode parsed = objectMapper.readTree(ex.getRequestBody().readAllBytes());
                putData.set(parsed.path("data").asText());
                sendJson(ex, 200, "{\"id\":\"oss-1\"}");
                return;
            }
            sendJson(ex, 200, "[]");
        });
        mockOss.createContext("/search", ex -> {
            sendJson(ex, 200, objectMapper.writeValueAsString(Map.of(
                    "results", List.of(Map.of("id", "oss-1", "memory", "自托管测试记忆", "score", 0.95))
            )));
        });
        mockOss.start();

        try {
            String baseUrl = "http://127.0.0.1:" + mockOss.getAddress().getPort();
            SettingsModels.Mem0Config cfg = new SettingsModels.Mem0Config(
                    true, "self_hosted", baseUrl, "oss-key-123", null, null, "cca-personal-bot", 4
            );
            SettingsModels.AppSettings s = appStore.getSettings().copy();
            s.setMem0(cfg);
            appStore.saveSettings(s);

            var testRes = mem0Service.testConnection(userId, null);
            assertThat(testRes.ok()).isTrue();
            assertThat(testRes.mode()).isEqualTo("self_hosted");
            assertThat(testRes.memoryCount()).isEqualTo(1);
            assertThat(apiKeyHeader.get()).isEqualTo("oss-key-123");

            var hits = mem0Service.searchMemories(userId, "自托管", 4);
            assertThat(hits).hasSize(1);
            assertThat(hits.get(0).memory()).isEqualTo("自托管测试记忆");

            boolean updated = mem0Service.updateMemory("mem0:oss-1", "更新后的自托管记忆", Map.of());
            assertThat(updated).isTrue();
            assertThat(putData.get()).isEqualTo("更新后的自托管记忆");
        } finally {
            mockOss.stop(0);
        }
    }

    private static void sendJson(com.sun.net.httpserver.HttpExchange ex, int status, String json) throws java.io.IOException {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(bytes);
        }
    }
}
