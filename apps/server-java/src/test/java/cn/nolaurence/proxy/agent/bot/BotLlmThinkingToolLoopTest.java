package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import com.fasterxml.jackson.databind.JsonNode;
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
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest
@ActiveProfiles("test")
class BotLlmThinkingToolLoopTest {

    @Autowired private BotLlmService botLlmService;
    @Autowired private ObjectMapper objectMapper;

    @Test
    void responsesApiToolLoopPassesReasoningTextBackToApi() throws Exception {
        AtomicInteger callCount = new AtomicInteger();
        List<JsonNode> receivedBodies = new CopyOnWriteArrayList<>();

        HttpServer mockUpstream = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockUpstream.createContext("/v1/responses", ex -> {
            String rawReq = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            JsonNode reqJson = objectMapper.readTree(rawReq);
            receivedBodies.add(reqJson);
            int round = callCount.getAndIncrement();

            if (round == 0) {
                String sse = ""
                        + "event: response.output_item.added\n"
                        + "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"id\":\"rs_1\",\"type\":\"reasoning\",\"summary\":[],\"content\":[]}}\n\n"
                        + "event: response.reasoning_text.delta\n"
                        + "data: {\"type\":\"response.reasoning_text.delta\",\"item_id\":\"rs_1\",\"delta\":\"先联网查下腾讯龙虾新闻\"}\n\n"
                        + "event: response.output_item.done\n"
                        + "data: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"id\":\"rs_1\",\"type\":\"reasoning\",\"summary\":[],\"content\":[{\"type\":\"reasoning_text\",\"text\":\"先联网查下腾讯龙虾新闻\"}]}}\n\n"
                        + "event: response.output_item.added\n"
                        + "data: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"id\":\"fc_1\",\"type\":\"function_call\",\"call_id\":\"call_web_1\",\"name\":\"web_search\",\"arguments\":\"\"}}\n\n"
                        + "event: response.function_call_arguments.delta\n"
                        + "data: {\"type\":\"response.function_call_arguments.delta\",\"item_id\":\"fc_1\",\"call_id\":\"call_web_1\",\"delta\":\"{\\\"query\\\":\\\"腾讯龙虾\\\"}\"}\n\n"
                        + "event: response.output_item.done\n"
                        + "data: {\"type\":\"response.output_item.done\",\"output_index\":1,\"item\":{\"id\":\"fc_1\",\"type\":\"function_call\",\"call_id\":\"call_web_1\",\"name\":\"web_search\",\"arguments\":\"{\\\"query\\\":\\\"腾讯龙虾\\\"}\"}}\n\n"
                        + "event: response.completed\n"
                        + "data: {\"type\":\"response.completed\"}\n\n";
                byte[] bytes = sse.getBytes(StandardCharsets.UTF_8);
                ex.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
                ex.sendResponseHeaders(200, bytes.length);
                try (OutputStream out = ex.getResponseBody()) {
                    out.write(bytes);
                }
                return;
            }

            // Round 1: enforce DeepSeek thinking mode rule — reasoning_text must be passed back before function_call
            JsonNode inputArr = reqJson.path("input");
            boolean foundReasoningText = false;
            int reasoningIndex = -1;
            int functionCallIndex = -1;
            int functionOutputIndex = -1;
            for (int i = 0; i < inputArr.size(); i++) {
                JsonNode item = inputArr.get(i);
                String type = item.path("type").asText("");
                if ("reasoning".equals(type)) {
                    reasoningIndex = i;
                    for (JsonNode part : item.path("content")) {
                        if ("reasoning_text".equals(part.path("type").asText(""))
                                && part.path("text").asText("").contains("先联网查下腾讯龙虾新闻")) {
                            foundReasoningText = true;
                        }
                    }
                } else if ("function_call".equals(type)) {
                    functionCallIndex = i;
                } else if ("function_call_output".equals(type)) {
                    functionOutputIndex = i;
                }
            }
            if (!foundReasoningText || reasoningIndex < 0 || reasoningIndex >= functionCallIndex || functionCallIndex >= functionOutputIndex) {
                byte[] err = "{\"error\":{\"message\":\"The `reasoning_text` in the thinking mode must be passed back to the API.\"}}"
                        .getBytes(StandardCharsets.UTF_8);
                ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
                ex.sendResponseHeaders(400, err.length);
                try (OutputStream out = ex.getResponseBody()) {
                    out.write(err);
                }
                return;
            }

            String sse = ""
                    + "event: response.output_text.delta\n"
                    + "data: {\"type\":\"response.output_text.delta\",\"delta\":\"查到了，确实下线了。\"}\n\n"
                    + "event: response.completed\n"
                    + "data: {\"type\":\"response.completed\"}\n\n";
            byte[] bytes = sse.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
            ex.sendResponseHeaders(200, bytes.length);
            try (OutputStream out = ex.getResponseBody()) {
                out.write(bytes);
            }
        });
        mockUpstream.start();

        try {
            SettingsModels.ModelProviderConfig provider = new SettingsModels.ModelProviderConfig(
                    "p-ds-resp", "deepseek", "openai",
                    "http://127.0.0.1:" + mockUpstream.getAddress().getPort() + "/v1",
                    "sk-test", "responses", null,
                    List.of(new SettingsModels.ModelEntry("DeepSeek-V4.1-Flash", "DeepSeek-V4.1-Flash", 128000, null, null, null))
            );
            BotLlmService.ResolvedTarget target = new BotLlmService.ResolvedTarget(
                    provider, "DeepSeek-V4.1-Flash", "deepseek / DeepSeek-V4.1-Flash"
            );
            BotLlmService.ToolTurnResult result = botLlmService.streamTurnWithTools(
                    target,
                    "你是一个个人助手",
                    List.of(new BotStoreService.BotMessageDto("u1", "qq_t_1", "user", "腾讯龙虾只活了9个月", null, null, null, System.currentTimeMillis())),
                    List.of(new BotLlmService.ToolDefinition("web_search", "搜索网页", Map.of("type", "object"))),
                    call -> new BotLlmService.ToolExecutionResult(
                            "{\"results\":[{\"title\":\"腾讯龙虾下线\"}]}",
                            new BotLlmService.ToolTrace(call.name(), "搜索网页", "1 条结果", true),
                            false
                    ),
                    new BotLlmService.TurnCallbacks() {
                        @Override public void onDelta(String delta) {}
                        @Override public void onReasoning(String delta) {}
                    },
                    new AtomicBoolean(false),
                    false
            );

            assertThat(callCount.get()).isEqualTo(2);
            assertThat(receivedBodies).hasSize(2);
            assertThat(result.content()).isEqualTo("查到了，确实下线了。");
            assertThat(result.reasoning()).contains("先联网查下腾讯龙虾新闻");
        } finally {
            mockUpstream.stop(0);
        }
    }

