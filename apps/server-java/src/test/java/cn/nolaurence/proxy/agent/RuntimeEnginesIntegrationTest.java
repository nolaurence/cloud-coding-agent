package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.bot.BotLlmService;
import cn.nolaurence.proxy.agent.bot.BotStoreService;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService;
import cn.nolaurence.proxy.agent.runtime.dsh.DshConfigGenerator;
import cn.nolaurence.proxy.agent.runtime.gateway.LlmGatewayService;
import cn.nolaurence.proxy.agent.workspace.WorkspaceProjectService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;

import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest
@ActiveProfiles("test")
class RuntimeEnginesIntegrationTest {

    @Autowired private ObjectMapper objectMapper;
    @Autowired private LlmGatewayService llmGatewayService;
    @Autowired private DshConfigGenerator dshConfigGenerator;
    @Autowired private AppStoreService store;
    @Autowired private WorkspaceProjectService workspaceProjectService;
    @Autowired private ThreadCoordinatorService coordinator;
    @Autowired private BotLlmService botLlmService;

    @Test
    void llmGatewayTranslatesResponsesApiToChatCompletionsSse() throws Exception {
        AtomicReference<String> capturedAuth = new AtomicReference<>();
        AtomicReference<String> capturedBody = new AtomicReference<>();
        HttpServer mockUpstream = startMockChatCompletionsServer("hello from mock chat", capturedAuth, capturedBody, new AtomicInteger());
        try {
            SettingsModels.ModelProviderConfig provider = new SettingsModels.ModelProviderConfig(
                    "p-gw", "Mock", "openai", "http://127.0.0.1:" + mockUpstream.getAddress().getPort() + "/v1",
                    "sk-real-secret", "completions", null, List.of()
            );
            try (LlmGatewayService.GatewayHandle gw = llmGatewayService.startGateway(provider)) {
                String reqJson = """
                        {
                          "model": "mock-model",
                          "instructions": "Be concise",
                          "input": [{"type":"message","role":"user","content":[{"type":"input_text","text":"ping"}]}],
                          "stream": true
                        }
                        """;
                HttpRequest req = HttpRequest.newBuilder(URI.create(gw.baseUrl() + "/responses"))
                        .header("Authorization", "Bearer " + gw.token())
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(reqJson))
                        .build();
                HttpResponse<String> resp = HttpClient.newHttpClient().send(req, HttpResponse.BodyHandlers.ofString());
                assertThat(resp.statusCode()).isEqualTo(200);
                assertThat(capturedAuth.get()).isEqualTo("Bearer sk-real-secret");
                assertThat(capturedBody.get()).contains("\"messages\"").contains("\"ping\"");
                assertThat(resp.body())
                        .contains("event: response.created")
                        .contains("event: response.output_text.delta")
                        .contains("hello from mock chat")
                        .contains("event: response.completed");
            }
        } finally {
            mockUpstream.stop(0);
        }
    }

    @Test
    void botLlmSupportsResponsesApiStreamingAndExposesProviderName() throws Exception {
        HttpServer mockResponses = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockResponses.createContext("/v1/responses", ex -> {
            String sse = ""
                    + "event: response.reasoning_summary_text.delta\n"
                    + "data: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"thinking...\"}\n\n"
                    + "event: response.output_text.delta\n"
                    + "data: {\"type\":\"response.output_text.delta\",\"delta\":\"BOT_RESP_OK\"}\n\n"
                    + "event: response.completed\n"
                    + "data: {\"type\":\"response.completed\"}\n\n";
            byte[] bytes = sse.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
            ex.sendResponseHeaders(200, bytes.length);
            try (OutputStream out = ex.getResponseBody()) {
                out.write(bytes);
            }
        });
        mockResponses.start();
        try {
            SettingsModels.ModelProviderConfig provider = new SettingsModels.ModelProviderConfig(
                    "p-bot-resp", "RespProvider", "openai",
                    "http://127.0.0.1:" + mockResponses.getAddress().getPort() + "/v1",
                    "sk-bot-resp", "responses", null,
                    List.of(new SettingsModels.ModelEntry("gpt-resp", "GPT Resp", 128000, null, null, null))
            );
            SettingsModels.AppSettings next = store.getSettings().copy();
            next.getProviders().add(provider);
            store.saveSettings(next);

            assertThat(botLlmService.listBotModels())
                    .anyMatch(m -> "p-bot-resp".equals(m.providerId()) && "RespProvider".equals(m.providerName()));

            BotLlmService.ResolvedTarget target = new BotLlmService.ResolvedTarget(provider, "gpt-resp", "RespProvider / GPT Resp");
            StringBuilder deltas = new StringBuilder();
            StringBuilder reasonings = new StringBuilder();
            BotLlmService.StreamResult res = botLlmService.streamChatCompletion(
                    target,
                    "",
                    List.of(new BotStoreService.BotMessageDto("u1", "admin", "user", "hi", null, null, null, System.currentTimeMillis())),
                    deltas::append,
                    reasonings::append,
                    new java.util.concurrent.atomic.AtomicBoolean(false)
            );
            assertThat(res.content()).isEqualTo("BOT_RESP_OK");
            assertThat(res.reasoning()).isEqualTo("thinking...");
            assertThat(deltas.toString()).isEqualTo("BOT_RESP_OK");
            assertThat(reasonings.toString()).isEqualTo("thinking...");
        } finally {
            mockResponses.stop(0);
        }
    }

    @Test
    void cliCommandResolutionDoesNotThrowNpeInShallowContainerWorkdir() {
        assertThat(cn.nolaurence.proxy.agent.runtime.codex.CodexRpcClient.resolveCodexCommand(Path.of("/app"))).isNotEmpty();
        assertThat(cn.nolaurence.proxy.agent.runtime.codex.CodexRpcClient.resolveCodexCommand(Path.of("/"))).isNotEmpty();
        assertThat(DshConfigGenerator.resolveDshCommand(Path.of("/app"))).isNotEmpty();
        assertThat(DshConfigGenerator.resolveDshCommand(Path.of("/"))).isNotEmpty();
    }

    @Test
    void dshPatchGeneratorProducesCordisArrayFormat() throws Exception {
        Path tmpHome = Files.createTempDirectory("cca-dsh-patch-test");
        try {
            SettingsModels.ModelProviderConfig provider = new SettingsModels.ModelProviderConfig(
                    "p-dsh", "DS", "openai", "https://api.example.com/v1/", "sk-secret", "completions", null,
                    List.of(new SettingsModels.ModelEntry("deepseek-chat", "DeepSeek", 128000, null, null, null))
            );
            Path patch = dshConfigGenerator.prepareHomeAndPatch(
                    tmpHome,
                    tmpHome.toString(),
                    "full",
                    provider,
                    new SettingsModels.ModelRef("p-dsh", "deepseek-chat", null),
                    List.of()
            );
            assertThat(Files.isDirectory(tmpHome.resolve("profiles"))).isTrue();
            JsonNode tree = objectMapper.readTree(Files.readString(patch, StandardCharsets.UTF_8));
            assertThat(tree.isArray()).isTrue();
            JsonNode llmRow = tree.get(0);
            assertThat(llmRow.path("id").asText()).isEqualTo("llm-pi-ai");
            JsonNode route = llmRow.path("config").path("providers").path(DshConfigGenerator.ROUTE_ID);
            assertThat(route.path("baseURL").asText()).isEqualTo("https://api.example.com/v1");
            assertThat(route.path("apiKeyEnv").asText()).isEqualTo("CCA_DSH_KEY_CCA_PRIMARY");
            assertThat(route.path("api").asText()).isEqualTo("openai-completions");
            boolean hasSearchPatch = false;
            for (JsonNode row : tree) {
                if ("web-search-deepseek".equals(row.path("id").asText())) {
                    hasSearchPatch = true;
                    assertThat(row.path("config").path("apiKeyEnv").asText()).isEqualTo("CCA_DSH_KEY_CCA_PRIMARY");
                }
            }
            assertThat(hasSearchPatch).isTrue();

            SettingsModels.ModelProviderConfig officialDeepSeek = new SettingsModels.ModelProviderConfig(
                    "p-ds-official", "DeepSeek", "openai", "https://api.deepseek.com/v1", "sk-ds", "completions", null, List.of()
            );
            Map<String, String> creds = dshConfigGenerator.buildRuntimeCredentials(officialDeepSeek, Map.of());
            assertThat(creds.get("DEEPSEEK_SEARCH_BASE_URL")).isEqualTo("https://api.deepseek.com/anthropic/v1");
            assertThat(creds.get("DEEPSEEK_API_KEY")).isEqualTo("sk-ds");
        } finally {
            deleteQuietly(tmpHome);
        }
    }

    @Test
    void codexEngineCompletesRealTurnAgainstMockUpstream() throws Exception {
        List<String> codexCmd = cn.nolaurence.proxy.agent.runtime.codex.CodexRpcClient.resolveCodexCommand();
        Assumptions.assumeTrue(codexCmd.size() > 1, "Skip real Codex E2E when repo node_modules/@openai/codex is absent");
        AtomicInteger hits = new AtomicInteger();
        AtomicReference<String> capturedAuth = new AtomicReference<>();
        AtomicReference<String> capturedBody = new AtomicReference<>();
        HttpServer mockUpstream = startMockChatCompletionsServer("CODEX_MOCK_OK", capturedAuth, capturedBody, hits);
        WorkspaceModels.Project project = workspaceProjectService.createUserWorkspace("admin", "Codex E2E");
        String threadId = null;
        try {
            SettingsModels.ModelProviderConfig provider = new SettingsModels.ModelProviderConfig(
                    "p-codex-e2e", "MockOpenAI", "openai",
                    "http://127.0.0.1:" + mockUpstream.getAddress().getPort() + "/v1",
                    "sk-codex-e2e", "completions", null,
                    List.of(new SettingsModels.ModelEntry("mock-gpt", "Mock GPT", 128000, null, null, null))
            );
            SettingsModels.AppSettings next = store.getSettings().copy();
            next.getProviders().add(provider);
            store.saveSettings(next);

            WorkspaceModels.ThreadMeta thread = coordinator.createThread(
                    "admin",
                    project,
                    "codex",
                    new SettingsModels.ModelRef("p-codex-e2e", "mock-gpt", null),
                    "standard",
                    "full"
            );
            threadId = thread.getId();

            List<Map<String, Object>> events = new CopyOnWriteArrayList<>();
            CountDownLatch done = new CountDownLatch(1);
            String finalThreadId = threadId;
            coordinator.addThreadEventListener((tid, ev) -> {
                if (finalThreadId.equals(tid)) {
                    events.add(ev);
                    if ("turn.end".equals(ev.get("kind"))) {
                        done.countDown();
                    }
                }
            });

            coordinator.startTurn(thread, "admin", new RuntimeModels.TurnInput("say ok", null));
            assertThat(done.await(30, TimeUnit.SECONDS)).as("Codex turn should finish within 30s; events=" + events).isTrue();
            assertThat(hits.get()).isGreaterThanOrEqualTo(1);
            assertThat(capturedAuth.get()).isEqualTo("Bearer sk-codex-e2e");
            assertThat(capturedBody.get())
                    .contains("html_render")
                    .contains("html_preview")
                    .contains("可视化与生成式 UI（cca_ui）");
            assertThat(events).noneMatch(e -> "error".equals(e.get("kind")));
            assertThat(events).anyMatch(e -> "assistant.message".equals(e.get("kind"))
                    && e.get("message") instanceof RuntimeModels.ChatMessage msg
                    && msg.text().contains("CODEX_MOCK_OK"));
            assertThat(coordinator.isRunning(threadId)).isFalse();
        } finally {
            if (threadId != null) {
                coordinator.deleteThreadCompletely(threadId);
            }
            store.removeProject(project.id());
            mockUpstream.stop(0);
        }
    }

    @Test
    void dshEngineCompletesRealTurnAgainstMockUpstream() throws Exception {
        List<String> dshCmd = DshConfigGenerator.resolveDshCommand();
        Assumptions.assumeTrue(dshCmd.size() > 1, "Skip real DSH E2E when repo node_modules/@deepseek-ai/dsh is absent");
        AtomicInteger hits = new AtomicInteger();
        AtomicReference<String> capturedAuth = new AtomicReference<>();
        AtomicReference<String> capturedBody = new AtomicReference<>();
        HttpServer mockUpstream = startMockChatCompletionsServer("DSH_MOCK_OK", capturedAuth, capturedBody, hits);
        WorkspaceModels.Project project = workspaceProjectService.createUserWorkspace("admin", "DSH E2E");
        String threadId = null;
        try {
            SettingsModels.ModelProviderConfig provider = new SettingsModels.ModelProviderConfig(
                    "p-dsh-e2e", "MockDSH", "openai",
                    "http://127.0.0.1:" + mockUpstream.getAddress().getPort() + "/v1",
                    "sk-dsh-e2e", "completions", null,
                    List.of(new SettingsModels.ModelEntry("mock-ds", "Mock DS", 128000, null, null, null))
            );
            SettingsModels.AppSettings next = store.getSettings().copy();
            next.getProviders().add(provider);
            store.saveSettings(next);

            WorkspaceModels.ThreadMeta thread = coordinator.createThread(
                    "admin",
                    project,
                    "dsh",
                    new SettingsModels.ModelRef("p-dsh-e2e", "mock-ds", null),
                    "standard",
                    "full"
            );
            threadId = thread.getId();

            List<Map<String, Object>> events = new CopyOnWriteArrayList<>();
            CountDownLatch done = new CountDownLatch(1);
            String finalThreadId = threadId;
            coordinator.addThreadEventListener((tid, ev) -> {
                if (finalThreadId.equals(tid)) {
                    events.add(ev);
                    if ("turn.end".equals(ev.get("kind"))) {
                        done.countDown();
                    }
                }
            });

            coordinator.startTurn(thread, "admin", new RuntimeModels.TurnInput("say ok", null));
            assertThat(done.await(30, TimeUnit.SECONDS)).as("DSH turn should finish within 30s; events=" + events).isTrue();
            assertThat(hits.get()).isGreaterThanOrEqualTo(1);
            assertThat(capturedAuth.get()).isEqualTo("Bearer sk-dsh-e2e");
            assertThat(capturedBody.get())
                    .contains("html_render")
                    .contains("html_preview")
                    .contains("可视化与生成式 UI（cca_ui）");
            assertThat(events).noneMatch(e -> "error".equals(e.get("kind")));
            assertThat(events).anyMatch(e -> "assistant.message".equals(e.get("kind"))
                    && e.get("message") instanceof RuntimeModels.ChatMessage msg
                    && msg.text().contains("DSH_MOCK_OK"));
            assertThat(coordinator.isRunning(threadId)).isFalse();
        } finally {
            if (threadId != null) {
                coordinator.deleteThreadCompletely(threadId);
            }
            store.removeProject(project.id());
            mockUpstream.stop(0);
        }
    }

    private static HttpServer startMockChatCompletionsServer(
            String replyText,
            AtomicReference<String> capturedAuth,
            AtomicReference<String> capturedBody,
            AtomicInteger hits
    ) throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/v1/chat/completions", ex -> {
            hits.incrementAndGet();
            capturedAuth.set(ex.getRequestHeaders().getFirst("Authorization"));
            capturedBody.set(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            String sse = ""
                    + "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"mock\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"" + replyText + "\"},\"finish_reason\":null}]}\n\n"
                    + "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"mock\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":4,\"total_tokens\":14}}\n\n"
                    + "data: [DONE]\n\n";
            byte[] bytes = sse.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
            ex.sendResponseHeaders(200, bytes.length);
            try (OutputStream out = ex.getResponseBody()) {
                out.write(bytes);
                out.flush();
            }
        });
        server.start();
        return server;
    }

    private static void deleteQuietly(Path root) {
        try (var walk = Files.walk(root)) {
            walk.sorted((a, b) -> b.compareTo(a)).forEach(p -> {
                try {
                    Files.deleteIfExists(p);
                } catch (Exception ignored) {
                    // ignore
                }
            });
        } catch (Exception ignored) {
            // ignore
        }
    }
}
