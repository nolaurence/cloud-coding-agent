package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.bot.BotMem0Service;
import cn.nolaurence.proxy.agent.bot.BotMemoryService;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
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
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Mem0 对标 Supermemory 的增强能力：常驻用户画像、召回增强（rerank / 关键词混合 / 阈值）、记忆过期。
 */
@SpringBootTest
@ActiveProfiles("test")
class BotMem0EnhancementsTest {

    @Autowired private AppStoreService appStore;
    @Autowired private BotMem0Service mem0Service;
    @Autowired private BotMemoryService memoryService;
    @Autowired private ObjectMapper objectMapper;

    @AfterEach
    void resetMem0Settings() {
        SettingsModels.AppSettings s = appStore.getSettings().copy();
        s.setMem0(null);
        appStore.saveSettings(s);
    }

    @Test
    void cloudProfileRetrievalTuningAndExpiry() throws Exception {
        String userId = "mem0-enh-" + UUID.randomUUID();
        long now = System.currentTimeMillis();
        String recent = Instant.ofEpochMilli(now).toString();
        String stale = Instant.parse("2025-01-01T00:00:00Z").toString();
        String past = String.valueOf(now - 3_600_000L);

        AtomicInteger listCalls = new AtomicInteger();
        AtomicReference<JsonNode> searchBody = new AtomicReference<>();
        AtomicReference<JsonNode> addBody = new AtomicReference<>();

        HttpServer mock = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mock.createContext("/v1/memories/", ex -> {
            String method = ex.getRequestMethod();
            if ("GET".equals(method)) {
                listCalls.incrementAndGet();
                sendJson(ex, 200, objectMapper.writeValueAsString(Map.of("results", List.of(
                        Map.of("id", "p1", "memory", "用户是后端工程师，偏好简洁回答",
                                "metadata", Map.of("category", "profile"), "updated_at", stale),
                        Map.of("id", "d1", "memory", "正在重构记忆模块",
                                "metadata", Map.of("category", "task"), "updated_at", recent),
                        Map.of("id", "x1", "memory", "本周临时住在酒店",
                                "metadata", Map.of("category", "fact", "expires_at", Long.parseLong(past)),
                                "updated_at", recent),
                        Map.of("id", "old1", "memory", "去年去过东京",
                                "metadata", Map.of("category", "fact"), "updated_at", stale)
                ))));
                return;
            }
            if ("POST".equals(method)) {
                addBody.set(objectMapper.readTree(ex.getRequestBody().readAllBytes()));
                sendJson(ex, 200, "{\"results\":[{\"id\":\"new1\",\"memory\":\"x\",\"event\":\"ADD\"}]}");
                return;
            }
            sendJson(ex, 404, "{}");
        });
        mock.createContext("/v2/memories/search/", ex -> {
            searchBody.set(objectMapper.readTree(ex.getRequestBody().readAllBytes()));
            sendJson(ex, 200, objectMapper.writeValueAsString(Map.of("results", List.of(
                    Map.of("id", "s1", "memory", "高相关", "score", 0.9),
                    Map.of("id", "s2", "memory", "低相关", "score", 0.2)
            ))));
        });
        mock.start();
        try {
            String baseUrl = "http://127.0.0.1:" + mock.getAddress().getPort();
            saveCfg(new SettingsModels.Mem0Config(
                    true, "cloud", baseUrl, "k", null, null, "cca-personal-bot", 5,
                    true, true, 0.5, true));

            // 召回增强：参数下发 + 客户端阈值过滤
            var hits = mem0Service.searchMemories(userId, "查询", 5);
            JsonNode sb = searchBody.get();
            assertThat(sb.path("rerank").asBoolean()).isTrue();
            assertThat(sb.path("keyword_search").asBoolean()).isTrue();
            assertThat(sb.path("threshold").asDouble()).isEqualTo(0.5);
            assertThat(hits).extracting(BotMem0Service.Mem0Record::id).containsExactly("s1");

            // 画像：静态 / 动态拆分，已过期与陈旧普通事实被排除，且命中缓存
            var profile = mem0Service.getUserProfile(userId);
            assertThat(profile.staticFacts()).extracting(BotMem0Service.Mem0Record::id).containsExactly("p1");
            assertThat(profile.dynamicFacts()).extracting(BotMem0Service.Mem0Record::id).containsExactly("d1");
            mem0Service.getUserProfile(userId);
            assertThat(listCalls.get()).isEqualTo(1);

            // 画像常驻注入 System Prompt（与本轮 query 无关）
            String ctx = memoryService.buildMemoryPromptContext(userId, null, null);
            assertThat(ctx).contains("【Mem0 用户画像（常驻）】")
                    .contains("长期画像与偏好：")
                    .contains("用户是后端工程师，偏好简洁回答")
                    .contains("近期动态：")
                    .contains("正在重构记忆模块")
                    .doesNotContain("本周临时住在酒店")
                    .doesNotContain("去年去过东京");

            // 过期：Cloud 下发 expiration_date，并在 metadata 记录毫秒时间戳；写入后画像缓存失效
            long expiresAt = now + 7L * 24 * 3600 * 1000;
            int before = listCalls.get();
            var addRes = mem0Service.addDirectMemory(userId, "临时事项", Map.of("category", "task"), expiresAt);
            assertThat(addRes.ok()).isTrue();
            assertThat(addBody.get().path("expiration_date").asText())
                    .isEqualTo(Instant.ofEpochMilli(expiresAt).toString().substring(0, 10));
            assertThat(addBody.get().path("metadata").path("expires_at").asLong()).isEqualTo(expiresAt);
            mem0Service.getUserProfile(userId);
            assertThat(listCalls.get()).isEqualTo(before + 1);

            // 画像开关关闭后不再注入
            saveCfg(new SettingsModels.Mem0Config(
                    true, "cloud", baseUrl, "k", null, null, "cca-personal-bot", 5,
                    null, null, null, false));
            assertThat(mem0Service.getUserProfile(userId).isEmpty()).isTrue();
            assertThat(memoryService.buildMemoryPromptContext(userId, null, null))
                    .doesNotContain("【Mem0 用户画像（常驻）】");
        } finally {
            mock.stop(0);
        }
    }