    @Test
    void chatCompletionsToolLoopPassesReasoningContentBackToApi() throws Exception {
        AtomicInteger callCount = new AtomicInteger();

        HttpServer mockUpstream = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockUpstream.createContext("/v1/chat/completions", ex -> {
            String rawReq = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            JsonNode reqJson = objectMapper.readTree(rawReq);
            int round = callCount.getAndIncrement();

            if (round == 0) {
                String sse = ""
                        + "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"需要查一下资料\"}}]}\n\n"
                        + "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"name\":\"web_search\",\"arguments\":\"{\\\"query\\\":\\\"test\\\"}\"}}]}}]}\n\n"
                        + "data: [DONE]\n\n";
                byte[] bytes = sse.getBytes(StandardCharsets.UTF_8);
                ex.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
                ex.sendResponseHeaders(200, bytes.length);
                try (OutputStream out = ex.getResponseBody()) {
                    out.write(bytes);
                }
                return;
            }

            boolean hasReasoningOnToolCall = false;
            for (JsonNode msg : reqJson.path("messages")) {
                if ("assistant".equals(msg.path("role").asText("")) && msg.has("tool_calls")) {
                    hasReasoningOnToolCall = "需要查一下资料".equals(msg.path("reasoning_content").asText(""));
                }
            }
            if (!hasReasoningOnToolCall) {
                byte[] err = "{\"error\":{\"message\":\"Missing reasoning_content field in the assistant message\"}}"
                        .getBytes(StandardCharsets.UTF_8);
                ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
                ex.sendResponseHeaders(400, err.length);
                try (OutputStream out = ex.getResponseBody()) {
                    out.write(err);
                }
                return;
            }

            String sse = ""
                    + "data: {\"choices\":[{\"delta\":{\"content\":\"好了，查完了。\"}}]}\n\n"
                    + "data: [DONE]\n\n";
            byte[] bytes = sse.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
            ex.sendResponseHeaders(200, bytes.length);
            try (OutputStream out = ex.getResponseBody()) {
                out.write(bytes);
            }
        });
        mockUpstream.start();

        try {
            SettingsModels.ModelProviderConfig provider = new SettingsModels.ModelProviderConfig(
                    "p-ds-chat", "deepseek", "openai",
                    "http://127.0.0.1:" + mockUpstream.getAddress().getPort() + "/v1",
                    "sk-test", "completions", null,
                    List.of(new SettingsModels.ModelEntry("deepseek-reasoner", "DeepSeek Reasoner", 128000, null, null, null))
            );
            BotLlmService.ResolvedTarget target = new BotLlmService.ResolvedTarget(
                    provider, "deepseek-reasoner", "deepseek / DeepSeek Reasoner"
            );
            BotLlmService.ToolTurnResult result = botLlmService.streamTurnWithTools(
                    target,
                    "你是一个个人助手",
                    List.of(new BotStoreService.BotMessageDto("u1", "qq_t_1", "user", "帮我查查", null, null, null, System.currentTimeMillis())),
                    List.of(new BotLlmService.ToolDefinition("web_search", "搜索网页", Map.of("type", "object"))),
                    call -> new BotLlmService.ToolExecutionResult(
                            "{\"ok\":true}",
                            new BotLlmService.ToolTrace(call.name(), "搜索网页", "ok", true),
                            false
                    ),
                    new BotLlmService.TurnCallbacks() {
                        @Override public void onDelta(String delta) {}
                        @Override public void onReasoning(String delta) {}
                    },
                    new AtomicBoolean(false),
                    false
            );

            assertThat(callCount.get()).isEqualTo(2);
            assertThat(result.content()).isEqualTo("好了，查完了。");
        } finally {
            mockUpstream.stop(0);
        }
    }

    @Test
    void workingContextSkipsPersistedErrorAssistantMessages() {
        List<BotStoreService.BotMessageDto> history = List.of(
                new BotStoreService.BotMessageDto("m1", "qq_t_1", "user", "你好", null, null, Map.of("kind", "qq_chat"), 1000L),
                new BotStoreService.BotMessageDto("m2", "qq_t_1", "assistant", "处理消息失败：request timed out", null, null, Map.of("kind", "qq_chat", "error", true), 2000L),
                new BotStoreService.BotMessageDto("m3", "qq_t_1", "user", "再试一次", null, null, Map.of("kind", "qq_chat"), 3000L)
        );
        List<BotStoreService.BotMessageDto> selected = BotLlmService.selectWorkingContextMessages(history);
        assertThat(selected).extracting(BotStoreService.BotMessageDto::id).containsExactly("m1", "m3");
    }
}
