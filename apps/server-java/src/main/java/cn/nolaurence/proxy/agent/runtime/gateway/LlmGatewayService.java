package cn.nolaurence.proxy.agent.runtime.gateway;

import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.util.LlmHttpClients;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.NullNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 对应 apps/server/src/llmGateway.ts，为 Codex/DSH 子进程提供本地 127.0.0.1 流式模型转发网关，
 * 隔离上游真实 API Key，并在需要时完成 OpenAI Responses API 与 Chat Completions API 双向流式转换。
 */
@Service
public class LlmGatewayService {

    private static final Logger log = LoggerFactory.getLogger(LlmGatewayService.class);
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final HexFormat HEX = HexFormat.of();
    private static final String DEFAULT_AZURE_API_VERSION = "2024-10-21";

    private final ObjectMapper objectMapper;

    public LlmGatewayService(ObjectMapper objectMapper) {
        this.objectMapper = objectMapper;
    }

    public static final class GatewayHandle implements AutoCloseable {
        private final HttpServer server;
        private final ExecutorService executor;
        private final String baseUrl;
        private final String token;

        GatewayHandle(HttpServer server, ExecutorService executor, String baseUrl, String token) {
            this.server = server;
            this.executor = executor;
            this.baseUrl = baseUrl;
            this.token = token;
        }

        public String baseUrl() {
            return baseUrl;
        }

        public String token() {
            return token;
        }

        @Override
        public void close() {
            server.stop(0);
            executor.shutdownNow();
        }
    }

    public GatewayHandle startGateway(SettingsModels.ModelProviderConfig provider) {
        if (provider == null || provider.baseUrl() == null || provider.baseUrl().isBlank()) {
            throw new IllegalArgumentException("模型服务配置缺少 baseUrl");
        }
        String upstreamBase = provider.baseUrl().trim().replaceAll("/+$", "");
        URI parsed = URI.create(upstreamBase);
        String scheme = parsed.getScheme();
        if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
            throw new IllegalArgumentException("模型服务 baseUrl 协议无效: " + upstreamBase);
        }
        if (parsed.getUserInfo() != null && !parsed.getUserInfo().isEmpty()) {
            throw new IllegalArgumentException("模型服务 baseUrl 不能包含内联凭据");
        }

        byte[] raw = new byte[24];
        RANDOM.nextBytes(raw);
        String gatewayToken = HEX.formatHex(raw);

