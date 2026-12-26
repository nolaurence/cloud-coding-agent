package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.auth.AuthService;
import cn.nolaurence.proxy.agent.bot.BotController;
import cn.nolaurence.proxy.agent.bot.BotLlmService;
import cn.nolaurence.proxy.agent.bot.BotMemoryConsolidationService;
import cn.nolaurence.proxy.agent.bot.BotMemoryService;
import cn.nolaurence.proxy.agent.bot.BotStoreService;
import cn.nolaurence.proxy.agent.bot.BotToolService;
import cn.nolaurence.proxy.agent.persistence.entity.BotConversationEntity;
import cn.nolaurence.proxy.agent.persistence.entity.BotMessageEntity;
import cn.nolaurence.proxy.agent.persistence.mapper.BotMessageMapper;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.workspace.WorkspaceProjectService;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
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
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest
@ActiveProfiles("test")
class BotMemorySystemTest {

    @Autowired private BotMemoryService memoryService;
    @Autowired private BotMemoryConsolidationService consolidationService;
    @Autowired private BotStoreService botStore;
    @Autowired private BotLlmService botLlm;
    @Autowired private BotToolService toolService;
    @Autowired private BotController botController;
    @Autowired private BotMessageMapper messageMapper;
    @Autowired private AppStoreService appStore;
    @Autowired private WorkspaceProjectService workspaceService;
    @Autowired private AuthService authService;
    @Autowired private ObjectMapper objectMapper;

    @Test
    void crudExpirationSupersedeAndHybridRetrievalWorkEndToEnd() {
        String userId = "mem-u-" + UUID.randomUUID();
        var project = workspaceService.createUserWorkspace(userId, "demo-java-app");

        // 1. 创建多分类记忆（含置顶、工作区绑定、已过期）
        var pref = memoryService.createMemory(userId, new BotMemoryService.CreateMemoryInput(
                "回答优先给结论，使用简洁中文", "preference", null, List.of("风格", "中文"), "manual", 5, true, null
        ));
        var projMem = memoryService.createMemory(userId, new BotMemoryService.CreateMemoryInput(
                "demo-java-app 使用 Spring Boot 3 + MyBatis + Flyway，MySQL 主存储", "project", project.id(),
                List.of("server-java", "MySQL", "Flyway"), "explicit", 3, false, null
        ));
        var expired = memoryService.createMemory(userId, new BotMemoryService.CreateMemoryInput(
                "明天临时封网维护", "task", null, List.of("临时"), "explicit", 3, false,
                System.currentTimeMillis() - 60_000L
        ));

        // 2. 过期记忆在默认列表与检索中自动隐藏，但按 ID 点查仍可见
        List<BotMemoryService.BotMemoryDto> active = memoryService.listMemories(userId, null, "active", null, null, false);
        assertThat(active).extracting(BotMemoryService.BotMemoryDto::id)
                .containsExactlyInAnyOrder(pref.id(), projMem.id())
                .doesNotContain(expired.id());
        assertThat(memoryService.getMemory(userId, expired.id())).isNotNull();

        // 3. 中英文混合检索命中工作区记忆并记录访问次数
        var hits = memoryService.searchMemories(userId, "MySQL Flyway 部署方案", null, project.id(), 5, true);
        assertThat(hits).isNotEmpty();
        assertThat(hits.get(0).memory().id()).isEqualTo(projMem.id());
        assertThat(memoryService.getMemory(userId, projMem.id()).accessCount()).isEqualTo(1L);

        // 4. L3 归档 + L1/L2/L3 完整 Prompt 拼装（去重不重复注入）
        memoryService.createEpisode(userId, new BotMemoryService.CreateEpisodeInput(
                System.currentTimeMillis() - 3 * 24 * 3600_000L,
                System.currentTimeMillis() - 2 * 24 * 3600_000L,
                "讨论个人助手多级记忆架构",
                "决定放弃引入 Qdrant/Mem0 Sidecar，采用 Java + MySQL 自研四级记忆。",
                12,
                List.of(project.id()),
                List.of()
        ));
        String promptContext = memoryService.buildMemoryPromptContext(userId, "帮我看下 MySQL Flyway 配置", null);
        assertThat(promptContext)
                .contains("L1 核心长期记忆")
                .contains(pref.content())
                .contains("L2 本轮相关记忆召回")
                .contains(projMem.content())
                .contains("L3 近期历史对话归档索引")
                .contains("讨论个人助手多级记忆架构");

        // 5. 版本覆盖链（supersedeMemory）
        var v2 = memoryService.supersedeMemory(userId, pref.id(), new BotMemoryService.CreateMemoryInput(
                "回答优先给结论，复杂方案附带对比表格", "preference", null, List.of("风格", "表格"), "explicit", 5, true, null
        ));
        var oldRefreshed = memoryService.getMemory(userId, pref.id());
        assertThat(oldRefreshed.status()).isEqualTo("superseded");
        assertThat(oldRefreshed.supersededBy()).isEqualTo(v2.id());
        assertThat(oldRefreshed.pinned()).isFalse();
        assertThat(v2.status()).isEqualTo("active");
    }

