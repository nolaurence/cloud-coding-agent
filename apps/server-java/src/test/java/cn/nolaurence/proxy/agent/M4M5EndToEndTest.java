package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.connector.ConnectorManagerService;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService;
import cn.nolaurence.proxy.agent.runtime.ThreadEventStoreService;
import cn.nolaurence.proxy.agent.runtime.mcp.McpAppsBridgeService;
import cn.nolaurence.proxy.agent.runtime.mcp.ThreadSearchService;
import cn.nolaurence.proxy.agent.runtime.render.HtmlRenderService;
import cn.nolaurence.proxy.agent.runtime.sandbox.DockerSandboxService;
import cn.nolaurence.proxy.agent.workspace.WorkspaceProjectService;
import com.fasterxml.jackson.databind.JsonNode;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.*;
import org.springframework.test.context.ActiveProfiles;

import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
class M4M5EndToEndTest {

    @Autowired private TestRestTemplate restTemplate;
    @Autowired private WorkspaceProjectService workspaceProjectService;
    @Autowired private ThreadCoordinatorService coordinator;
    @Autowired private ThreadEventStoreService eventStore;
    @Autowired private HtmlRenderService htmlRenderService;
    @Autowired private ThreadSearchService threadSearchService;
    @Autowired private McpAppsBridgeService mcpAppsBridgeService;
    @Autowired private DockerSandboxService dockerSandboxService;
    @Autowired private ConnectorManagerService connectorManagerService;
    @Autowired private AppStoreService store;