        try {
            HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            ExecutorService executor = Executors.newCachedThreadPool();
            server.setExecutor(executor);
            server.createContext("/", exchange -> handleProxy(exchange, provider, upstreamBase, gatewayToken));
            server.start();
            int port = server.getAddress().getPort();
            return new GatewayHandle(server, executor, "http://127.0.0.1:" + port, gatewayToken);
        } catch (IOException ex) {
            throw new IllegalStateException("启动本地 LLM 网关失败: " + ex.getMessage(), ex);
        }
    }

    private void handleProxy(
            HttpExchange exchange,
            SettingsModels.ModelProviderConfig provider,
            String upstreamBase,
            String gatewayToken
    ) throws IOException {
        try {
            String auth = exchange.getRequestHeaders().getFirst("Authorization");
            String apiKeyHeader = exchange.getRequestHeaders().getFirst("x-api-key");
            boolean authorized = ("Bearer " + gatewayToken).equals(auth) || gatewayToken.equals(apiKeyHeader);
            if (!authorized) {
                sendJsonError(exchange, 401, "unauthorized");
                return;
            }

            String reqPath = exchange.getRequestURI().getRawPath();
            String reqQuery = exchange.getRequestURI().getRawQuery();
            byte[] reqBody = exchange.getRequestBody().readAllBytes();

            boolean isResponsesEndpoint = "POST".equalsIgnoreCase(exchange.getRequestMethod())
                    && ("/responses".equals(reqPath) || "/v1/responses".equals(reqPath));
            boolean shouldTranslateResponsesToChat = isResponsesEndpoint
                    && !"anthropic".equalsIgnoreCase(provider.type())
                    && !"responses".equalsIgnoreCase(provider.wireApi());

            if (shouldTranslateResponsesToChat) {
                handleResponsesToChatProxy(exchange, provider, upstreamBase, reqBody);
                return;
            }

            if (isResponsesEndpoint && reqBody.length > 0) {
                reqBody = stripHostedImageGenerationTool(reqBody);
            }

            String target = buildTargetUrl(upstreamBase, reqPath, reqQuery, provider);
            HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(target))
                    .timeout(Duration.ofMinutes(10))
                    .method(exchange.getRequestMethod(),
                            reqBody.length > 0 ? HttpRequest.BodyPublishers.ofByteArray(reqBody) : HttpRequest.BodyPublishers.noBody());

            String contentType = exchange.getRequestHeaders().getFirst("Content-Type");
            if (contentType != null) {
                builder.header("Content-Type", contentType);
            }
            String accept = exchange.getRequestHeaders().getFirst("Accept");
            if (accept != null) {
                builder.header("Accept", accept);
            }
            applyUpstreamAuth(builder, exchange, provider);

            HttpClient httpClient = LlmHttpClients.create();
            HttpResponse<InputStream> upstreamResp = httpClient.send(builder.build(), HttpResponse.BodyHandlers.ofInputStream());
            for (Map.Entry<String, List<String>> h : upstreamResp.headers().map().entrySet()) {
                String name = h.getKey();
                if (name == null || name.startsWith(":")
                        || name.equalsIgnoreCase("transfer-encoding")
                        || name.equalsIgnoreCase("content-length")
                        || name.equalsIgnoreCase("connection")) {
                    continue;
                }
                for (String val : h.getValue()) {
                    exchange.getResponseHeaders().add(name, val);
                }
            }
            exchange.sendResponseHeaders(upstreamResp.statusCode(), 0);
            try (InputStream in = upstreamResp.body(); OutputStream out = exchange.getResponseBody()) {
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                    out.flush();
                }
            }
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            sendJsonError(exchange, 502, "gateway interrupted");
        } catch (Exception ex) {
            log.warn("LLM Gateway proxy error: {}", ex.getMessage());
            sendJsonError(exchange, 502, ex.getMessage() != null ? ex.getMessage() : "upstream error");
        } finally {
            exchange.close();
        }
    }

    private void handleResponsesToChatProxy(
            HttpExchange exchange,
            SettingsModels.ModelProviderConfig provider,
            String upstreamBase,
            byte[] reqBody
    ) throws IOException, InterruptedException {
        JsonNode parsed;
        TranslatedResponsesRequest translated;
        try {
            parsed = objectMapper.readTree(reqBody);
            if (parsed == null || !parsed.isObject()) {
                sendJsonError(exchange, 400, "Invalid Responses request body");
                return;
            }
            translated = responsesToChat((ObjectNode) parsed);
        } catch (Exception ex) {
            sendJsonError(exchange, 400, ex.getMessage() != null ? ex.getMessage() : "Invalid Responses request");
            return;
        }

        String target = buildTargetUrl(upstreamBase, "/chat/completions", null, provider);
        byte[] chatPayload = objectMapper.writeValueAsBytes(translated.body());
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(target))
                .timeout(Duration.ofMinutes(10))
                .header("Content-Type", "application/json")
                .header("Accept", "text/event-stream")
                .POST(HttpRequest.BodyPublishers.ofByteArray(chatPayload));
        applyUpstreamAuth(builder, exchange, provider);

        HttpClient httpClient = LlmHttpClients.create();
        HttpResponse<InputStream> upstreamResp = httpClient.send(builder.build(), HttpResponse.BodyHandlers.ofInputStream());
        if (upstreamResp.statusCode() < 200 || upstreamResp.statusCode() >= 300) {
            byte[] errBytes;
            try (InputStream errIn = upstreamResp.body()) {
                errBytes = errIn.readAllBytes();
            }
            String errText = new String(errBytes, StandardCharsets.UTF_8);
            log.warn("Upstream chat/completions returned HTTP {}: {}", upstreamResp.statusCode(),
                    errText.length() > 400 ? errText.substring(0, 400) : errText);
            if (errBytes.length > 0 && errText.trim().startsWith("{")) {
                exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
                exchange.sendResponseHeaders(upstreamResp.statusCode(), errBytes.length);
                try (OutputStream out = exchange.getResponseBody()) {
                    out.write(errBytes);
                }
            } else {
                sendJsonError(exchange, upstreamResp.statusCode(),
                        "Upstream LLM returned HTTP " + upstreamResp.statusCode()
                                + (errText.isBlank() ? "" : ": " + errText.trim()));
            }
            return;
        }

        boolean streaming = parsed.path("stream").asBoolean(true);
        String model = parsed.path("model").asText("");
        if (streaming) {
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
            exchange.getResponseHeaders().set("Cache-Control", "no-cache");
            exchange.sendResponseHeaders(200, 0);
            try (InputStream in = upstreamResp.body(); OutputStream out = exchange.getResponseBody()) {
                try {
                    chatToResponses(in, model, translated, event -> writeSseEvent(out, event));
                } catch (Exception ex) {
                    log.warn("Chat-to-Responses stream conversion error: {}", ex.getMessage());
                    ObjectNode errEvt = objectMapper.createObjectNode();
                    errEvt.put("type", "error");
                    errEvt.put("code", "gateway_error");
                    errEvt.put("message", ex.getMessage() != null ? ex.getMessage() : "Invalid or interrupted upstream completion");
                    writeSseEvent(out, errEvt);
                }
            }
        } else {
            try (InputStream in = upstreamResp.body()) {
                ObjectNode finalResp = chatToResponses(in, model, translated, ignored -> {});
                byte[] respBytes = objectMapper.writeValueAsBytes(finalResp);
                exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
                exchange.sendResponseHeaders(200, respBytes.length);
                try (OutputStream out = exchange.getResponseBody()) {
                    out.write(respBytes);
                }
            }
        }
    }

    private byte[] stripHostedImageGenerationTool(byte[] reqBody) {
        try {
            JsonNode node = objectMapper.readTree(reqBody);
            if (!(node instanceof ObjectNode obj) || !obj.has("tools") || !obj.get("tools").isArray()) {
                return reqBody;
            }
            ArrayNode filtered = objectMapper.createArrayNode();
            boolean changed = false;
            for (JsonNode tool : obj.get("tools")) {
                if ("image_generation".equals(tool.path("type").asText(""))) {
                    changed = true;
                    continue;
                }
                filtered.add(tool);
            }
            if (!changed) {
                return reqBody;
            }
            obj.set("tools", filtered);
            return objectMapper.writeValueAsBytes(obj);
        } catch (Exception ignored) {
            return reqBody;
        }
    }

    private static String buildTargetUrl(
            String upstreamBase,
            String reqPath,
            String reqQuery,
            SettingsModels.ModelProviderConfig provider
    ) {
        String normalizedPath = reqPath == null ? "" : reqPath;
        String base = upstreamBase;
        // 避免 upstreamBase 已带 /v1 且 reqPath 又带 /v1/... 时出现 /v1/v1/...
        if (base.endsWith("/v1") && normalizedPath.startsWith("/v1/")) {
            normalizedPath = normalizedPath.substring(3);
        }
        StringBuilder sb = new StringBuilder(base).append(normalizedPath);
        boolean hasQuery = reqQuery != null && !reqQuery.isEmpty();
        if (hasQuery) {
            sb.append('?').append(reqQuery);
        }
        if ("azure".equalsIgnoreCase(provider.type())
                && (reqQuery == null || !reqQuery.contains("api-version="))) {
            String apiVersion = (provider.azureApiVersion() != null && !provider.azureApiVersion().isBlank())
                    ? provider.azureApiVersion().trim()
                    : DEFAULT_AZURE_API_VERSION;
            sb.append(hasQuery ? '&' : '?')
                    .append("api-version=")
                    .append(URLEncoder.encode(apiVersion, StandardCharsets.UTF_8));
        }
        return sb.toString();
    }

    private static void applyUpstreamAuth(
            HttpRequest.Builder builder,
            HttpExchange exchange,
            SettingsModels.ModelProviderConfig provider
    ) {
        String upstreamKey = provider.apiKey();
        if ("anthropic".equalsIgnoreCase(provider.type())) {
            if (upstreamKey != null && !upstreamKey.isBlank()) {
                builder.header("x-api-key", upstreamKey);
            }
            String anthropicVersion = exchange.getRequestHeaders().getFirst("anthropic-version");
            builder.header("anthropic-version", anthropicVersion != null ? anthropicVersion : "2023-06-01");
        } else if ("azure".equalsIgnoreCase(provider.type())) {
            if (upstreamKey != null && !upstreamKey.isBlank()) {
                builder.header("api-key", upstreamKey);
            }
        } else {
            if (upstreamKey != null && !upstreamKey.isBlank()) {
                builder.header("Authorization", "Bearer " + upstreamKey);
            }
        }
    }

    // --- Responses API <-> Chat Completions 转换（对齐 apps/server/src/llmGateway.ts） ---

    record ToolNamespaceTarget(String name, String namespace) {
    }

    record TranslatedResponsesRequest(
            ObjectNode body,
            Set<String> customTools,
            boolean toolSearch,
            Map<String, ToolNamespaceTarget> toolNames
    ) {
    }

    @FunctionalInterface
    interface EventEmitter {
        void emit(ObjectNode event) throws IOException;
    }

    TranslatedResponsesRequest responsesToChat(ObjectNode request) {
        if (request.hasNonNull("previous_response_id") && !request.get("previous_response_id").asText("").isEmpty()) {
            throw new IllegalArgumentException("previous_response_id is not supported; send the complete input history");
        }

        ArrayNode messages = objectMapper.createArrayNode();
        String reasoningContent = null;
        List<ObjectNode> toolImages = new ArrayList<>();

        Runnable flushToolImages = () -> {
            if (!toolImages.isEmpty()) {
                ObjectNode imgMsg = objectMapper.createObjectNode();
                imgMsg.put("role", "user");
                ArrayNode content = imgMsg.putArray("content");
                for (ObjectNode part : toolImages) {
                    content.add(part);
                }
                messages.add(imgMsg);
                toolImages.clear();
            }
        };

        if (request.has("instructions") && request.get("instructions").isTextual()) {
            String instructions = request.get("instructions").asText();
            if (!instructions.isEmpty()) {
                ObjectNode sys = objectMapper.createObjectNode();
                sys.put("role", "system");
                sys.put("content", instructions);
                messages.add(sys);
            }
        }

        List<JsonNode> inputItems = new ArrayList<>();
        JsonNode rawInput = request.get("input");
        if (rawInput != null && rawInput.isTextual()) {
            ObjectNode userItem = objectMapper.createObjectNode();
            userItem.put("role", "user");
            userItem.put("content", rawInput.asText());
            inputItems.add(userItem);
        } else if (rawInput != null && rawInput.isArray()) {
            rawInput.forEach(inputItems::add);
        }

        List<JsonNode> rawTools = new ArrayList<>();
        if (request.has("tools") && request.get("tools").isArray()) {
            for (JsonNode tool : request.get("tools")) {
                if (!"image_generation".equals(tool.path("type").asText(""))) {
                    rawTools.add(tool);
                }
            }
        }
        boolean toolSearch = rawTools.stream().anyMatch(t -> "tool_search".equals(t.path("type").asText("")));
        if (toolSearch) {
            for (JsonNode item : inputItems) {
                if ("tool_search_output".equals(item.path("type").asText("")) && item.path("tools").isArray()) {
                    item.path("tools").forEach(rawTools::add);
                }
            }
        }

        Set<String> customTools = new HashSet<>();
        Map<String, ToolNamespaceTarget> toolNames = new LinkedHashMap<>();
        Map<String, ObjectNode> dedupChatTools = new LinkedHashMap<>();
        translateTools(rawTools, null, customTools, toolNames, dedupChatTools);

        for (JsonNode item : inputItems) {
            if (!item.isObject()) {
                continue;
            }
            String type = item.path("type").asText("");
            if (!"function_call_output".equals(type) && !"custom_tool_call_output".equals(type)) {
                flushToolImages.run();
            }

            if ("reasoning".equals(type)) {
                StringBuilder reasoningBuf = new StringBuilder();
                if (item.path("content").isArray()) {
                    for (JsonNode part : item.path("content")) {
                        String pType = part.path("type").asText("");
                        if ("reasoning_text".equals(pType) || "text".equals(pType)) {
                            String txt = part.path("text").asText("");
                            if (!txt.isEmpty()) {
                                if (!reasoningBuf.isEmpty()) {
                                    reasoningBuf.append('\n');
                                }
                                reasoningBuf.append(txt);
                            }
                        }
                    }
                }
                if (reasoningBuf.isEmpty() && item.path("summary").isArray()) {
                    for (JsonNode part : item.path("summary")) {
                        if ("summary_text".equals(part.path("type").asText(""))) {
                            String txt = part.path("text").asText("");
                            if (!txt.isEmpty()) {
                                if (!reasoningBuf.isEmpty()) {
                                    reasoningBuf.append('\n');
                                }
                                reasoningBuf.append(txt);
                            }
                        }
                    }
                }
                if (!reasoningBuf.isEmpty()) {
                    reasoningContent = (reasoningContent != null ? reasoningContent : "") + reasoningBuf;
                }
                continue;
            }

            if ("function_call".equals(type) || "custom_tool_call".equals(type) || "tool_search_call".equals(type)) {
                String callId = item.path("call_id").asText("");
                String ns = item.has("namespace") && item.get("namespace").isTextual() ? item.get("namespace").asText() : null;
                String fnName = "tool_search_call".equals(type)
                        ? "tool_search"
                        : callableName(item.path("name").asText(""), ns);
                String fnArgs;
                if ("custom_tool_call".equals(type)) {
                    ObjectNode wrapper = objectMapper.createObjectNode();
                    wrapper.put("input", item.path("input").asText(""));
                    fnArgs = wrapper.toString();
                } else if ("tool_search_call".equals(type)) {
                    fnArgs = item.has("arguments") ? item.get("arguments").toString() : "{}";
                } else {
                    fnArgs = item.path("arguments").asText("{}");
                }

                ObjectNode call = objectMapper.createObjectNode();
                call.put("id", callId);
                call.put("type", "function");
                ObjectNode fn = call.putObject("function");
                fn.put("name", fnName);
                fn.put("arguments", fnArgs);

                JsonNode previous = messages.size() > 0 ? messages.get(messages.size() - 1) : null;
                if (previous instanceof ObjectNode prevObj && "assistant".equals(prevObj.path("role").asText(""))) {
                    ArrayNode callsArr = prevObj.has("tool_calls") && prevObj.get("tool_calls").isArray()
                            ? (ArrayNode) prevObj.get("tool_calls")
                            : prevObj.putArray("tool_calls");
                    callsArr.add(call);
                    if (reasoningContent != null) {
                        prevObj.put("reasoning_content", prevObj.path("reasoning_content").asText("") + reasoningContent);
                    }
                } else {
                    ObjectNode assistantMsg = objectMapper.createObjectNode();
                    assistantMsg.put("role", "assistant");
                    assistantMsg.set("content", NullNode.getInstance());
                    assistantMsg.putArray("tool_calls").add(call);
                    if (reasoningContent != null) {
                        assistantMsg.put("reasoning_content", reasoningContent);
                    }
                    messages.add(assistantMsg);
                }
                reasoningContent = null;
            } else if ("tool_search_output".equals(type)) {
                ObjectNode toolMsg = objectMapper.createObjectNode();
                toolMsg.put("role", "tool");
                toolMsg.put("tool_call_id", item.path("call_id").asText(""));
                ObjectNode contentObj = objectMapper.createObjectNode();
                contentObj.set("tools", item.has("tools") ? item.get("tools") : objectMapper.createArrayNode());
                toolMsg.put("content", contentObj.toString());
                messages.add(toolMsg);
            } else if ("function_call_output".equals(type) || "custom_tool_call_output".equals(type)) {
                List<ObjectNode> parts = translateContentParts(item.get("output"));
                List<ObjectNode> images = new ArrayList<>();
                StringBuilder textOut = new StringBuilder();
                for (ObjectNode part : parts) {
                    if ("image_url".equals(part.path("type").asText(""))) {
                        images.add(part);
                    } else if ("text".equals(part.path("type").asText(""))) {
                        if (!textOut.isEmpty()) {
                            textOut.append('\n');
                        }
                        textOut.append(part.path("text").asText(""));
                    }
                }
                String callId = item.path("call_id").asText("");
                ObjectNode toolMsg = objectMapper.createObjectNode();
                toolMsg.put("role", "tool");
                toolMsg.put("tool_call_id", callId);
                toolMsg.put("content", !textOut.isEmpty() ? textOut.toString() : (!images.isEmpty() ? "Image result follows." : ""));
                messages.add(toolMsg);
                if (!images.isEmpty()) {
                    ObjectNode header = objectMapper.createObjectNode();
                    header.put("type", "text");
                    header.put("text", "Images returned by tool call " + callId + ":");
                    toolImages.add(header);
                    toolImages.addAll(images);
                }
            } else if ("image_generation_call".equals(type)) {
                String caption = item.path("revised_prompt").asText("Image generated by the assistant.");
                ObjectNode assistantMsg = objectMapper.createObjectNode();
                assistantMsg.put("role", "assistant");
                assistantMsg.put("content", caption);
                messages.add(assistantMsg);
            } else if ("message".equals(type) || item.has("role")) {
                String role = item.path("role").asText("");
                if (!List.of("system", "developer", "user", "assistant").contains(role)) {
                    throw new IllegalArgumentException("Unsupported message role: " + role);
                }
                List<ObjectNode> parts = translateContentParts(item.get("content"));
                ObjectNode msgNode = objectMapper.createObjectNode();
                msgNode.put("role", "developer".equals(role) ? "system" : role);
                boolean allText = parts.stream().allMatch(p -> "text".equals(p.path("type").asText("")));
                if (allText) {
                    StringBuilder joined = new StringBuilder();
                    for (int i = 0; i < parts.size(); i++) {
                        if (i > 0) {
                            joined.append('\n');
                        }
                        joined.append(parts.get(i).path("text").asText(""));
                    }
                    msgNode.put("content", joined.toString());
                } else {
                    ArrayNode arr = msgNode.putArray("content");
                    parts.forEach(arr::add);
                }
                if ("assistant".equals(role) && reasoningContent != null) {
                    msgNode.put("reasoning_content", reasoningContent);
                    reasoningContent = null;
                }
                messages.add(msgNode);
            }
        }
        flushToolImages.run();

        ObjectNode body = objectMapper.createObjectNode();
        body.put("model", request.path("model").asText(""));
        body.set("messages", messages);
        body.put("stream", true);
        body.putObject("stream_options").put("include_usage", true);

        if (!dedupChatTools.isEmpty()) {
            ArrayNode toolsArr = body.putArray("tools");
            dedupChatTools.values().forEach(toolsArr::add);
        }

        JsonNode toolChoice = request.get("tool_choice");
        if (toolChoice != null && !toolChoice.isNull()) {
            if (toolChoice.isObject()) {
                String cType = toolChoice.path("type").asText("");
                String ns = toolChoice.has("namespace") && toolChoice.get("namespace").isTextual()
                        ? toolChoice.get("namespace").asText() : null;
                String fnName = ("image_generation".equals(cType) || "tool_search".equals(cType))
                        ? cType
                        : callableName(toolChoice.path("name").asText(""), ns);
                ObjectNode tc = body.putObject("tool_choice");
                tc.put("type", "function");
                tc.putObject("function").put("name", fnName);
            } else {
                body.set("tool_choice", toolChoice);
            }
        }

        for (String key : List.of("temperature", "top_p", "parallel_tool_calls")) {
            if (request.has(key) && !request.get(key).isNull()) {
                body.set(key, request.get(key));
            }
        }
        if (request.has("max_output_tokens") && !request.get("max_output_tokens").isNull()) {
            body.set("max_completion_tokens", request.get("max_output_tokens"));
        }
        if (request.has("reasoning") && request.get("reasoning").isObject()) {
            JsonNode effort = request.get("reasoning").get("effort");
            if (effort != null && effort.isTextual() && !effort.asText().isBlank()) {
                body.put("reasoning_effort", effort.asText());
            }
        }
        if (request.has("text") && request.get("text").isObject()) {
            JsonNode format = request.get("text").get("format");
            if (format != null && format.isObject()) {
                String fmtType = format.path("type").asText("");
                if ("json_object".equals(fmtType)) {
                    body.putObject("response_format").put("type", "json_object");
                } else if ("json_schema".equals(fmtType)) {
                    ObjectNode rf = body.putObject("response_format");
                    rf.put("type", "json_schema");
                    ObjectNode js = rf.putObject("json_schema");
                    if (format.has("name")) js.set("name", format.get("name"));
                    if (format.has("schema")) js.set("schema", format.get("schema"));
                    if (format.has("strict")) js.set("strict", format.get("strict"));
                }
            }
        }

        return new TranslatedResponsesRequest(body, customTools, toolSearch, toolNames);
    }

    private void translateTools(
            List<JsonNode> items,
            String namespace,
            Set<String> customTools,
            Map<String, ToolNamespaceTarget> toolNames,
            Map<String, ObjectNode> out
    ) {
        for (JsonNode raw : items) {
            if (!raw.isObject()) {
                continue;
            }
            String type = raw.path("type").asText("");
            if ("namespace".equals(type) && raw.path("tools").isArray()) {
                List<JsonNode> nested = new ArrayList<>();
                raw.path("tools").forEach(nested::add);
                translateTools(nested, raw.path("name").asText(""), customTools, toolNames, out);
                continue;
            }
            if ("tool_search".equals(type)) {
                ObjectNode chatTool = objectMapper.createObjectNode();
                chatTool.put("type", "function");
                ObjectNode fn = chatTool.putObject("function");
                fn.put("name", "tool_search");
                if (raw.has("description")) fn.set("description", raw.get("description"));
                if (raw.has("parameters")) fn.set("parameters", raw.get("parameters"));
                out.put("tool_search", chatTool);
                continue;
            }
            String rawName = raw.path("name").asText("");
            if (rawName.isEmpty()) {
                continue;
            }
            String name = callableName(rawName, namespace);
            if (namespace != null && !namespace.isEmpty()) {
                toolNames.put(name, new ToolNamespaceTarget(rawName, namespace));
            }
            if ("function".equals(type)) {
                ObjectNode chatTool = objectMapper.createObjectNode();
                chatTool.put("type", "function");
                ObjectNode fn = chatTool.putObject("function");
                fn.put("name", name);
                if (raw.has("description")) fn.set("description", raw.get("description"));
                if (raw.has("parameters")) {
                    fn.set("parameters", raw.get("parameters"));
                } else {
                    ObjectNode emptyParams = fn.putObject("parameters");
                    emptyParams.put("type", "object");
                    emptyParams.putObject("properties");
                }
                if (raw.has("strict") && !raw.get("strict").isNull()) {
                    fn.set("strict", raw.get("strict"));
                }
                out.put(name, chatTool);
            } else if ("custom".equals(type)) {
                customTools.add(name);
                ObjectNode chatTool = objectMapper.createObjectNode();
                chatTool.put("type", "function");
                ObjectNode fn = chatTool.putObject("function");
                fn.put("name", name);
                fn.put("description", raw.path("description").asText("")
                        + "\nThis compatibility API exposes a JSON function, overriding freeform transport instructions above. Put the complete raw tool input in the input string; never put JSON wrappers or Markdown fences inside that string.");
                ObjectNode params = fn.putObject("parameters");
                params.put("type", "object");
                params.putObject("properties").putObject("input").put("type", "string");
                params.putArray("required").add("input");
                params.put("additionalProperties", false);
                out.put(name, chatTool);
            }
        }
    }

    private List<ObjectNode> translateContentParts(JsonNode value) {
        List<ObjectNode> out = new ArrayList<>();
        if (value == null || value.isNull()) {
            return out;
        }
        if (value.isTextual()) {
            ObjectNode p = objectMapper.createObjectNode();
            p.put("type", "text");
            p.put("text", value.asText());
            out.add(p);
            return out;
        }
        if (value.isArray()) {
            for (JsonNode part : value) {
                if (!part.isObject()) {
                    continue;
                }
                String type = part.path("type").asText("");
                if ("input_text".equals(type) || "output_text".equals(type) || "text".equals(type)) {
                    ObjectNode p = objectMapper.createObjectNode();
                    p.put("type", "text");
                    p.put("text", part.path("text").asText(""));
                    out.add(p);
                } else if ("input_image".equals(type)) {
                    ObjectNode p = objectMapper.createObjectNode();
                    p.put("type", "image_url");
                    ObjectNode img = p.putObject("image_url");
                    img.put("url", part.path("image_url").asText(""));
                    if (part.hasNonNull("detail")) {
                        img.put("detail", part.get("detail").asText());
                    }
                    out.add(p);
                }
            }
        }
        return out;
    }

    private static String callableName(String name, String namespace) {
        return (namespace != null && !namespace.isEmpty()) ? (namespace + "__" + name) : name;
    }

    private static final class PendingToolCall {
        final ObjectNode item;
        final int outputIndex;
        final StringBuilder name = new StringBuilder();
        final StringBuilder callId = new StringBuilder();
        final StringBuilder args = new StringBuilder();

        PendingToolCall(ObjectNode item, int outputIndex) {
            this.item = item;
            this.outputIndex = outputIndex;
        }
    }

    ObjectNode chatToResponses(
            InputStream sseBody,
            String model,
            TranslatedResponsesRequest translated,
            EventEmitter emitter
    ) throws IOException {
        String responseId = "resp_" + UUID.randomUUID();
        long created = System.currentTimeMillis() / 1000L;
        List<ObjectNode> output = new ArrayList<>();
        Map<Integer, PendingToolCall> calls = new LinkedHashMap<>();

        ObjectNode messageItem = null;
        int messageOutputIndex = -1;
        StringBuilder messageText = new StringBuilder();

        ObjectNode reasoningItem = null;
        int reasoningOutputIndex = -1;
        StringBuilder reasoningText = new StringBuilder();

        ObjectNode initialUsage = objectMapper.createObjectNode();
        initialUsage.put("input_tokens", 0);
        initialUsage.put("output_tokens", 0);
        initialUsage.put("total_tokens", 0);
        ObjectNode[] usageHolder = {initialUsage};

        int[] sequence = {0};
        String finished = null;

        java.util.function.Function<String, ObjectNode> buildResponse = status -> {
            ObjectNode resp = objectMapper.createObjectNode();
            resp.put("id", responseId);
            resp.put("object", "response");
            resp.put("created_at", created);
            resp.put("model", model);
            resp.put("status", status);
            ArrayNode outArr = resp.putArray("output");
            for (ObjectNode item : output) {
                outArr.add(item.deepCopy());
            }
            resp.set("usage", usageHolder[0].deepCopy());
            resp.set("error", NullNode.getInstance());
            if ("incomplete".equals(status)) {
                resp.putObject("incomplete_details").put("reason", "max_output_tokens");
            } else {
                resp.set("incomplete_details", NullNode.getInstance());
            }
            return resp;
        };

        emitSeq(emitter, sequence, "response.created", evt -> {
            ObjectNode r = buildResponse.apply("in_progress");
            r.putArray("output");
            evt.set("response", r);
        });
        emitSeq(emitter, sequence, "response.in_progress", evt -> {
            ObjectNode r = buildResponse.apply("in_progress");
            r.putArray("output");
            evt.set("response", r);
        });

        try (BufferedReader br = new BufferedReader(new InputStreamReader(sseBody, StandardCharsets.UTF_8))) {
            String line;
            List<String> dataLines = new ArrayList<>();
            while (true) {
                line = br.readLine();
                boolean eof = (line == null);
                if (eof || line.isEmpty()) {
                    if (!dataLines.isEmpty()) {
                        String payload = String.join("\n", dataLines);
                        dataLines.clear();
                        if ("[DONE]".equals(payload.trim())) {
                            break;
                        }
                        JsonNode chunk = objectMapper.readTree(payload);
                        if (chunk.has("error") && !chunk.get("error").isNull()) {
                            String errMsg = chunk.path("error").path("message").asText("Upstream Chat Completions reported an error");
                            throw new IllegalStateException(errMsg);
                        }
                        if (chunk.has("usage") && chunk.get("usage").isObject()) {
                            JsonNode u = chunk.get("usage");
                            ObjectNode nextUsage = objectMapper.createObjectNode();
                            nextUsage.put("input_tokens", u.path("prompt_tokens").asInt(0));
                            nextUsage.put("output_tokens", u.path("completion_tokens").asInt(0));
                            nextUsage.put("total_tokens", u.path("total_tokens").asInt(0));
                            nextUsage.putObject("input_tokens_details")
                                    .put("cached_tokens", u.path("prompt_tokens_details").path("cached_tokens").asInt(0));
                            nextUsage.putObject("output_tokens_details")
                                    .put("reasoning_tokens", u.path("completion_tokens_details").path("reasoning_tokens").asInt(0));
                            usageHolder[0] = nextUsage;
                        }
                        if (chunk.path("choices").isArray()) {
                            for (JsonNode choice : chunk.path("choices")) {
                                if (choice.has("finish_reason") && choice.get("finish_reason").isTextual()) {
                                    finished = choice.get("finish_reason").asText();
                                }
                                JsonNode delta = choice.path("delta");
                                if (delta.has("refusal") && delta.get("refusal").isTextual() && !delta.get("refusal").asText().isEmpty()) {
                                    throw new IllegalStateException("Upstream model refused the request");
                                }
                                String rDelta = delta.has("reasoning_content") && delta.get("reasoning_content").isTextual()
                                        ? delta.get("reasoning_content").asText()
                                        : (delta.has("reasoning") && delta.get("reasoning").isTextual() ? delta.get("reasoning").asText() : "");
                                if (!rDelta.isEmpty()) {
                                    if (reasoningItem == null) {
                                        reasoningItem = objectMapper.createObjectNode();
                                        reasoningItem.put("id", "rs_" + UUID.randomUUID());
                                        reasoningItem.put("type", "reasoning");
                                        reasoningItem.putArray("summary");
                                        reasoningOutputIndex = output.size();
                                        output.add(reasoningItem);
                                        final ObjectNode rSnap = reasoningItem.deepCopy();
                                        final int rIdx = reasoningOutputIndex;
                                        emitSeq(emitter, sequence, "response.output_item.added", evt -> {
                                            evt.put("output_index", rIdx);
                                            evt.set("item", rSnap);
                                        });
                                        final String rId = reasoningItem.get("id").asText();
                                        emitSeq(emitter, sequence, "response.reasoning_summary_part.added", evt -> {
                                            evt.put("item_id", rId);
                                            evt.put("output_index", rIdx);
                                            evt.put("summary_index", 0);
                                            ObjectNode part = evt.putObject("part");
                                            part.put("type", "summary_text");
                                            part.put("text", "");
                                        });
                                    }
                                    reasoningText.append(rDelta);
                                    final String rId = reasoningItem.get("id").asText();
                                    final int rIdx = reasoningOutputIndex;
                                    final String chunkDelta = rDelta;
                                    emitSeq(emitter, sequence, "response.reasoning_summary_text.delta", evt -> {
                                        evt.put("item_id", rId);
                                        evt.put("output_index", rIdx);
                                        evt.put("summary_index", 0);
                                        evt.put("delta", chunkDelta);
                                    });
                                }

                                String cDelta = delta.has("content") && delta.get("content").isTextual()
                                        ? delta.get("content").asText() : "";
                                if (!cDelta.isEmpty()) {
                                    if (messageItem == null) {
                                        messageItem = objectMapper.createObjectNode();
                                        messageItem.put("id", "msg_" + UUID.randomUUID());
                                        messageItem.put("type", "message");
                                        messageItem.put("role", "assistant");
                                        messageItem.put("status", "in_progress");
                                        messageItem.putArray("content");
                                        messageOutputIndex = output.size();
                                        output.add(messageItem);
                                        final ObjectNode mSnap = messageItem.deepCopy();
                                        final int mIdx = messageOutputIndex;
                                        emitSeq(emitter, sequence, "response.output_item.added", evt -> {
                                            evt.put("output_index", mIdx);
                                            evt.set("item", mSnap);
                                        });
                                        final String mId = messageItem.get("id").asText();
                                        emitSeq(emitter, sequence, "response.content_part.added", evt -> {
                                            evt.put("item_id", mId);
                                            evt.put("output_index", mIdx);
                                            evt.put("content_index", 0);
                                            ObjectNode part = evt.putObject("part");
                                            part.put("type", "output_text");
                                            part.put("text", "");
                                            part.putArray("annotations");
                                        });
                                    }
                                    messageText.append(cDelta);
                                    final String mId = messageItem.get("id").asText();
                                    final int mIdx = messageOutputIndex;
                                    final String chunkDelta = cDelta;
                                    emitSeq(emitter, sequence, "response.output_text.delta", evt -> {
                                        evt.put("item_id", mId);
                                        evt.put("output_index", mIdx);
                                        evt.put("content_index", 0);
                                        evt.put("delta", chunkDelta);
                                    });
                                }

                                if (delta.path("tool_calls").isArray()) {
                                    for (JsonNode tc : delta.path("tool_calls")) {
                                        int idx = tc.path("index").asInt(0);
                                        PendingToolCall state = calls.computeIfAbsent(idx, k -> {
                                            ObjectNode item = objectMapper.createObjectNode();
                                            item.put("id", "fc_" + UUID.randomUUID());
                                            int outIdx = output.size();
                                            output.add(item);
                                            return new PendingToolCall(item, outIdx);
                                        });
                                        if (tc.has("id") && tc.get("id").isTextual()) {
                                            state.callId.append(tc.get("id").asText());
                                        }
                                        JsonNode fn = tc.path("function");
                                        if (fn.has("name") && fn.get("name").isTextual()) {
                                            state.name.append(fn.get("name").asText());
                                        }
                                        if (fn.has("arguments") && fn.get("arguments").isTextual()) {
                                            state.args.append(fn.get("arguments").asText());
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if (eof) {
                        break;
                    }
                } else if (line.startsWith("data:")) {
                    String data = line.substring(5);
                    if (data.startsWith(" ")) {
                        data = data.substring(1);
                    }
                    dataLines.add(data);
                }
            }
        }

        if (finished == null) {
            if (!calls.isEmpty()) {
                finished = "tool_calls";
            } else if (messageItem != null || reasoningItem != null) {
                finished = "stop";
            } else {
                throw new IllegalStateException("Upstream stream ended before finish_reason");
            }
        }

        for (PendingToolCall state : calls.values()) {
            String fnName = state.name.toString();
            String callId = state.callId.toString();
            String rawArgs = state.args.toString();
            if (fnName.isEmpty() || callId.isEmpty()) {
                throw new IllegalStateException("Incomplete tool call identity");
            }
            if ("tool_search".equals(fnName) && translated.toolSearch()) {
                state.item.put("type", "tool_search_call");
                state.item.put("execution", "client");
                state.item.put("call_id", callId);
                state.item.put("status", "in_progress");
                state.item.putObject("arguments");
                final ObjectNode snap = state.item.deepCopy();
                emitSeq(emitter, sequence, "response.output_item.added", evt -> {
                    evt.put("output_index", state.outputIndex);
                    evt.set("item", snap);
                });
                state.item.put("status", "completed");
                state.item.set("arguments", objectMapper.readTree(rawArgs.isEmpty() ? "{}" : rawArgs));
                continue;
            }

            boolean isCustom = translated.customTools().contains(fnName);
            ToolNamespaceTarget original = translated.toolNames().get(fnName);
            state.item.put("type", isCustom ? "custom_tool_call" : "function_call");
            state.item.put("name", original != null ? original.name() : fnName);
            if (original != null) {
                state.item.put("namespace", original.namespace());
            }
            state.item.put("call_id", callId);
            state.item.put("status", "in_progress");
            state.item.put(isCustom ? "input" : "arguments", "");
            final ObjectNode snap = state.item.deepCopy();
            emitSeq(emitter, sequence, "response.output_item.added", evt -> {
                evt.put("output_index", state.outputIndex);
                evt.set("item", snap);
            });

            String value;
            if (isCustom) {
                JsonNode parsedArgs = objectMapper.readTree(rawArgs.isEmpty() ? "{}" : rawArgs);
                value = parsedArgs.path("input").asText(rawArgs);
            } else {
                value = rawArgs.isEmpty() ? "{}" : rawArgs;
            }
            state.item.put(isCustom ? "input" : "arguments", value);
            state.item.put("status", "completed");
            String evtBase = isCustom ? "custom_tool_call_input" : "function_call_arguments";
            String fieldName = isCustom ? "input" : "arguments";
            String itemId = state.item.get("id").asText();
            emitSeq(emitter, sequence, "response." + evtBase + ".delta", evt -> {
                evt.put("item_id", itemId);
                evt.put("output_index", state.outputIndex);
                evt.put("delta", value);
            });
            emitSeq(emitter, sequence, "response." + evtBase + ".done", evt -> {
                evt.put("item_id", itemId);
                evt.put("output_index", state.outputIndex);
                evt.put(fieldName, value);
            });
        }

        if (messageItem != null) {
            messageItem.put("status", "completed");
            ObjectNode part = objectMapper.createObjectNode();
            part.put("type", "output_text");
            part.put("text", messageText.toString());
            part.putArray("annotations");
            ArrayNode contentArr = objectMapper.createArrayNode();
            contentArr.add(part);
            messageItem.set("content", contentArr);
            final String mId = messageItem.get("id").asText();
            final int mIdx = messageOutputIndex;
            final String fullText = messageText.toString();
            emitSeq(emitter, sequence, "response.output_text.done", evt -> {
                evt.put("item_id", mId);
                evt.put("output_index", mIdx);
                evt.put("content_index", 0);
                evt.put("text", fullText);
            });
            emitSeq(emitter, sequence, "response.content_part.done", evt -> {
                evt.put("item_id", mId);
                evt.put("output_index", mIdx);
                evt.put("content_index", 0);
                evt.set("part", part.deepCopy());
            });
        }

        if (reasoningItem != null) {
            ObjectNode part = objectMapper.createObjectNode();
            part.put("type", "summary_text");
            part.put("text", reasoningText.toString());
            ArrayNode summaryArr = objectMapper.createArrayNode();
            summaryArr.add(part);
            reasoningItem.set("summary", summaryArr);
            final String rId = reasoningItem.get("id").asText();
            final int rIdx = reasoningOutputIndex;
            final String fullReasoning = reasoningText.toString();
            emitSeq(emitter, sequence, "response.reasoning_summary_text.done", evt -> {
                evt.put("item_id", rId);
                evt.put("output_index", rIdx);
                evt.put("summary_index", 0);
                evt.put("text", fullReasoning);
            });
            emitSeq(emitter, sequence, "response.reasoning_summary_part.done", evt -> {
                evt.put("item_id", rId);
                evt.put("output_index", rIdx);
                evt.put("summary_index", 0);
                evt.set("part", part.deepCopy());
            });
        }

        for (int i = 0; i < output.size(); i++) {
            final int idx = i;
            final ObjectNode itemSnap = output.get(i).deepCopy();
            emitSeq(emitter, sequence, "response.output_item.done", evt -> {
                evt.put("output_index", idx);
                evt.set("item", itemSnap);
            });
        }

        boolean incomplete = "length".equals(finished);
        ObjectNode finalResponse = buildResponse.apply(incomplete ? "incomplete" : "completed");
        emitSeq(emitter, sequence, incomplete ? "response.incomplete" : "response.completed",
                evt -> evt.set("response", finalResponse.deepCopy()));
        return finalResponse;
    }

    @FunctionalInterface
    private interface NodePopulator {
        void accept(ObjectNode node);
    }

    private void emitSeq(EventEmitter emitter, int[] seq, String type, NodePopulator populator) throws IOException {
        ObjectNode evt = objectMapper.createObjectNode();
        evt.put("type", type);
        evt.put("sequence_number", seq[0]++);
        populator.accept(evt);
        emitter.emit(evt);
    }

    private void writeSseEvent(OutputStream out, ObjectNode event) throws IOException {
        String type = event.path("type").asText("message");
        String chunk = "event: " + type + "\ndata: " + objectMapper.writeValueAsString(event) + "\n\n";
        out.write(chunk.getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    private static void sendJsonError(HttpExchange exchange, int code, String message) throws IOException {
        String safe = (message != null ? message : "error")
                .replace("\\", "\\\\")
                .replace("\"", "'")
                .replace("\r", " ")
                .replace("\n", " ");
        byte[] body = ("{\"error\":{\"message\":\"" + safe + "\"}}").getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.sendResponseHeaders(code, body.length);
        try (OutputStream out = exchange.getResponseBody()) {
            out.write(body);
        }
    }
}