    @Test
    void consolidationAppliesAddUpdateInvalidateAndFiltersCronNoise() throws Exception {
        String userId = "cons-u-" + UUID.randomUUID();
        var oldPref = memoryService.createMemory(userId, new BotMemoryService.CreateMemoryInput(
                "后端主要开发 Node.js 服务", "profile", null, List.of("Node"), "extracted", 3, false, null
        ));
        var obsoleteTask = memoryService.createMemory(userId, new BotMemoryService.CreateMemoryInput(
                "本周需要调研 Mem0 引擎", "task", null, List.of("Mem0"), "extracted", 3, false, null
        ));

        AtomicReference<String> capturedReqBody = new AtomicReference<>();
        HttpServer mockLlm = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockLlm.createContext("/v1/chat/completions", ex -> {
            String reqBody = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            capturedReqBody.set(reqBody);
            String actionsJson = objectMapper.writeValueAsString(Map.of(
                    "actions", List.of(
                            Map.of(
                                    "action", "UPDATE",
                                    "targetId", oldPref.id(),
                                    "category", "profile",
                                    "content", "后端以 Java (Spring Boot) 为主，不再维护 Node 服务",
                                    "tags", List.of("Java", "Spring Boot"),
                                    "importance", 4,
                                    "pinned", true
                            ),
                            Map.of(
                                    "action", "INVALIDATE",
                                    "targetId", obsoleteTask.id()
                            ),
                            Map.of(
                                    "action", "ADD",
                                    "category", "preference",
                                    "content", "代码审查时希望直接指出潜在并发问题",
                                    "tags", List.of("CodeReview", "并发"),
                                    "importance", 4,
                                    "pinned", false
                            )
                    )
            ));
            String resp = objectMapper.writeValueAsString(Map.of(
                    "choices", List.of(Map.of("message", Map.of("role", "assistant", "content", actionsJson)))
            ));
            byte[] bytes = resp.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
            ex.sendResponseHeaders(200, bytes.length);
            try (OutputStream out = ex.getResponseBody()) {
                out.write(bytes);
            }
        });
        mockLlm.start();

        try {
            String providerId = "p-mem-cons-" + UUID.randomUUID();
            registerMockProvider(providerId, mockLlm.getAddress().getPort(), "completions");
            botStore.setModel(userId, new BotStoreService.BotModelSelection(providerId, "mock-mem-model"));

            // 写入正常对话 + 一条 Cron 推送噪音
            botStore.appendMessage(userId, "user", "以后用 Java 为主后端了，Mem0 已经调研完了。代码审查直接指并发问题。", null, null, null);
            botStore.appendMessage(userId, "assistant", "好的，已了解。", null, "Mock", null);
            botStore.appendMessage(userId, "assistant", "【每日早报】今日 AI 圈大新闻 CRON_NOISE_TOKEN", null, "Mock",
                    Map.of("kind", "cron", "cron", Map.of("jobId", "c1", "jobName", "早报")));

            var result = consolidationService.consolidateRecentMessages(userId, true);
            assertThat(result.error()).isNull();
            assertThat(result.added()).isEqualTo(1);
            assertThat(result.updated()).isEqualTo(1);
            assertThat(result.invalidated()).isEqualTo(1);

            // Cron 推送内容严禁送入记忆提炼
            assertThat(capturedReqBody.get()).doesNotContain("CRON_NOISE_TOKEN");

            // 验证更新与归档状态
            assertThat(memoryService.getMemory(userId, oldPref.id()).status()).isEqualTo("superseded");
            assertThat(memoryService.getMemory(userId, obsoleteTask.id()).status()).isEqualTo("archived");
            var active = memoryService.listMemories(userId, null, "active", null, null, false);
            assertThat(active).extracting(BotMemoryService.BotMemoryDto::content)
                    .contains("后端以 Java (Spring Boot) 为主，不再维护 Node 服务", "代码审查时希望直接指出潜在并发问题");

            // 水位线已推进，重复调用不再重复处理
            var secondRun = consolidationService.consolidateRecentMessages(userId, true);
            assertThat(secondRun.processedMessages()).isEqualTo(0);
        } finally {
            mockLlm.stop(0);
        }
    }