    @Test
    void htmlRenderBrowserSandboxMcpSearchBotAndConnectorsWorkEndToEnd() throws Exception {
        // Login admin
        ResponseEntity<JsonNode> login = restTemplate.postForEntity(
                "/api/auth/login",
                Map.of("username", "admin", "password", "admin123"),
                JsonNode.class
        );
        String token = login.getBody().path("token").asText();
        HttpHeaders authHeaders = new HttpHeaders();
        authHeaders.setBearerAuth(token);

        WorkspaceModels.Project project = workspaceProjectService.createUserWorkspace("admin", "M4M5 Demo");
        WorkspaceModels.ThreadMeta thread = coordinator.createThread("admin", project, "codex", null, "standard", "auto");

        // 1. M4: HTML Render save -> ticket -> sandboxed GET with strict CSP
        String renderId = htmlRenderService.saveHtmlRender(thread.getId(), null, "<html><head></head><body><h1>Chart</h1></body></html>");
        ResponseEntity<JsonNode> ticketResp = restTemplate.exchange(
                "/api/html-renders/{id}/ticket",
                HttpMethod.POST,
                new HttpEntity<>(Map.of("threadId", thread.getId(), "renderIntent", "mcp-app"), authHeaders),
                JsonNode.class,
                renderId
        );
        assertThat(ticketResp.getStatusCode()).isEqualTo(HttpStatus.OK);
        String url = ticketResp.getBody().path("url").asText();

        ResponseEntity<String> renderedHtml = restTemplate.getForEntity(url, String.class);
        assertThat(renderedHtml.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(renderedHtml.getHeaders().getFirst("Content-Security-Policy")).contains("sandbox allow-scripts");
        assertThat(renderedHtml.getBody()).contains("__CCA_MCP_APP__");

        // 2. M4: Browser status endpoint
        ResponseEntity<JsonNode> browserStatus = restTemplate.exchange(
                "/api/browser/status?threadId={tid}",
                HttpMethod.GET,
                new HttpEntity<>(authHeaders),
                JsonNode.class,
                thread.getId()
        );
        assertThat(browserStatus.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(browserStatus.getBody().has("enabled")).isTrue();

        // 3. M4: ThreadSearch + McpApps context + DockerSandbox snapshot/prune
        eventStore.appendEvent(thread.getId(), "user.message", Map.of("text", "search-keyword-spring-mybatis"));
        assertThat(threadSearchService.search("admin", "spring-mybatis", 10)).hasSize(1);

        mcpAppsBridgeService.updateModelContext(thread.getId(), "act-1", List.of("hello"), Map.of("k", "v"));
        assertThat(mcpAppsBridgeService.getModelContext(thread.getId(), "act-1")).containsKey("structuredContent");

        Path recoveryDir = Files.createTempDirectory("cca-recovery-test");
        Files.writeString(recoveryDir.resolve("a.json"), "12345");
        Files.writeString(recoveryDir.resolve("b.json"), "12345");
        DockerSandboxService.PruneResult pruned = dockerSandboxService.pruneRecoveryDirectory(recoveryDir, 1, 1024, 0);
        assertThat(pruned.removedFiles()).isEqualTo(1);

        // 4. M5: Bot stream snapshot, cron CRUD, and streaming /api/bot/messages SSE against local mock OpenAI
        HttpServer mockLlm = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockLlm.createContext("/chat/completions", ex -> {
            String sse = "data: {\"choices\":[{\"delta\":{\"content\":\"你好，这是Java Bot\"}}]}\n\ndata: [DONE]\n\n";
            byte[] bytes = sse.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "text/event-stream");
            ex.sendResponseHeaders(200, bytes.length);
            try (OutputStream out = ex.getResponseBody()) {
                out.write(bytes);
            }
        });
        mockLlm.start();
        connectorManagerService.setClientFactoryOverride("feishu", (cfg, cb) -> new cn.nolaurence.proxy.agent.connector.ConnectorClient() {
            @Override
            public void start() {
                cb.onStatus("connected", "飞书连接器已就绪");
            }

            @Override
            public void stop() {
            }

            @Override
            public void send(ConnectorTarget target, String text, String replyToMessageId, List<WorkspaceModels.MessageAttachment> attachments) {
            }
        });
        try {
            SettingsModels.AppSettings next = store.getSettings().copy();
            next.setProviders(List.of(new SettingsModels.ModelProviderConfig(
                    "bot-mock", "BotMock", "openai", "http://127.0.0.1:" + mockLlm.getAddress().getPort(),
                    "sk-test", "completions", null,
                    List.of(new SettingsModels.ModelEntry("mock-1", "Mock 1", null, null, null, null))
            )));
            next.setConnectors(List.of(new SettingsModels.ConnectorConfig(
                    "conn-feishu-1", "Feishu Bot", "feishu", true, false,
                    "cli_test", "sec_test", project.id(),
                    new SettingsModels.ModelRef("bot-mock", "mock-1", null), List.of(), "admin"
            )));
            store.saveSettings(next);
            connectorManagerService.applySettings(next.getConnectors());
            assertThat(connectorManagerService.getStatusesForOwner("admin"))
                    .anyMatch(s -> "conn-feishu-1".equals(s.id()) && "connected".equals(s.state()));

            // Bot stream snapshot
            ResponseEntity<JsonNode> streamSnap = restTemplate.exchange(
                    "/api/bot/stream", HttpMethod.GET, new HttpEntity<>(authHeaders), JsonNode.class
            );
            assertThat(streamSnap.getStatusCode()).isEqualTo(HttpStatus.OK);
            assertThat(streamSnap.getBody().path("models")).isNotEmpty();

            // Bot Cron create -> list -> run -> delete
            ResponseEntity<JsonNode> createdCron = restTemplate.exchange(
                    "/api/bot/crons",
                    HttpMethod.POST,
                    new HttpEntity<>(Map.of("name", "Morning Check", "cronExpr", "0 9 * * *", "prompt", "日报"), authHeaders),
                    JsonNode.class
            );
            assertThat(createdCron.getStatusCode()).isEqualTo(HttpStatus.OK);
            String cronId = createdCron.getBody().path("job").path("id").asText();

            ResponseEntity<JsonNode> runCron = restTemplate.exchange(
                    "/api/bot/crons/{id}/run", HttpMethod.POST, new HttpEntity<>(authHeaders), JsonNode.class, cronId
            );
            assertThat(runCron.getStatusCode()).isEqualTo(HttpStatus.OK);
            assertThat(runCron.getBody().path("job").path("lastStatus").asText()).isEqualTo("ok");

            ResponseEntity<Void> delCron = restTemplate.exchange(
                    "/api/bot/crons/{id}", HttpMethod.DELETE, new HttpEntity<>(authHeaders), Void.class, cronId
            );
            assertThat(delCron.getStatusCode()).isEqualTo(HttpStatus.NO_CONTENT);

            // Bot streaming message SSE
            ResponseEntity<String> botSse = restTemplate.exchange(
                    "/api/bot/messages",
                    HttpMethod.POST,
                    new HttpEntity<>(Map.of("content", "你好"), authHeaders),
                    String.class
            );
            assertThat(botSse.getStatusCode()).isEqualTo(HttpStatus.OK);
            assertThat(botSse.getBody()).contains("event:init");
            assertThat(botSse.getBody()).contains("你好，这是Java Bot");
            assertThat(botSse.getBody()).contains("event:done");
        } finally {
            connectorManagerService.applySettings(List.of());
            connectorManagerService.setClientFactoryOverride("feishu", null);
            SettingsModels.AppSettings reset = store.getSettings().copy();
            reset.setConnectors(List.of());
            store.saveSettings(reset);
            mockLlm.stop(0);
        }

        // Cleanup
        coordinator.deleteThreadCompletely(thread.getId());
        store.removeProject(project.id());
    }
}
