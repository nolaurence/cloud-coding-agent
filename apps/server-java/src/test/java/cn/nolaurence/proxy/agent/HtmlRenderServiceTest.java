package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.SessionEventProjector;
import cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService;
import cn.nolaurence.proxy.agent.runtime.codex.CodexRpcClient;
import cn.nolaurence.proxy.agent.runtime.render.HtmlRenderService;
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
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@SpringBootTest
@ActiveProfiles("test")
class HtmlRenderServiceTest {

    @Autowired private HtmlRenderService htmlRenderService;
    @Autowired private ObjectMapper objectMapper;
    @Autowired private WorkspaceProjectService workspaceProjectService;
    @Autowired private ThreadCoordinatorService coordinator;
    @Autowired private AppStoreService store;

    @Test
    void bootstrapViewportValidationAndLocalImageInliningMatchNodeSemantics() throws Exception {
        String output = HtmlRenderService.injectHtmlRenderBootstrap(
                "<!doctype html><html><head><title>Demo</title></head><body>Hi</body></html>"
        );
        assertThat(output)
                .contains("<style id=\"cca-theme\">")
                .contains("ui/notifications/size-changed")
                .contains("ui/notifications/host-context-changed");
        // Idempotent injection
        assertThat(HtmlRenderService.injectHtmlRenderBootstrap(output)).isEqualTo(output);

        // Viewport height units rejected in <style> and inline style, ignored in comments
        HtmlRenderService.rejectViewportHeight("<!-- <div style=\"height: 100vh\"></div> --><div>ok</div>");
        assertThatThrownBy(() -> HtmlRenderService.rejectViewportHeight("<style>body { min-height: 100vh; }</style>"))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("100vh");
        assertThatThrownBy(() -> HtmlRenderService.rejectViewportHeight("<div style=\"height:50dvh\"></div>"))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("50dvh");

        // Local workspace SVG inlined, outside path blocked
        Path ws = Files.createTempDirectory("cca-html-ws-");
        Path outside = Files.createTempDirectory("cca-html-outside-");
        try {
            Path svg = ws.resolve("chart.svg");
            Files.writeString(svg, "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\"></svg>");
            Path secret = outside.resolve("secret.svg");
            Files.writeString(secret, "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>");

            HtmlRenderService.PreparedHtmlRender prepared = htmlRenderService.prepareHtmlRender(
                    "<html><body><img src=\"" + svg.toAbsolutePath() + "\"></body></html>",
                    null,
                    ws,
                    false
            );
            assertThat(prepared.html()).contains("data:image/svg+xml;base64,");

            assertThatThrownBy(() -> htmlRenderService.prepareHtmlRender(
                    "<html><body><img src=\"" + secret.toAbsolutePath() + "\"></body></html>",
                    null,
                    ws,
                    false
            )).isInstanceOf(IllegalArgumentException.class)
                    .hasMessageContaining("无法读取");
        } finally {
            deleteQuietly(ws);
            deleteQuietly(outside);
        }
    }