    @Test
    void selfHostedAppliesClientSideThresholdAndOmitsCloudOnlyParams() throws Exception {
        String userId = "mem0-enh-oss-" + UUID.randomUUID();
        AtomicReference<JsonNode> searchBody = new AtomicReference<>();
        AtomicReference<JsonNode> addBody = new AtomicReference<>();

        HttpServer mock = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mock.createContext("/search", ex -> {
            searchBody.set(objectMapper.readTree(ex.getRequestBody().readAllBytes()));
            sendJson(ex, 200, objectMapper.writeValueAsString(Map.of("results", List.of(
                    Map.of("id", "a", "memory", "保留", "score", 0.8),
                    Map.of("id", "b", "memory", "过滤", "score", 0.1)
            ))));
        });
        mock.createContext("/memories", ex -> {
            if ("POST".equals(ex.getRequestMethod())) {
                addBody.set(objectMapper.readTree(ex.getRequestBody().readAllBytes()));
                sendJson(ex, 200, "{\"results\":[]}");
                return;
            }
            sendJson(ex, 200, "[]");
        });
        mock.start();
        try {
            String baseUrl = "http://127.0.0.1:" + mock.getAddress().getPort();
            saveCfg(new SettingsModels.Mem0Config(
                    true, "self_hosted", baseUrl, null, null, null, "cca-personal-bot", 5,
                    true, true, 0.3, true));

            var hits = mem0Service.searchMemories(userId, "q", 5);
            assertThat(hits).extracting(BotMem0Service.Mem0Record::id).containsExactly("a");
            assertThat(searchBody.get().has("rerank")).isFalse();
            assertThat(searchBody.get().has("threshold")).isFalse();

            long expiresAt = System.currentTimeMillis() + 3_600_000L;
            mem0Service.addDirectMemory(userId, "临时", Map.of(), expiresAt);
            assertThat(addBody.get().has("expiration_date")).isFalse();
            assertThat(addBody.get().path("metadata").path("expires_at").asLong()).isEqualTo(expiresAt);
        } finally {
            mock.stop(0);
        }
    }

    private void saveCfg(SettingsModels.Mem0Config cfg) {
        SettingsModels.AppSettings s = appStore.getSettings().copy();
        s.setMem0(cfg);
        appStore.saveSettings(s);
    }

    private static void sendJson(HttpExchange ex, int status, String json) throws IOException {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(bytes);
        }
    }
}
