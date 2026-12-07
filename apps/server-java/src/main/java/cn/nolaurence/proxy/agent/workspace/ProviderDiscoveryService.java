package cn.nolaurence.proxy.agent.workspace;

import cn.nolaurence.proxy.agent.protocol.model.ProtocolUtils;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Service;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 对应 apps/server/src/providers.ts，支持 OpenAI 兼容服务自动拉取模型列表与元数据。
 */
@Service
public class ProviderDiscoveryService {

    private static final int MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
    private static final Duration REQUEST_TIMEOUT = Duration.ofSeconds(15);

    private final ObjectMapper objectMapper;
    private final HttpClient httpClient;

    public ProviderDiscoveryService(ObjectMapper objectMapper) {
        this.objectMapper = objectMapper;
        this.httpClient = HttpClient.newBuilder()
                .connectTimeout(REQUEST_TIMEOUT)
                .followRedirects(HttpClient.Redirect.NORMAL)
                .build();
    }

    public static URI buildProviderModelsUri(String baseUrl) {
        if (baseUrl == null || baseUrl.isBlank()) {
            throw new IllegalArgumentException("Base URL 格式无效");
        }
        URI uri;
        try {
            uri = URI.create(baseUrl.trim());
        } catch (IllegalArgumentException ex) {
            throw new IllegalArgumentException("Base URL 格式无效");
        }
        String scheme = uri.getScheme();
        if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
            throw new IllegalArgumentException("Base URL 仅支持 HTTP 或 HTTPS");
        }
        if (uri.getUserInfo() != null && !uri.getUserInfo().isEmpty()) {
            throw new IllegalArgumentException("Base URL 不能包含用户名或密码");
        }
        if (uri.getHost() == null || uri.getHost().isBlank()) {
            throw new IllegalArgumentException("Base URL 格式无效");
        }
        String rawPath = uri.getPath() == null ? "" : uri.getPath().replaceAll("/+$", "");
        String nextPath = rawPath + "/models";
        try {
            return new URI(uri.getScheme(), null, uri.getHost(), uri.getPort(), nextPath, uri.getQuery(), null);
        } catch (Exception ex) {
            throw new IllegalArgumentException("Base URL 格式无效");
        }
    }

    public List<SettingsModels.ModelEntry> discover(SettingsModels.ProviderModelDiscoveryConfig provider) {
        if (provider == null || !"openai".equals(provider.type())) {
            throw new IllegalArgumentException("当前仅支持自动获取 OpenAI 兼容服务的模型列表");
        }
        String apiKey = provider.apiKey() != null && !provider.apiKey().isBlank() ? provider.apiKey().trim() : null;
        URI targetUri = buildProviderModelsUri(provider.baseUrl());

        HttpRequest.Builder reqBuilder = HttpRequest.newBuilder(targetUri)
                .timeout(REQUEST_TIMEOUT)
                .header("Accept", "application/json")
                .GET();
        if (apiKey != null) {
            reqBuilder.header("Authorization", "Bearer " + apiKey);
        }

        HttpResponse<InputStream> response;
        try {
            response = httpClient.send(reqBuilder.build(), HttpResponse.BodyHandlers.ofInputStream());
        } catch (HttpTimeoutException ex) {
            throw new IllegalStateException("获取模型列表超时");
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("获取模型列表已中断");
        } catch (IOException ex) {
            throw new IllegalStateException("连接模型服务失败: " + sanitizeMessage(ex.getMessage(), apiKey));
        }

        String body = readBoundedBody(response);
        JsonNode payload = parseJsonSafely(body);
        if (response.statusCode() < 200 || response.statusCode() >= 300) {
            String detail = extractErrorDetail(payload, body);
            throw new IllegalStateException("获取模型列表失败 (HTTP " + response.statusCode() + "): "
                    + sanitizeMessage(detail, apiKey));
        }
        return parseModels(payload);
    }

    List<SettingsModels.ModelEntry> parseModels(JsonNode payload) {
        JsonNode candidates = null;
        if (payload != null) {
            if (payload.isArray()) {
                candidates = payload;
            } else if (payload.isObject()) {
                if (payload.has("data") && payload.get("data").isArray()) {
                    candidates = payload.get("data");
                } else if (payload.has("models") && payload.get("models").isArray()) {
                    candidates = payload.get("models");
                }
            }
        }
        if (candidates == null) {
            throw new IllegalArgumentException("模型服务返回的数据格式不受支持");
        }

        Map<String, SettingsModels.ModelEntry> map = new LinkedHashMap<>();
        for (JsonNode candidate : candidates) {
            String id = "";
            if (candidate.isTextual()) {
                id = candidate.asText().trim();
            } else if (candidate.isObject() && candidate.has("id") && candidate.get("id").isTextual()) {
                id = candidate.get("id").asText().trim();
            }
            if (id.isEmpty() || map.containsKey(id)) {
                continue;
            }

            String name = null;
            Integer contextWindowTokens = null;
            Boolean reasoningEffort = null;
            List<String> supportedEfforts = null;
            String defaultEffort = null;

            if (candidate.isObject()) {
                String rawName = firstText(candidate.get("name"), candidate.get("display_name"), candidate.get("displayName"));
                if (rawName != null && !rawName.equals(id)) {
                    name = rawName;
                }
                JsonNode caps = candidate.has("capabilities") && candidate.get("capabilities").isObject()
                        ? candidate.get("capabilities") : null;
                JsonNode supports = caps != null && caps.has("supports") && caps.get("supports").isObject()
                        ? caps.get("supports") : null;
                JsonNode limits = caps != null && caps.has("limits") && caps.get("limits").isObject()
                        ? caps.get("limits") : null;

                JsonNode rawEfforts = firstArray(
                        candidate.get("supportedReasoningEfforts"),
                        candidate.get("supported_reasoning_efforts"),
                        candidate.get("reasoningEfforts"),
                        candidate.get("reasoning_efforts"),
                        get(caps, "supportedReasoningEfforts"),
                        get(caps, "supported_reasoning_efforts"),
                        get(caps, "reasoningEffort"),
                        get(caps, "reasoning_effort"),
                        get(supports, "reasoningEffort"),
                        get(supports, "reasoning_effort")
                );
                if (rawEfforts != null) {
                    List<String> rawList = new ArrayList<>();
                    for (JsonNode n : rawEfforts) {
                        if (n.isTextual()) {
                            rawList.add(n.asText());
                        }
                    }
                    List<String> normalized = ProtocolUtils.normalizeReasoningEfforts(rawList);
                    if (normalized != null && (!normalized.isEmpty() || rawEfforts.isEmpty())) {
                        supportedEfforts = normalized;
                    }
                }

                String candidateDefault = firstReasoning(
                        candidate.get("defaultReasoningEffort"),
                        candidate.get("default_reasoning_effort"),
                        get(caps, "defaultReasoningEffort"),
                        get(caps, "default_reasoning_effort")
                );
                if (candidateDefault != null && (supportedEfforts == null || supportedEfforts.contains(candidateDefault))) {
                    defaultEffort = candidateDefault;
                }

                Boolean flag = firstBoolean(
                        candidate.get("reasoningEffort"),
                        candidate.get("reasoning_effort"),
                        get(caps, "reasoningEffort"),
                        get(caps, "reasoning_effort"),
                        get(supports, "reasoningEffort"),
                        get(supports, "reasoning_effort")
                );
                if (Boolean.FALSE.equals(flag)) {
                    reasoningEffort = Boolean.FALSE;
                }

                contextWindowTokens = firstContextWindow(
                        candidate.get("contextWindowTokens"),
                        candidate.get("context_window"),
                        candidate.get("contextWindow"),
                        candidate.get("context_length"),
                        candidate.get("contextLength"),
                        candidate.get("max_context_window_tokens"),
                        candidate.get("maxContextWindowTokens"),
                        get(caps, "contextWindowTokens"),
                        get(caps, "context_window"),
                        get(caps, "contextWindow"),
                        get(caps, "context_length"),
                        get(caps, "max_context_window_tokens"),
                        get(limits, "contextWindowTokens"),
                        get(limits, "context_window"),
                        get(limits, "context_length"),
                        get(limits, "max_context_window_tokens")
                );
            }

            map.put(id, new SettingsModels.ModelEntry(
                    id, name, contextWindowTokens, reasoningEffort, supportedEfforts, defaultEffort
            ));
        }

        List<SettingsModels.ModelEntry> result = new ArrayList<>(map.values());
        result.sort(Comparator.comparing(SettingsModels.ModelEntry::id));
        return result;
    }

    private String readBoundedBody(HttpResponse<InputStream> response) {
        long declared = response.headers().firstValueAsLong("content-length").orElse(-1L);
        if (declared > MAX_RESPONSE_BYTES) {
            throw new IllegalStateException("模型服务响应过大");
        }
        try (InputStream in = response.body(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            if (in == null) {
                return "";
            }
            byte[] buf = new byte[8192];
            int total = 0;
            int read;
            while ((read = in.read(buf)) != -1) {
                total += read;
                if (total > MAX_RESPONSE_BYTES) {
                    throw new IllegalStateException("模型服务响应过大");
                }
                out.write(buf, 0, read);
            }
            return out.toString(StandardCharsets.UTF_8);
        } catch (IOException ex) {
            throw new IllegalStateException("读取模型服务响应失败: " + ex.getMessage());
        }
    }

    private JsonNode parseJsonSafely(String body) {
        if (body == null || body.isBlank()) {
            return null;
        }
        try {
            return objectMapper.readTree(body);
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String extractErrorDetail(JsonNode payload, String fallback) {
        if (payload != null && payload.isObject()) {
            JsonNode err = payload.get("error");
            if (err != null && err.isObject() && err.has("message") && err.get("message").isTextual()) {
                return err.get("message").asText();
            }
            if (err != null && err.isTextual()) {
                return err.asText();
            }
            if (payload.has("message") && payload.get("message").isTextual()) {
                return payload.get("message").asText();
            }
            if (payload.has("detail") && payload.get("detail").isTextual()) {
                return payload.get("detail").asText();
            }
        }
        return fallback == null ? "" : fallback;
    }

    private static String sanitizeMessage(String message, String apiKey) {
        String s = message == null ? "" : message.replaceAll("\\s+", " ").trim();
        if (apiKey != null && !apiKey.isEmpty()) {
            s = s.replace(apiKey, "[已隐藏]");
        }
        return s.length() > 500 ? s.substring(0, 500) : s;
    }

    private static JsonNode get(JsonNode obj, String key) {
        return obj != null && obj.isObject() ? obj.get(key) : null;
    }

    private static String firstText(JsonNode... nodes) {
        for (JsonNode n : nodes) {
            if (n != null && n.isTextual() && !n.asText().isBlank()) {
                return n.asText().trim();
            }
        }
        return null;
    }

    private static JsonNode firstArray(JsonNode... nodes) {
        for (JsonNode n : nodes) {
            if (n != null && n.isArray()) {
                return n;
            }
        }
        return null;
    }

    private static Boolean firstBoolean(JsonNode... nodes) {
        for (JsonNode n : nodes) {
            if (n != null && n.isBoolean()) {
                return n.asBoolean();
            }
        }
        return null;
    }

    private static String firstReasoning(JsonNode... nodes) {
        for (JsonNode n : nodes) {
            if (n != null && n.isTextual() && ProtocolUtils.isReasoningEffort(n.asText())) {
                return n.asText();
            }
        }
        return null;
    }

    private static Integer firstContextWindow(JsonNode... nodes) {
        for (JsonNode n : nodes) {
            if (n == null || n.isNull()) {
                continue;
            }
            Object raw = n.isNumber() ? n.numberValue() : (n.isTextual() ? n.asText() : null);
            Integer parsed = ProtocolUtils.normalizeContextWindowTokens(raw);
            if (parsed != null) {
                return parsed;
            }
        }
        return null;
    }
}
