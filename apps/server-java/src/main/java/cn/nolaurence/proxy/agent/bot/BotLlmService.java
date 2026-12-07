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
 * 对应 apps/server/src/bot/botLlm.ts，解析 Bot 可用模型并执行流式 OpenAI 兼容对话补全。
 */
@Service
public class BotLlmService {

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
                out.add(new BotStoreService.BotModelOption(p.id(), m.id(), label));
            }
        }
        String envBase = System.getenv("BOT_API_BASE_URL");
        String envModel = System.getenv("BOT_MODEL");
        if (out.isEmpty() && envBase != null && !envBase.isBlank() && envModel != null && !envModel.isBlank()) {
            out.add(new BotStoreService.BotModelOption("bot-env", envModel.trim(), "Bot Env / " + envModel.trim()));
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
            SettingsModels.ModelProviderConfig envProvider = new SettingsModels.ModelProviderConfig(
                    "bot-env", "Bot Env", "openai", envBase.trim(), System.getenv("BOT_API_KEY"), "completions", null, List.of()
            );
            return new ResolvedTarget(envProvider, envModel.trim(), "Bot Env / " + envModel.trim());
        }
        return null;
    }

    public StreamResult streamChatCompletion(
            ResolvedTarget target,
            String summary,
            List<BotStoreService.BotMessageDto> history,
            Consumer<String> onDelta,
            Consumer<String> onReasoning,
            AtomicBoolean cancelled
    ) throws Exception {
        List<Map<String, String>> messages = new ArrayList<>();
        StringBuilder sys = new StringBuilder("你是 Cloud Coding Agent 内置智能助理，请使用中文简洁专业地回复用户。");
        if (summary != null && !summary.isBlank()) {
            sys.append("\n\n历史对话摘要：\n").append(summary);
        }
        messages.add(Map.of("role", "system", "content", sys.toString()));
        for (BotStoreService.BotMessageDto m : history) {
            messages.add(Map.of("role", m.role(), "content", m.content() != null ? m.content() : ""));
        }

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("model", target.modelId());
        body.put("stream", true);
        body.put("messages", messages);

        String endpoint = target.provider().baseUrl().trim().replaceAll("/+$", "") + "/chat/completions";
        HttpRequest.Builder req = HttpRequest.newBuilder(URI.create(endpoint))
                .timeout(Duration.ofMinutes(5))
                .header("Content-Type", "application/json")
                .header("Accept", "text/event-stream")
                .POST(HttpRequest.BodyPublishers.ofString(objectMapper.writeValueAsString(body), StandardCharsets.UTF_8));
        if (target.provider().apiKey() != null && !target.provider().apiKey().isBlank()) {
            req.header("Authorization", "Bearer " + target.provider().apiKey());
        }

        HttpResponse<InputStream> response = httpClient.send(req.build(), HttpResponse.BodyHandlers.ofInputStream());
        if (response.statusCode() < 200 || response.statusCode() >= 300) {
            String errBody = new String(response.body().readAllBytes(), StandardCharsets.UTF_8);
            throw new IllegalStateException("模型调用失败 (HTTP " + response.statusCode() + "): "
                    + (errBody.length() > 300 ? errBody.substring(0, 300) : errBody));
        }

        StringBuilder content = new StringBuilder();
        StringBuilder reasoning = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(response.body(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                if (cancelled.get()) {
                    break;
                }
                if (!line.startsWith("data:")) {
                    continue;
                }
                String payload = line.substring(5).trim();
                if (payload.isEmpty() || "[DONE]".equals(payload)) {
                    continue;
                }
                JsonNode chunk = objectMapper.readTree(payload);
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