    @Test
    void fortyEightHourCompactionPreservesMessagesAndAdvancesWatermark() {
        String userId = "comp-u-" + UUID.randomUUID();
        long now = System.currentTimeMillis();
        long oldTs = now - (BotStoreService.BOT_MESSAGE_RETENTION_MS + 3600_000L);

        // 直接插入 2 条 48h 之前的过期消息和 1 条近期消息（不依赖 LLM，验证离线回退同样安全归档）
        BotMessageEntity old1 = new BotMessageEntity();
        old1.setId("old_msg_1_" + UUID.randomUUID());
        old1.setUserId(userId);
        old1.setRole("user");
        old1.setContent("我们确定周五发布 2.0 版本，数据库迁移脚本先在预发验证。");
        old1.setCreatedAt(oldTs);
        messageMapper.upsert(old1);

        BotMessageEntity old2 = new BotMessageEntity();
        old2.setId("old_msg_2_" + UUID.randomUUID());
        old2.setUserId(userId);
        old2.setRole("assistant");
        old2.setContent("已记下周五发版与预发验证 Flyway 的计划。");
        old2.setCreatedAt(oldTs + 5_000L);
        messageMapper.upsert(old2);

        botStore.setAutoExtract(userId, false);
        var recent = botStore.appendMessage(userId, "user", "今天的活跃消息应该保留", null, null, null);

        var compaction = consolidationService.compactExpiredMessages(userId, now, BotStoreService.BOT_MESSAGE_RETENTION_MS);
        assertThat(compaction.compactedCount()).isEqualTo(2);
        assertThat(compaction.episode()).isNotNull();
        assertThat(compaction.episode().messageCount()).isEqualTo(2);
        assertThat(compaction.episode().summary()).contains("周五发布 2.0 版本");

        // 48h 压缩不删除对话流原文，用户仍可向上翻看完整历史消息
        var allMessages = botStore.listMessages(userId);
        assertThat(allMessages).extracting(BotStoreService.BotMessageDto::id)
                .containsExactly(old1.getId(), old2.getId(), recent.id());

        // 水位线已推进到最后一条被压缩消息的时间戳，重复执行不会重复压缩
        BotConversationEntity conv = botStore.getOrCreateConversation(userId);
        assertThat(conv.getCompactedCount()).isEqualTo(2L);
        assertThat(conv.getCompactedUntilAt()).isEqualTo(old2.getCreatedAt());

        var secondRun = consolidationService.compactExpiredMessages(userId, now, BotStoreService.BOT_MESSAGE_RETENTION_MS);
        assertThat(secondRun.compactedCount()).isEqualTo(0);
        assertThat(botStore.listUsersWithExpiredMessages(now - BotStoreService.BOT_MESSAGE_RETENTION_MS))
                .doesNotContain(userId);

        // 模型工作上下文仅保留水位线之后的未压缩消息
        var workingContext = BotLlmService.selectWorkingContextMessages(allMessages, conv.getCompactedUntilAt());
        assertThat(workingContext).extracting(BotStoreService.BotMessageDto::id).containsExactly(recent.id());

        // L3 情节归档可检索
        var episodes = memoryService.searchEpisodes(userId, "Flyway 发版", 5);
        assertThat(episodes).hasSize(1);
    }

