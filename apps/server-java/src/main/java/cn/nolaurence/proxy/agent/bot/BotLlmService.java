package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Service;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;

/**
 * 对应 apps/server/src/bot/botLlm.ts，解析 Bot 可用模型并执行流式多协议对话补全
 * （OpenAI Chat Completions / OpenAI Responses / Anthropic Messages / Azure OpenAI）。
 */
@Service
public class BotLlmService {

    private static final String DEFAULT_AZURE_API_VERSION = "2024-10-21";

    private final AppStoreService store;
    private final ObjectMapper objectMapper;
    private final HttpClient httpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(30)).build();

    public record ResolvedTarget(
            SettingsModels.ModelProviderConfig provider,
            String modelId,
            String label
    ) {
    }

    public record StreamResult(String content, String reasoning) {
    }

    public BotLlmService(AppStoreService store, ObjectMapper objectMapper) {
        this.store = store;
        this.objectMapper = objectMapper;
    }

    public List<BotStoreService.BotModelOption> listBotModels() {
        List<BotStoreService.BotModelOption> out = new ArrayList<>();
        for (SettingsModels.ModelProviderConfig p : store.getSettings().getProviders()) {
            if (p.models() == null) {
                continue;
            }
            for (SettingsModels.ModelEntry m : p.models()) {
                String label = p.name() + " / " + (m.name() != null && !m.name().isBlank() ? m.name() : m.id());
                out.add(new BotStoreService.BotModelOption(p.id(), p.name(), m.id(), label));
            }
        }
        String envBase = System.getenv("BOT_API_BASE_URL");
        String envModel = System.getenv("BOT_MODEL");
        if (out.isEmpty() && envBase != null && !envBase.isBlank() && envModel != null && !envModel.isBlank()) {
            out.add(new BotStoreService.BotModelOption("bot-env", "Bot Env", envModel.trim(), "Bot Env / " + envModel.trim()));
        }
        return out;
    }

    public ResolvedTarget resolveTarget(BotStoreService.BotModelSelection requested, BotStoreService.BotModelSelection saved) {
        BotStoreService.BotModelSelection pick = requested != null ? requested : saved;
        if (pick != null) {
            ResolvedTarget found = matchConfigured(pick.providerId(), pick.modelId());
            if (found != null) {
                return found;
            }
        }
        SettingsModels.ModelRef def = store.getSettings().getDefaultModel();
        if (def != null) {
            ResolvedTarget found = matchConfigured(def.providerId(), def.modelId());
            if (found != null) {
                return found;
            }
        }
        for (SettingsModels.ModelProviderConfig p : store.getSettings().getProviders()) {
            if (p.models() != null && !p.models().isEmpty()) {
                SettingsModels.ModelEntry m = p.models().get(0);
                String label = p.name() + " / " + (m.name() != null && !m.name().isBlank() ? m.name() : m.id());
                return new ResolvedTarget(p, m.id(), label);
            }
        }
        String envBase = System.getenv("BOT_API_BASE_URL");
        String envModel = System.getenv("BOT_MODEL");
        if (envBase != null && !envBase.isBlank() && envModel != null && !envModel.isBlank()) {
            String rawType = System.getenv("BOT_API_TYPE");
            String type = "anthropic".equalsIgnoreCase(rawType) ? "anthropic"
                    : "azure".equalsIgnoreCase(rawType) ? "azure" : "openai";
            String rawWire = System.getenv("BOT_WIRE_API");
            String wireApi = "responses".equalsIgnoreCase(rawWire) ? "responses" : "completions";
            SettingsModels.ModelProviderConfig envProvider = new SettingsModels.ModelProviderConfig(
                    "bot-env", "Bot Env", type, envBase.trim(), System.getenv("BOT_API_KEY"), wireApi,
                    System.getenv("BOT_AZURE_API_VERSION"), List.of()
            );
            return new ResolvedTarget(envProvider, envModel.trim(), "Bot Env / " + envModel.trim());
        }
        return null;
    }

    static String buildEndpoint(SettingsModels.ModelProviderConfig provider, String modelId) {
        String base = provider.baseUrl().trim().replaceAll("/+$", "");
        if ("anthropic".equalsIgnoreCase(provider.type())) {
            if (base.endsWith("/messages")) {
                return base;
            }
            if (base.endsWith("/v1")) {
                return base + "/messages";
            }
            return base + "/v1/messages";
        }
        if ("azure".equalsIgnoreCase(provider.type())) {
            String path = base.contains("/chat/completions")
                    ? base
                    : base + "/openai/deployments/" + URLEncoder.encode(modelId, StandardCharsets.UTF_8) + "/chat/completions";
            if (!path.contains("api-version=")) {
                String ver = provider.azureApiVersion() != null && !provider.azureApiVersion().isBlank()
                        ? provider.azureApiVersion().trim()
                        : DEFAULT_AZURE_API_VERSION;
                path += (path.contains("?") ? "&" : "?") + "api-version=" + URLEncoder.encode(ver, StandardCharsets.UTF_8);
            }
            return path;
        }
        if ("responses".equalsIgnoreCase(provider.wireApi())) {
            return base.endsWith("/responses") ? base : base + "/responses";
        }
        return base.endsWith("/chat/completions") ? base : base + "/chat/completions";
    }

    public StreamResult streamChatCompletion(
            ResolvedTarget target,
            String summary,
            List<BotStoreService.BotMessageDto> history,
            Consumer<String> onDelta,
            Consumer<String> onReasoning,
            AtomicBoolean cancelled
    ) throws Exception {
        SettingsModels.ModelProviderConfig provider = target.provider();
        StringBuilder sys = new StringBuilder("你是 Cloud Coding Agent 内置智能助理，请使用中文简洁专业地回复用户。");
        if (summary != null && !summary.isBlank()) {
            sys.append("\n\n历史对话摘要：\n").append(summary);
        }
        String systemText = sys.toString();

        boolean isAnthropic = "anthropic".equalsIgnoreCase(provider.type());
        boolean isAzure = "azure".equalsIgnoreCase(provider.type());
        boolean isResponses = !isAnthropic && !isAzure && "responses".equalsIgnoreCase(provider.wireApi());

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("model", target.modelId());
        body.put("stream", true);

        if (isAnthropic) {
            body.put("max_tokens", 4096);
            body.put("system", systemText);
            List<Map<String, String>> messages = new ArrayList<>();
            for (BotStoreService.BotMessageDto m : history) {
                messages.add(Map.of("role", "assistant".equals(m.role()) ? "assistant" : "user",
                        "content", m.content() != null ? m.content() : ""));
            }
            body.put("messages", messages);
        } else if (isResponses) {
            body.put("instructions", systemText);
            List<Map<String, String>> input = new ArrayList<>();
            for (BotStoreService.BotMessageDto m : history) {
                input.add(Map.of("role", "assistant".equals(m.role()) ? "assistant" : "user",
                        "content", m.content() != null ? m.content() : ""));
            }
            body.put("input", input);
        } else {
            List<Map<String, String>> messages = new ArrayList<>();
            messages.add(Map.of("role", "system", "content", systemText));
            for (BotStoreService.BotMessageDto m : history) {
                messages.add(Map.of("role", m.role(), "content", m.content() != null ? m.content() : ""));
            }
            body.put("messages", messages);
        }

        String endpoint = buildEndpoint(provider, target.modelId());
        HttpRequest.Builder req = HttpRequest.newBuilder(URI.create(endpoint))
                .timeout(Duration.ofMinutes(5))
                .header("Content-Type", "application/json")
                .header("Accept", "text/event-stream")
                .POST(HttpRequest.BodyPublishers.ofString(objectMapper.writeValueAsString(body), StandardCharsets.UTF_8));

        if (isAnthropic) {
            req.header("anthropic-version", "2023-06-01");
            if (provider.apiKey() != null && !provider.apiKey().isBlank()) {
                req.header("x-api-key", provider.apiKey());
            }
        } else if (isAzure) {
            if (provider.apiKey() != null && !provider.apiKey().isBlank()) {
                req.header("api-key", provider.apiKey());
            }
        } else if (provider.apiKey() != null && !provider.apiKey().isBlank()) {
            req.header("Authorization", "Bearer " + provider.apiKey());
        }

        HttpResponse<InputStream> response = httpClient.send(req.build(), HttpResponse.BodyHandlers.ofInputStream());
        if (response.statusCode() < 200 || response.statusCode() >= 300) {
            String errBody;
            try (InputStream errIn = response.body()) {
                errBody = new String(errIn.readAllBytes(), StandardCharsets.UTF_8);
            }
            throw new IllegalStateException("模型调用失败 (HTTP " + response.statusCode() + "): "
                    + (errBody.length() > 300 ? errBody.substring(0, 300) : errBody));
        }

        String respCt = response.headers().firstValue("content-type").orElse("").toLowerCase();
        if (respCt.contains("application/json")) {
            String rawJson;
            try (InputStream in = response.body()) {
                rawJson = new String(in.readAllBytes(), StandardCharsets.UTF_8);
            }
            return parseNonStreamingJson(rawJson, isAnthropic, isResponses, onDelta, onReasoning);
        }

        StringBuilder content = new StringBuilder();
        StringBuilder reasoning = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(response.body(), StandardCharsets.UTF_8))) {
            String line;
            String eventName = "";
            while ((line = br.readLine()) != null) {
                if (cancelled.get()) {
                    break;
                }
                if (line.isEmpty()) {
                    eventName = "";
                    continue;
                }
                if (line.startsWith("event:")) {
                    eventName = line.substring(6).trim();
                    continue;
                }
                if (!line.startsWith("data:")) {
                    continue;
                }
                String payload = line.substring(5).trim();
                if (payload.isEmpty() || "[DONE]".equals(payload)) {
                    continue;
                }
                JsonNode chunk = objectMapper.readTree(payload);
                if (isAnthropic) {
                    String type = chunk.path("type").asText(eventName);
                    if ("content_block_delta".equals(type)) {
                        JsonNode delta = chunk.path("delta");
                        String dType = delta.path("type").asText("");
                        if ("text_delta".equals(dType)) {
                            String text = delta.path("text").asText("");
                            if (!text.isEmpty()) {
                                content.append(text);
                                onDelta.accept(text);
                            }
                        } else if ("thinking_delta".equals(dType)) {
                            String thinking = delta.path("thinking").asText("");
                            if (!thinking.isEmpty()) {
                                reasoning.append(thinking);
                                onReasoning.accept(thinking);
                            }
                        }
                    } else if ("error".equals(type)) {
                        throw new IllegalStateException(chunk.path("error").path("message").asText("Anthropic 流式返回错误"));
                    }
                } else if (isResponses) {
                    String type = chunk.path("type").asText(eventName);
                    if ("response.output_text.delta".equals(type)) {
                        String text = chunk.path("delta").asText("");
                        if (!text.isEmpty()) {
                            content.append(text);
                            onDelta.accept(text);
                        }
                    } else if ("response.reasoning_summary_text.delta".equals(type)
                            || "response.reasoning_text.delta".equals(type)) {
                        String r = chunk.path("delta").asText("");
                        if (!r.isEmpty()) {
                            reasoning.append(r);
                            onReasoning.accept(r);
                        }
                    } else if ("response.failed".equals(type) || "error".equals(type)) {
                        String errMsg = chunk.path("response").path("error").path("message")
                                .asText(chunk.path("error").path("message").asText(chunk.path("message").asText("Responses 模型返回错误")));
                        throw new IllegalStateException(errMsg);
                    }
                } else {
                    JsonNode delta = chunk.path("choices").path(0).path("delta");
                    String textDelta = delta.path("content").asText("");
                    if (!textDelta.isEmpty()) {
                        content.append(textDelta);
                        onDelta.accept(textDelta);
                    }
                    String reasoningDelta = delta.path("reasoning_content").asText(delta.path("reasoning").asText(""));
                    if (!reasoningDelta.isEmpty()) {
                        reasoning.append(reasoningDelta);
                        onReasoning.accept(reasoningDelta);
                    }
                }
            }
        }
        return new StreamResult(content.toString(), reasoning.toString());
    }

    private StreamResult parseNonStreamingJson(
            String rawJson,
            boolean isAnthropic,
            boolean isResponses,
            Consumer<String> onDelta,
            Consumer<String> onReasoning
    ) throws Exception {
        JsonNode root = objectMapper.readTree(rawJson);
        StringBuilder content = new StringBuilder();
        StringBuilder reasoning = new StringBuilder();
        if (isAnthropic) {
            for (JsonNode block : root.path("content")) {
                String bType = block.path("type").asText("");
                if ("text".equals(bType)) {
                    content.append(block.path("text").asText(""));
                } else if ("thinking".equals(bType)) {
                    reasoning.append(block.path("thinking").asText(""));
                }
            }
        } else if (isResponses) {
            if (root.has("output_text") && root.get("output_text").isTextual()) {
                content.append(root.get("output_text").asText());
            }
            for (JsonNode item : root.path("output")) {
                String iType = item.path("type").asText("");
                if ("message".equals(iType) && content.isEmpty()) {
                    for (JsonNode part : item.path("content")) {
                        if (part.has("text") && part.get("text").isTextual()) {
                            content.append(part.get("text").asText());
                        }
                    }
                } else if ("reasoning".equals(iType)) {
                    for (JsonNode part : item.path("summary")) {
                        if (part.has("text") && part.get("text").isTextual()) {
                            reasoning.append(part.get("text").asText());
                        }
                    }
                }
            }
        } else {
            JsonNode msg = root.path("choices").path(0).path("message");
            content.append(msg.path("content").asText(""));
            reasoning.append(msg.path("reasoning_content").asText(msg.path("reasoning").asText("")));
        }
        if (!reasoning.isEmpty()) {
            onReasoning.accept(reasoning.toString());
        }
        if (!content.isEmpty()) {
            onDelta.accept(content.toString());
        }
        return new StreamResult(content.toString(), reasoning.toString());
    }

    private ResolvedTarget matchConfigured(String providerId, String modelId) {
        for (SettingsModels.ModelProviderConfig p : store.getSettings().getProviders()) {
            if (!p.id().equals(providerId) || p.models() == null) {
                continue;
            }
            for (SettingsModels.ModelEntry m : p.models()) {
                if (m.id().equals(modelId)) {
                    String label = p.name() + " / " + (m.name() != null && !m.name().isBlank() ? m.name() : m.id());
                    return new ResolvedTarget(p, m.id(), label);
                }
            }
        }
        return null;
    }
}