    @Test
    void mcpServerSupportsStreamableHttpNotificationsAuthSchemaRenderAndLifecycle() throws Exception {
        Path ws = Files.createTempDirectory("cca-mcp-ws-");
        String threadId = "thread-mcp-test-1";
        String forkedId = "thread-mcp-fork-1";
        AtomicBoolean allowPath = new AtomicBoolean(true);
        HttpClient http = HttpClient.newHttpClient();

        try (HtmlRenderService.McpServerHandle server = htmlRenderService.startHtmlRenderMcpServer(
                threadId, ws, allowPath::get
        )) {
            // 1. Missing bearer token -> 401
            HttpResponse<String> unauth = http.send(
                    HttpRequest.newBuilder(URI.create(server.url()))
                            .header("Content-Type", "application/json")
                            .POST(HttpRequest.BodyPublishers.ofString("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}"))
                            .build(),
                    HttpResponse.BodyHandlers.ofString()
            );
            assertThat(unauth.statusCode()).isEqualTo(401);

            // 2. initialize + notifications/initialized (no id -> 202 empty body)
            HttpResponse<String> initResp = postMcp(http, server, Map.of(
                    "jsonrpc", "2.0",
                    "id", 1,
                    "method", "initialize",
                    "params", Map.of("protocolVersion", "2025-06-18")
            ));
            assertThat(initResp.statusCode()).isEqualTo(200);
            JsonNode initJson = objectMapper.readTree(initResp.body());
            assertThat(initJson.path("result").path("protocolVersion").asText()).isEqualTo("2025-06-18");

            HttpResponse<String> notifResp = postMcp(http, server, Map.of(
                    "jsonrpc", "2.0",
                    "method", "notifications/initialized"
            ));
            assertThat(notifResp.statusCode()).isEqualTo(202);
            assertThat(notifResp.body()).isEmpty();

            // 3. tools/list includes inputSchema for html_preview & html_render
            HttpResponse<String> listResp = postMcp(http, server, Map.of(
                    "jsonrpc", "2.0",
                    "id", 2,
                    "method", "tools/list"
            ));
            JsonNode tools = objectMapper.readTree(listResp.body()).path("result").path("tools");
            assertThat(tools).hasSize(2);
            assertThat(tools.get(0).path("name").asText()).isEqualTo("html_preview");
            assertThat(tools.get(0).path("inputSchema").path("properties").has("html")).isTrue();
            assertThat(tools.get(1).path("name").asText()).isEqualTo("html_render");
            assertThat(tools.get(1).path("inputSchema").path("required")).hasSize(2);

            // 4. tools/call html_render persists bootstrapped HTML and returns extractable HtmlRenderReference
            HttpResponse<String> callResp = postMcp(http, server, Map.of(
                    "jsonrpc", "2.0",
                    "id", 3,
                    "method", "tools/call",
                    "params", Map.of(
                            "name", "html_render",
                            "arguments", Map.of(
                                    "title", "营收趋势",
                                    "height", 480,
                                    "html", "<!doctype html><html><body><div>营收趋势面板</div></body></html>"
                            )
                    )
            ));
            JsonNode callResult = objectMapper.readTree(callResp.body()).path("result");
            assertThat(callResult.path("isError").asBoolean()).isFalse();

            RuntimeModels.HtmlRenderReference ref = SessionEventProjector.extractHtmlRenderFromToolOutput(
                    "cca_ui/html_render",
                    callResult.toString(),
                    objectMapper
            );
            assertThat(ref).isNotNull();
            assertThat(ref.id()).startsWith("render_");
            assertThat(ref.title()).isEqualTo("营收趋势");
            assertThat(ref.height()).isEqualTo(480);

            assertThat(htmlRenderService.hasHtmlRender(threadId, ref.id())).isTrue();
            assertThat(htmlRenderService.readHtmlRender(threadId, ref.id()))
                    .contains("营收趋势面板")
                    .contains("<style id=\"cca-theme\">");

            // 5. Disallow path read when permissionMode != full
            Files.writeString(ws.resolve("page.html"), "<!doctype html><html><body>file</body></html>");
            allowPath.set(false);
            HttpResponse<String> deniedPath = postMcp(http, server, Map.of(
                    "jsonrpc", "2.0",
                    "id", 4,
                    "method", "tools/call",
                    "params", Map.of(
                            "name", "html_render",
                            "arguments", Map.of("title", "文件页", "height", 300, "path", "page.html")
                    )
            ));
            JsonNode deniedJson = objectMapper.readTree(deniedPath.body()).path("result");
            assertThat(deniedJson.path("isError").asBoolean()).isTrue();
            assertThat(deniedJson.path("content").get(0).path("text").asText()).contains("不允许通过 path 读取文件");

            // 6. Copy & delete lifecycle
            htmlRenderService.copyThreadHtmlRenders(threadId, forkedId);
            assertThat(htmlRenderService.hasHtmlRender(forkedId, ref.id())).isTrue();
            htmlRenderService.deleteThreadHtmlRenders(threadId);
            htmlRenderService.deleteThreadHtmlRenders(forkedId);
            assertThat(htmlRenderService.hasHtmlRender(threadId, ref.id())).isFalse();
            assertThat(htmlRenderService.hasHtmlRender(forkedId, ref.id())).isFalse();

            // 7. Optional headless Chromium preview test when browser binary is installed
            if (HtmlRenderService.findChromiumExecutable() != null) {
                HttpResponse<String> previewResp = postMcp(http, server, Map.of(
                        "jsonrpc", "2.0",
                        "id", 5,
                        "method", "tools/call",
                        "params", Map.of(
                                "name", "html_preview",
                                "arguments", Map.of(
                                        "html", "<!doctype html><html><body><div style=\"height:240px\">Preview Card</div><script>console.log('preview-ok')</script></body></html>",
                                        "width", 728,
                                        "appearance", "dark"
                                )
                        )
                ));
                JsonNode previewResult = objectMapper.readTree(previewResp.body()).path("result");
                assertThat(previewResult.path("isError").asBoolean()).isFalse();
                assertThat(previewResult.path("content")).hasSize(2);
                assertThat(previewResult.path("content").get(1).path("mimeType").asText()).isEqualTo("image/png");
                assertThat(previewResult.path("content").get(1).path("data").asText()).isNotEmpty();
            }
        } finally {
            deleteQuietly(ws);
        }
    }