    @Test
    void toolLoopExecutesMemorySaveAndPersistsImmediately() throws Exception {
        String userId = "tool-u-" + UUID.randomUUID();
        AtomicInteger round = new AtomicInteger(0);
        HttpServer mockLlm = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockLlm.createContext("/v1/chat/completions", ex -> {
            int current = round.incrementAndGet();
            String sse;
            if (current == 1) {
                String argsJson = "{\"content\":\"用户偏好使用中文并优先给出结论\",\"category\":\"preference\",\"pinned\":true,\"tags\":[\"偏好\"]}";
                String chunk = objectMapper.writeValueAsString(Map.of(
                        "choices", List.of(Map.of(
                                "delta", Map.of(
                                        "tool_calls", List.of(Map.of(
                                                "index", 0,
                                                "id", "call_mem_1",
                                                "type", "function",
                                                "function", Map.of("name", "memory_save", "arguments", argsJson)
                                        ))
                                )
                        ))
                ));
                sse = "data: " + chunk + "\n\ndata: [DONE]\n\n";
            } else {
                String chunk = objectMapper.writeValueAsString(Map.of(
                        "choices", List.of(Map.of("delta", Map.of("content", "好的，已经记住你的偏好！")))
                ));
                sse = "data: " + chunk + "\n\ndata: [DONE]\n\n";
            }
            byte[] bytes = sse.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
            ex.sendResponseHeaders(200, bytes.length);
            try (OutputStream out = ex.getResponseBody()) {
                out.write(bytes);
            }
        });
        mockLlm.start();

        try {
            String providerId = "p-mem-tool-" + UUID.randomUUID();
            registerMockProvider(providerId, mockLlm.getAddress().getPort(), "completions");
            var target = botLlm.resolveTarget(new BotStoreService.BotModelSelection(providerId, "mock-mem-model"), null);
            assertThat(target).isNotNull();

            var userMsg = new BotStoreService.BotMessageDto("m1", userId, "user", "记住我偏好中文并先给结论", null, null, null, System.currentTimeMillis());
            StringBuilder streamed = new StringBuilder();
            var turn = botLlm.streamTurnWithTools(
                    target,
                    BotLlmService.buildBotSystemPrompt("", true, false, null),
                    List.of(userMsg),
                    toolService.getToolDefinitions(true),
                    call -> toolService.executeTool(userId, call),
                    new BotLlmService.TurnCallbacks() {
                        @Override
                        public void onDelta(String delta) {
                            streamed.append(delta);
                        }

                        @Override
                        public void onReasoning(String delta) {}
                    },
                    new AtomicBoolean(false)
            );

            assertThat(turn.memoryMutated()).isTrue();
            assertThat(turn.tools()).hasSize(1);
            assertThat(turn.tools().get(0).name()).isEqualTo("memory_save");
            assertThat(turn.tools().get(0).ok()).isTrue();
            assertThat(streamed.toString()).contains("已经记住你的偏好");

            var saved = memoryService.listMemories(userId, "preference", "active", null, null, false);
            assertThat(saved).hasSize(1);
            assertThat(saved.get(0).source()).isEqualTo("explicit");
            assertThat(saved.get(0).pinned()).isTrue();
        } finally {
            mockLlm.stop(0);
        }
    }

    @Test
    void botControllerMemoryEndpointsWorkWithAuth() {
        String token = authService.issueToken(authService.verifyUser("admin", "admin123"));
        String authHeader = "Bearer " + token;

        // Clear first for clean state
        botController.clearMemory(authHeader);

        var created = botController.createMemory(authHeader, new BotController.CreateMemoryPayload(
                "习惯使用 JetBrains IDEA 调试 Spring Boot", "fact", null, List.of("IDEA"), 4, true, null
        ));
        BotMemoryService.BotMemoryDto mem = (BotMemoryService.BotMemoryDto) created.get("memory");
        assertThat(mem.content()).contains("JetBrains IDEA");

        var list = botController.listMemories(authHeader, null, "active", null, "IDEA", false);
        @SuppressWarnings("unchecked")
        List<BotMemoryService.BotMemoryDto> items = (List<BotMemoryService.BotMemoryDto>) list.get("memories");
        assertThat(items).extracting(BotMemoryService.BotMemoryDto::id).contains(mem.id());

        var settingsRes = botController.updateMemorySettings(authHeader, new BotController.MemorySettingsPayload(false));
        assertThat(settingsRes.get("autoExtract")).isEqualTo(false);
        botController.updateMemorySettings(authHeader, new BotController.MemorySettingsPayload(true));

        botController.deleteMemory(authHeader, mem.id(), "1");
        assertThat(memoryService.getMemory("admin", mem.id())).isNull();
    }

    @Test
    void compactionAndConsolidationSkipErrorMessagesAndClearMemoryResetsWatermark() {
        String userId = "err-mem-u-" + UUID.randomUUID();
        long now = System.currentTimeMillis();
        long oldTs = now - (BotStoreService.BOT_MESSAGE_RETENTION_MS + 3600_000L);

        botStore.appendMessage(userId, "user", "记录正常的历史讨论内容", null, null, null, oldTs);
        botStore.appendMessage(userId, "assistant", "处理消息失败：ERR_NOISE_SHOULD_BE_SKIPPED",
                null, null, Map.of("kind", "chat", "error", true), oldTs + 1000L);

        botStore.setAutoExtract(userId, false);
        var compaction = consolidationService.compactExpiredMessages(userId, now, BotStoreService.BOT_MESSAGE_RETENTION_MS);
        assertThat(compaction.compactedCount()).isEqualTo(2);
        assertThat(compaction.episode()).isNotNull();
        assertThat(compaction.episode().summary()).contains("记录正常的历史讨论内容");
        assertThat(compaction.episode().summary()).doesNotContain("ERR_NOISE_SHOULD_BE_SKIPPED");

        // clearMemory 应同步重置 lastExtractedMsgAt，便于清空后重新整理
        assertThat(botStore.getOrCreateConversation(userId).getLastExtractedMsgAt()).isNotNull();
        botStore.clearMemory(userId);
        assertThat(botStore.getOrCreateConversation(userId).getLastExtractedMsgAt()).isNull();
    }

    private void registerMockProvider(String providerId, int port, String wireApi) {
        SettingsModels.ModelProviderConfig provider = new SettingsModels.ModelProviderConfig(
                providerId, "MockMemProvider", "openai",
                "http://127.0.0.1:" + port + "/v1",
                "sk-mock-mem", wireApi, null,
                List.of(new SettingsModels.ModelEntry("mock-mem-model", "Mock Mem Model", 128000, null, null, null))
        );
        SettingsModels.AppSettings next = appStore.getSettings().copy();
        next.getProviders().add(provider);
        appStore.saveSettings(next);
    }
}