    @Test
    void codexEngineCallsCcaUiHtmlRenderToolAndEmitsLiveAndPersistedHtmlRenderCard() throws Exception {
        List<String> codexCmd = CodexRpcClient.resolveCodexCommand();
        Assumptions.assumeTrue(codexCmd.size() > 1, "Skip real Codex E2E when repo node_modules/@openai/codex is absent");

        AtomicInteger round = new AtomicInteger(0);
        // Large inline HTML (> 16,000 chars) to also verify mcpToolCall output is never truncated before result
        String largePadding = "<!-- " + "x".repeat(18_000) + " -->";
        String inlineHtml = "<!doctype html><html><body>" + largePadding + "<div>交互式 CI 测试报告</div></body></html>";

        HttpServer mockUpstream = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockUpstream.createContext("/v1/chat/completions", ex -> {
            byte[] reqBytes = ex.getRequestBody().readAllBytes();
            JsonNode reqBody = objectMapper.readTree(reqBytes);
            int step = round.incrementAndGet();
            String sse;
            if (step == 1) {
                // Discover exact tool name registered by Codex for cca_ui.html_render
                String renderToolName = "mcp__cca_ui__html_render";
                for (JsonNode tool : reqBody.path("tools")) {
                    String candidate = tool.path("function").path("name").asText("");
                    if (candidate.contains("html_render")) {
                        renderToolName = candidate;
                        break;
                    }
                }
                String toolArgsJson = objectMapper.writeValueAsString(Map.of(
                        "title", "CI 测试报告",
                        "height", 420,
                        "html", inlineHtml
                ));
                String chunk1 = objectMapper.writeValueAsString(Map.of(
                        "id", "chatcmpl-tool-1",
                        "object", "chat.completion.chunk",
                        "created", 1700000000,
                        "model", "mock",
                        "choices", List.of(Map.of(
                                "index", 0,
                                "delta", Map.of(
                                        "role", "assistant",
                                        "tool_calls", List.of(Map.of(
                                                "index", 0,
                                                "id", "call_render_1",
                                                "type", "function",
                                                "function", Map.of("name", renderToolName, "arguments", toolArgsJson)
                                        ))
                                )
                        ))
                ));
                String chunk2 = "{\"id\":\"chatcmpl-tool-1\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"mock\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"tool_calls\"}]}";
                sse = "data: " + chunk1 + "\n\ndata: " + chunk2 + "\n\ndata: [DONE]\n\n";
            } else {
                sse = "data: {\"id\":\"chatcmpl-2\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"mock\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"已直接嵌在对话流中。\"},\"finish_reason\":null}]}\n\n"
                        + "data: {\"id\":\"chatcmpl-2\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"mock\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n"
                        + "data: [DONE]\n\n";
            }
            byte[] out = sse.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
            ex.sendResponseHeaders(200, out.length);
            try (OutputStream os = ex.getResponseBody()) {
                os.write(out);
                os.flush();
            }
        });
        mockUpstream.start();

        WorkspaceModels.Project project = workspaceProjectService.createUserWorkspace("admin", "Codex HTML Render E2E");
        String threadId = null;
        String forkedThreadId = null;
        try {
            SettingsModels.ModelProviderConfig provider = new SettingsModels.ModelProviderConfig(
                    "p-codex-ui", "MockUI", "openai",
                    "http://127.0.0.1:" + mockUpstream.getAddress().getPort() + "/v1",
                    "sk-ui", "completions", null,
                    List.of(new SettingsModels.ModelEntry("mock-ui-gpt", "Mock UI GPT", 128000, null, null, null))
            );
            SettingsModels.AppSettings next = store.getSettings().copy();
            next.getProviders().add(provider);
            store.saveSettings(next);

            WorkspaceModels.ThreadMeta thread = coordinator.createThread(
                    "admin",
                    project,
                    "codex",
                    new SettingsModels.ModelRef("p-codex-ui", "mock-ui-gpt", null),
                    "standard",
                    "full"
            );
            threadId = thread.getId();

            List<Map<String, Object>> events = new CopyOnWriteArrayList<>();
            CountDownLatch done = new CountDownLatch(1);
            String targetId = threadId;
            coordinator.addThreadEventListener((tid, ev) -> {
                if (targetId.equals(tid)) {
                    events.add(ev);
                    if ("turn.end".equals(ev.get("kind"))) {
                        done.countDown();
                    }
                }
            });

            coordinator.startTurn(thread, "admin", new RuntimeModels.TurnInput("渲染交互式测试报告", null));
            assertThat(done.await(45, TimeUnit.SECONDS)).as("Codex UI turn should complete; events=" + events).isTrue();

            // 1. Live tool.complete event must already carry HtmlRenderReference
            RuntimeModels.ToolActivity liveRenderAct = events.stream()
                    .filter(e -> "tool.complete".equals(e.get("kind")) && e.get("activity") instanceof RuntimeModels.ToolActivity)
                    .map(e -> (RuntimeModels.ToolActivity) e.get("activity"))
                    .filter(a -> a.htmlRender() != null)
                    .findFirst()
                    .orElse(null);
            assertThat(liveRenderAct).as("Live tool.complete should include htmlRender; events=" + events).isNotNull();
            assertThat(liveRenderAct.htmlRender().title()).isEqualTo("CI 测试报告");
            assertThat(liveRenderAct.htmlRender().height()).isEqualTo(420);

            String renderId = liveRenderAct.htmlRender().id();
            assertThat(htmlRenderService.readHtmlRender(threadId, renderId))
                    .contains("交互式 CI 测试报告")
                    .contains("<style id=\"cca-theme\">");

            // 2. Snapshot projection must also carry HtmlRenderReference
            Map<String, Object> snapshot = coordinator.buildSnapshot(threadId);
            @SuppressWarnings("unchecked")
            List<RuntimeModels.ToolActivity> snapActivities = (List<RuntimeModels.ToolActivity>) snapshot.get("activities");
            assertThat(snapActivities).anyMatch(a -> a.htmlRender() != null && renderId.equals(a.htmlRender().id()));

            // 3. Fork copies html_renders, delete cleans up html_renders
            WorkspaceModels.ThreadMeta forked = coordinator.forkThread(thread, "admin");
            forkedThreadId = forked.getId();
            assertThat(htmlRenderService.hasHtmlRender(forkedThreadId, renderId)).isTrue();
        } finally {
            if (forkedThreadId != null) {
                coordinator.deleteThreadCompletely(forkedThreadId);
            }
            if (threadId != null) {
                coordinator.deleteThreadCompletely(threadId);
            }
            store.removeProject(project.id());
            mockUpstream.stop(0);
        }
    }

    private HttpResponse<String> postMcp(
            HttpClient http,
            HtmlRenderService.McpServerHandle server,
            Map<String, Object> body
    ) throws Exception {
        return http.send(
                HttpRequest.newBuilder(URI.create(server.url()))
                        .header("Authorization", "Bearer " + server.token())
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(objectMapper.writeValueAsString(body)))
                        .build(),
                HttpResponse.BodyHandlers.ofString()
        );
    }

    private static void deleteQuietly(Path root) {
        if (root == null || !Files.exists(root)) return;
        try (var walk = Files.walk(root)) {
            walk.sorted((a, b) -> b.compareTo(a)).forEach(p -> {
                try {
                    Files.deleteIfExists(p);
                } catch (Exception ignored) {
                }
            });
        } catch (Exception ignored) {
        }
    }
}
