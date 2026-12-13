package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import com.fasterxml.jackson.annotation.JsonInclude;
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
import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;

/**
 * 对应 apps/server/src/bot/botLlm.ts，解析 Bot 可用模型并执行流式/非流式多协议对话补全与工具调用循环
 * （OpenAI Chat Completions / OpenAI Responses / Anthropic Messages / Azure OpenAI）。
 */
@Service
public class BotLlmService {

    private static final String DEFAULT_AZURE_API_VERSION = "2024-10-21";
    private static final int MAX_CONTEXT_MESSAGES = 40;
    private static final int MAX_CONTEXT_CHARS = 36_000;
    private static final int MAX_TOOL_ROUNDS = 5;
    private static final DateTimeFormatter NOW_FORMATTER =
            DateTimeFormatter.ofPattern("yyyy年MM月dd日 EEEE HH:mm").withZone(ZoneId.systemDefault());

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

    public record ToolDefinition(String name, String description, Map<String, Object> parameters) {
    }

    public record ToolCall(String id, String name, String arguments) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ToolTrace(String name, String label, String summary, boolean ok) {
    }

    public record ToolExecutionResult(String output, ToolTrace trace, boolean memoryMutated) {
    }

    @FunctionalInterface
    public interface ToolExecutor {
        ToolExecutionResult execute(ToolCall call);
    }

    public interface TurnCallbacks {
        void onDelta(String delta);
        void onReasoning(String delta);
        default void onToolStart(String callId, String name, String label) {}
        default void onToolEnd(String callId, String name, String label, boolean ok, String summary) {}
    }

    public record ToolTurnResult(String content, String reasoning, List<ToolTrace> tools, boolean memoryMutated) {
    }

    private record RoundStreamResult(String content, String reasoning, List<ToolCall> toolCalls) {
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

    /**
     * 拼装个人助手系统提示词（包含当前时间、记忆使用规范、工具使用规范与多级记忆上下文）。
     */
    public static String buildBotSystemPrompt(String memoryContext, boolean hasMemoryTools, boolean isCronRun, String cronName) {
        String nowText = NOW_FORMATTER.format(Instant.now());
        List<String> sections = new ArrayList<>();
        sections.add("你是用户的专属个人助手（Personal Bot），风格直接、敏锐、精炼、实用。");
        sections.add("当前时间：" + nowText);
        sections.add(String.join("\n",
                "对话原则：",
                "1. 回答切中要点，避免空话和冗余寒暄；复杂问题先给结论再展开。",
                "2. 你和用户之间只有一条持续的个人对话流；超过 48 小时的旧对话会自动归档为情节记忆并清理原文。",
                "3. 自然运用下方多级长期记忆中的偏好、背景、项目约定与进行中事项，不要生硬重复记忆机制本身。",
                "4. 默认使用中文回复；若用户使用其他语言提问，则顺应对方语言。"
        ));

        if (isCronRun) {
            sections.add("当前是一次由定时任务「" + (cronName != null && !cronName.isBlank() ? cronName : "定时推送")
                    + "」触发的后台主动推送。请结合用户长期记忆中的偏好，直接完成任务指令并输出精炼易读的内容（不要寒暄，不要反问）。");
        } else if (hasMemoryTools) {
            sections.add(String.join("\n",
                    "记忆工具使用规范：",
                    "1. 当用户明确说「记住…」「以后都…」「我偏好…」「帮我记下…」或交代了重要的身份/习惯/项目约定/待办事项时，立即调用 `memory_save` 持久化，不要等 48 小时压缩。",
                    "2. 当用户纠正之前的认知、修改偏好或说明某件事已变更时，调用 `memory_update`（引用上方记忆条目的 `[bot_mem_...]` 或 `[mem0:...]` ID）覆盖旧记忆；若用户要求忘掉某事，调用 `memory_forget`。",
                    "3. 当用户追问更早之前的讨论、历史归档（见 L3 目录）或未在当前上下文出现的项目背景时，调用 `memory_search` 检索 L2 原子记忆与 L3 历史归档。",
                    "4. 仅保存具有跨对话持久价值的信息；不要把一次性闲聊、临时报错栈或琐碎问答写入记忆。"
            ));
        }

        if (memoryContext != null && !memoryContext.isBlank()) {
            sections.add(memoryContext.trim());
        }
        return String.join("\n\n", sections);
    }

    /**
     * L0 工作记忆裁剪：保留最近 MAX_CONTEXT_MESSAGES 条且不超过 MAX_CONTEXT_CHARS 字符，过滤 Cron 推送噪音。
     */
    public static List<BotStoreService.BotMessageDto> selectWorkingContextMessages(List<BotStoreService.BotMessageDto> history) {
        if (history == null || history.isEmpty()) {
            return List.of();
        }
        List<BotStoreService.BotMessageDto> filtered = new ArrayList<>();
        for (BotStoreService.BotMessageDto m : history) {
            if (isCronMessage(m)) {
                continue;
            }
            filtered.add(m);
        }
        int start = Math.max(0, filtered.size() - MAX_CONTEXT_MESSAGES);
        List<BotStoreService.BotMessageDto> recent = filtered.subList(start, filtered.size());
        List<BotStoreService.BotMessageDto> selected = new ArrayList<>();
        int charBudget = MAX_CONTEXT_CHARS;
        for (int i = recent.size() - 1; i >= 0; i--) {
            BotStoreService.BotMessageDto msg = recent.get(i);
            int len = msg.content() != null ? msg.content().length() : 0;
            if (!selected.isEmpty() && len > charBudget) {
                break;
            }
            selected.add(msg);
            charBudget -= len;
        }
        List<BotStoreService.BotMessageDto> ordered = new ArrayList<>(selected.size());
        for (int i = selected.size() - 1; i >= 0; i--) {
            ordered.add(selected.get(i));
        }
        return ordered;
    }

    public static boolean isCronMessage(BotStoreService.BotMessageDto msg) {
        if (msg == null || msg.meta() == null) {
            return false;
        }
        Object meta = msg.meta();
        if (meta instanceof JsonNode node) {
            return "cron".equalsIgnoreCase(node.path("kind").asText(""));
        }
        if (meta instanceof Map<?, ?> map) {
            Object kind = map.get("kind");
            return kind != null && "cron".equalsIgnoreCase(String.valueOf(kind));
        }
        return false;
    }

    /**
     * 兼容旧签名的流式对话补全（不带工具调用）。
     */
    public StreamResult streamChatCompletion(
            ResolvedTarget target,
            String summary,
            List<BotStoreService.BotMessageDto> history,
            Consumer<String> onDelta,
            Consumer<String> onReasoning,
            AtomicBoolean cancelled
    ) throws Exception {
        String systemText = buildBotSystemPrompt(summary, false, false, null);
        List<BotStoreService.BotMessageDto> working = selectWorkingContextMessages(history);
        ToolTurnResult turn = streamTurnWithTools(
                target,
                systemText,
                working,
                List.of(),
                null,
                new TurnCallbacks() {
                    @Override
                    public void onDelta(String delta) {
                        onDelta.accept(delta);
                    }

                    @Override
                    public void onReasoning(String delta) {
                        onReasoning.accept(delta);
                    }
                },
                cancelled
        );
        return new StreamResult(turn.content(), turn.reasoning());
    }

    /**
     * 支持多协议工具调用循环的流式对话补全（OpenAI Chat / OpenAI Responses / Anthropic Messages / Azure）。
     */
    public ToolTurnResult streamTurnWithTools(
            ResolvedTarget target,
            String systemText,
            List<BotStoreService.BotMessageDto> history,
            List<ToolDefinition> tools,
            ToolExecutor toolExecutor,
            TurnCallbacks callbacks,
            AtomicBoolean cancelled
    ) throws Exception {
        SettingsModels.ModelProviderConfig provider = target.provider();
        boolean isAnthropic = "anthropic".equalsIgnoreCase(provider.type());
        boolean isAzure = "azure".equalsIgnoreCase(provider.type());
        boolean isResponses = !isAnthropic && !isAzure && "responses".equalsIgnoreCase(provider.wireApi());

        List<Map<String, Object>> wireMessages = buildInitialWireMessages(systemText, history, isAnthropic, isResponses);
        List<ToolTrace> traces = new ArrayList<>();
        StringBuilder fullContent = new StringBuilder();
        StringBuilder fullReasoning = new StringBuilder();
        boolean memoryMutated = false;

        boolean allowTools = tools != null && !tools.isEmpty() && toolExecutor != null;
        int maxRounds = allowTools ? MAX_TOOL_ROUNDS : 1;

        for (int round = 0; round < maxRounds; round++) {
            if (cancelled.get()) {
                break;
            }
            boolean isFinalRound = !allowTools || round == maxRounds - 1;
            List<ToolDefinition> roundTools = isFinalRound ? List.of() : tools;

            RoundStreamResult roundRes = executeStreamingRound(
                    target,
                    systemText,
                    wireMessages,
                    roundTools,
                    isAnthropic,
                    isAzure,
                    isResponses,
                    delta -> {
                        fullContent.append(delta);
                        callbacks.onDelta(delta);
                    },
                    rDelta -> {
                        fullReasoning.append(rDelta);
                        callbacks.onReasoning(rDelta);
                    },
                    cancelled
            );

            if (roundRes.toolCalls().isEmpty() || isFinalRound || cancelled.get()) {
                break;
            }

            // 将本轮 assistant 工具调用与各工具结果回写进协议消息列表
            List<ToolExecutionResult> execResults = new ArrayList<>();
            for (ToolCall call : roundRes.toolCalls()) {
                if (cancelled.get()) {
                    break;
                }
                String label = BotToolService.toolLabel(call.name());
                callbacks.onToolStart(call.id(), call.name(), label);
                ToolExecutionResult exec = toolExecutor.execute(call);
                traces.add(exec.trace());
                if (exec.memoryMutated()) {
                    memoryMutated = true;
                }
                callbacks.onToolEnd(call.id(), call.name(), label, exec.trace().ok(), exec.trace().summary());
                execResults.add(exec);
            }

            appendToolRoundToWireMessages(
                    wireMessages,
                    roundRes.content(),
                    roundRes.toolCalls(),
                    execResults,
                    isAnthropic,
                    isResponses
            );

            if (!fullContent.isEmpty() && fullContent.charAt(fullContent.length() - 1) != '\n') {
                fullContent.append("\n\n");
                callbacks.onDelta("\n\n");
            }
        }

        return new ToolTurnResult(fullContent.toString().trim(), fullReasoning.toString().trim(), traces, memoryMutated);
    }

    /**
     * 非流式纯文本补全（供后台记忆提炼、冲突消解与 48h 情节归档使用）。
     */
    public String completeText(
            ResolvedTarget target,
            String systemPrompt,
            String userPrompt,
            int maxTokens,
            double temperature
    ) throws Exception {
        SettingsModels.ModelProviderConfig provider = target.provider();
        boolean isAnthropic = "anthropic".equalsIgnoreCase(provider.type());
        boolean isAzure = "azure".equalsIgnoreCase(provider.type());
        boolean isResponses = !isAnthropic && !isAzure && "responses".equalsIgnoreCase(provider.wireApi());

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("model", target.modelId());
        body.put("stream", false);

        if (isAnthropic) {
            body.put("max_tokens", Math.max(256, maxTokens));
            body.put("temperature", temperature);
            if (systemPrompt != null && !systemPrompt.isBlank()) {
                body.put("system", systemPrompt);
            }
            body.put("messages", List.of(Map.of("role", "user", "content", userPrompt)));
        } else if (isResponses) {
            if (systemPrompt != null && !systemPrompt.isBlank()) {
                body.put("instructions", systemPrompt);
            }
            body.put("input", List.of(Map.of("role", "user", "content", userPrompt)));
            body.put("max_output_tokens", Math.max(256, maxTokens));
        } else {
            List<Map<String, Object>> messages = new ArrayList<>();
            if (systemPrompt != null && !systemPrompt.isBlank()) {
                messages.add(Map.of("role", "system", "content", systemPrompt));
            }
            messages.add(Map.of("role", "user", "content", userPrompt));
            body.put("messages", messages);
            body.put("max_tokens", Math.max(256, maxTokens));
            body.put("temperature", temperature);
        }

        HttpRequest req = buildHttpRequest(provider, target.modelId(), body, false, Duration.ofSeconds(60));
        HttpResponse<String> response = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (response.statusCode() < 200 || response.statusCode() >= 300) {
            String errBody = response.body() != null ? response.body() : "";
            throw new IllegalStateException("模型补全失败 (HTTP " + response.statusCode() + "): "
                    + (errBody.length() > 300 ? errBody.substring(0, 300) : errBody));
        }
        String respCt = response.headers().firstValue("content-type").orElse("").toLowerCase();
        String raw = response.body() != null ? response.body() : "";
        if (respCt.contains("text/event-stream") || raw.startsWith("event:") || raw.startsWith("data:")) {
            // 某些代理强制返回 SSE，兼容解析
            StringBuilder text = new StringBuilder();
            parseSseLines(raw.lines().toList(), isAnthropic, isResponses, text::append, r -> {}, new AtomicBoolean(false));
            return text.toString().trim();
        }
        RoundStreamResult parsed = parseNonStreamingJson(raw, isAnthropic, isResponses, d -> {}, r -> {});
        return parsed.content().trim();
    }

    // --- Protocol wire helpers ---

    private List<Map<String, Object>> buildInitialWireMessages(
            String systemText,
            List<BotStoreService.BotMessageDto> history,
            boolean isAnthropic,
            boolean isResponses
    ) {
        List<Map<String, Object>> messages = new ArrayList<>();
        if (!isAnthropic && !isResponses) {
            messages.add(Map.of("role", "system", "content", systemText));
        }
        for (BotStoreService.BotMessageDto m : history) {
            String role = "assistant".equals(m.role()) ? "assistant" : "user";
            String content = m.content() != null ? m.content() : "";
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("role", role);
            item.put("content", content);
            messages.add(item);
        }
        return messages;
    }

    private void appendToolRoundToWireMessages(
            List<Map<String, Object>> wireMessages,
            String assistantText,
            List<ToolCall> calls,
            List<ToolExecutionResult> results,
            boolean isAnthropic,
            boolean isResponses
    ) {
        if (isAnthropic) {
            List<Map<String, Object>> assistantBlocks = new ArrayList<>();
            if (assistantText != null && !assistantText.isBlank()) {
                assistantBlocks.add(Map.of("type", "text", "text", assistantText));
            }
            for (ToolCall call : calls) {
                Map<String, Object> inputObj = parseArgumentsMap(call.arguments());
                Map<String, Object> block = new LinkedHashMap<>();
                block.put("type", "tool_use");
                block.put("id", call.id());
                block.put("name", call.name());
                block.put("input", inputObj);
                assistantBlocks.add(block);
            }
            wireMessages.add(Map.of("role", "assistant", "content", assistantBlocks));

            List<Map<String, Object>> userBlocks = new ArrayList<>();
            for (int i = 0; i < calls.size() && i < results.size(); i++) {
                Map<String, Object> resBlock = new LinkedHashMap<>();
                resBlock.put("type", "tool_result");
                resBlock.put("tool_use_id", calls.get(i).id());
                resBlock.put("content", results.get(i).output());
                userBlocks.add(resBlock);
            }
            wireMessages.add(Map.of("role", "user", "content", userBlocks));
            return;
        }

        if (isResponses) {
            if (assistantText != null && !assistantText.isBlank()) {
                wireMessages.add(Map.of("role", "assistant", "content", assistantText));
            }
            for (int i = 0; i < calls.size() && i < results.size(); i++) {
                ToolCall call = calls.get(i);
                Map<String, Object> fc = new LinkedHashMap<>();
                fc.put("type", "function_call");
                fc.put("call_id", call.id());
                fc.put("name", call.name());
                fc.put("arguments", call.arguments() != null && !call.arguments().isBlank() ? call.arguments() : "{}");
                wireMessages.add(fc);

                Map<String, Object> fco = new LinkedHashMap<>();
                fco.put("type", "function_call_output");
                fco.put("call_id", call.id());
                fco.put("output", results.get(i).output());
                wireMessages.add(fco);
            }
            return;
        }

        // OpenAI Chat Completions / Azure
        List<Map<String, Object>> toolCallsWire = new ArrayList<>();
        for (ToolCall call : calls) {
            Map<String, Object> fn = new LinkedHashMap<>();
            fn.put("name", call.name());
            fn.put("arguments", call.arguments() != null && !call.arguments().isBlank() ? call.arguments() : "{}");
            Map<String, Object> tc = new LinkedHashMap<>();
            tc.put("id", call.id());
            tc.put("type", "function");
            tc.put("function", fn);
            toolCallsWire.add(tc);
        }
        Map<String, Object> assistantMsg = new LinkedHashMap<>();
        assistantMsg.put("role", "assistant");
        assistantMsg.put("content", assistantText != null && !assistantText.isEmpty() ? assistantText : "");
        assistantMsg.put("tool_calls", toolCallsWire);
        wireMessages.add(assistantMsg);

        for (int i = 0; i < calls.size() && i < results.size(); i++) {
            ToolCall call = calls.get(i);
            Map<String, Object> toolMsg = new LinkedHashMap<>();
            toolMsg.put("role", "tool");
            toolMsg.put("tool_call_id", call.id());
            toolMsg.put("name", call.name());
            toolMsg.put("content", results.get(i).output());
            wireMessages.add(toolMsg);
        }
    }

    private RoundStreamResult executeStreamingRound(
            ResolvedTarget target,
            String systemText,
            List<Map<String, Object>> wireMessages,
            List<ToolDefinition> tools,
            boolean isAnthropic,
            boolean isAzure,
            boolean isResponses,
            Consumer<String> onDelta,
            Consumer<String> onReasoning,
            AtomicBoolean cancelled
    ) throws Exception {
        SettingsModels.ModelProviderConfig provider = target.provider();
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("model", target.modelId());
        body.put("stream", true);

        if (isAnthropic) {
            body.put("max_tokens", 4096);
            body.put("system", systemText);
            body.put("messages", wireMessages);
            if (tools != null && !tools.isEmpty()) {
                List<Map<String, Object>> anthropicTools = new ArrayList<>();
                for (ToolDefinition t : tools) {
                    anthropicTools.add(Map.of(
                            "name", t.name(),
                            "description", t.description(),
                            "input_schema", t.parameters()
                    ));
                }
                body.put("tools", anthropicTools);
            }
        } else if (isResponses) {
            body.put("instructions", systemText);
            body.put("input", wireMessages);
            if (tools != null && !tools.isEmpty()) {
                List<Map<String, Object>> respTools = new ArrayList<>();
                for (ToolDefinition t : tools) {
                    respTools.add(Map.of(
                            "type", "function",
                            "name", t.name(),
                            "description", t.description(),
                            "parameters", t.parameters()
                    ));
                }
                body.put("tools", respTools);
            }
        } else {
            body.put("messages", wireMessages);
            if (tools != null && !tools.isEmpty()) {
                List<Map<String, Object>> openaiTools = new ArrayList<>();
                for (ToolDefinition t : tools) {
                    openaiTools.add(Map.of(
                            "type", "function",
                            "function", Map.of(
                                    "name", t.name(),
                                    "description", t.description(),
                                    "parameters", t.parameters()
                            )
                    ));
                }
                body.put("tools", openaiTools);
            }
        }

        HttpRequest req = buildHttpRequest(provider, target.modelId(), body, true, Duration.ofMinutes(5));
        HttpResponse<InputStream> response = httpClient.send(req, HttpResponse.BodyHandlers.ofInputStream());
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

        try (BufferedReader br = new BufferedReader(new InputStreamReader(response.body(), StandardCharsets.UTF_8))) {
            return parseSseReader(br, isAnthropic, isResponses, onDelta, onReasoning, cancelled);
        }
    }

    private HttpRequest buildHttpRequest(
            SettingsModels.ModelProviderConfig provider,
            String modelId,
            Map<String, Object> body,
            boolean streaming,
            Duration timeout
    ) throws Exception {
        boolean isAnthropic = "anthropic".equalsIgnoreCase(provider.type());
        boolean isAzure = "azure".equalsIgnoreCase(provider.type());
        String endpoint = buildEndpoint(provider, modelId);
        HttpRequest.Builder req = HttpRequest.newBuilder(URI.create(endpoint))
                .timeout(timeout)
                .header("Content-Type", "application/json")
                .header("Accept", streaming ? "text/event-stream" : "application/json")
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
        return req.build();
    }

    private static final class ToolCallAccumulator {
        String id;
        String name = "";
        final StringBuilder args = new StringBuilder();
    }

    private RoundStreamResult parseSseReader(
            BufferedReader br,
            boolean isAnthropic,
            boolean isResponses,
            Consumer<String> onDelta,
            Consumer<String> onReasoning,
            AtomicBoolean cancelled
    ) throws Exception {
        StringBuilder content = new StringBuilder();
        StringBuilder reasoning = new StringBuilder();
        Map<String, ToolCallAccumulator> toolAcc = new LinkedHashMap<>();
        Map<Integer, ToolCallAccumulator> indexedToolAcc = new TreeMap<>();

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
            processSsePayload(payload, eventName, isAnthropic, isResponses, content, reasoning, toolAcc, indexedToolAcc, onDelta, onReasoning);
        }
        return finalizeRoundResult(content, reasoning, toolAcc, indexedToolAcc);
    }

    private RoundStreamResult parseSseLines(
            List<String> lines,
            boolean isAnthropic,
            boolean isResponses,
            Consumer<String> onDelta,
            Consumer<String> onReasoning,
            AtomicBoolean cancelled
    ) throws Exception {
        StringBuilder content = new StringBuilder();
        StringBuilder reasoning = new StringBuilder();
        Map<String, ToolCallAccumulator> toolAcc = new LinkedHashMap<>();
        Map<Integer, ToolCallAccumulator> indexedToolAcc = new TreeMap<>();
        String eventName = "";
        for (String line : lines) {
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
            processSsePayload(payload, eventName, isAnthropic, isResponses, content, reasoning, toolAcc, indexedToolAcc, onDelta, onReasoning);
        }
        return finalizeRoundResult(content, reasoning, toolAcc, indexedToolAcc);
    }

    private void processSsePayload(
            String payload,
            String eventName,
            boolean isAnthropic,
            boolean isResponses,
            StringBuilder content,
            StringBuilder reasoning,
            Map<String, ToolCallAccumulator> toolAcc,
            Map<Integer, ToolCallAccumulator> indexedToolAcc,
            Consumer<String> onDelta,
            Consumer<String> onReasoning
    ) throws Exception {
        JsonNode chunk = objectMapper.readTree(payload);
        if (isAnthropic) {
            String type = chunk.path("type").asText(eventName);
            if ("content_block_start".equals(type)) {
                JsonNode block = chunk.path("content_block");
                if ("tool_use".equals(block.path("type").asText(""))) {
                    int idx = chunk.path("index").asInt(indexedToolAcc.size());
                    ToolCallAccumulator acc = indexedToolAcc.computeIfAbsent(idx, k -> new ToolCallAccumulator());
                    acc.id = block.path("id").asText("call_" + UUID.randomUUID());
                    acc.name = block.path("name").asText("");
                }
            } else if ("content_block_delta".equals(type)) {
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
                } else if ("input_json_delta".equals(dType)) {
                    int idx = chunk.path("index").asInt(0);
                    ToolCallAccumulator acc = indexedToolAcc.get(idx);
                    if (acc != null) {
                        acc.args.append(delta.path("partial_json").asText(""));
                    }
                }
            } else if ("error".equals(type)) {
                throw new IllegalStateException(chunk.path("error").path("message").asText("Anthropic 流式返回错误"));
            }
            return;
        }

        if (isResponses) {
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
            } else if ("response.output_item.added".equals(type)) {
                JsonNode item = chunk.path("item");
                if ("function_call".equals(item.path("type").asText(""))) {
                    String key = item.path("id").asText(item.path("call_id").asText("fc_" + toolAcc.size()));
                    ToolCallAccumulator acc = toolAcc.computeIfAbsent(key, k -> new ToolCallAccumulator());
                    acc.id = item.path("call_id").asText(key);
                    if (!item.path("name").asText("").isEmpty()) {
                        acc.name = item.path("name").asText("");
                    }
                }
            } else if ("response.function_call_arguments.delta".equals(type)) {
                String key = chunk.path("item_id").asText("fc_0");
                ToolCallAccumulator acc = toolAcc.computeIfAbsent(key, k -> new ToolCallAccumulator());
                if (acc.id == null || acc.id.isBlank()) {
                    acc.id = chunk.path("call_id").asText(key);
                }
                acc.args.append(chunk.path("delta").asText(""));
            } else if ("response.output_item.done".equals(type)) {
                JsonNode item = chunk.path("item");
                if ("function_call".equals(item.path("type").asText(""))) {
                    String key = item.path("id").asText(item.path("call_id").asText("fc_" + toolAcc.size()));
                    ToolCallAccumulator acc = toolAcc.computeIfAbsent(key, k -> new ToolCallAccumulator());
                    acc.id = item.path("call_id").asText(acc.id != null ? acc.id : key);
                    if (!item.path("name").asText("").isEmpty()) {
                        acc.name = item.path("name").asText("");
                    }
                    String finalArgs = item.path("arguments").asText("");
                    if (!finalArgs.isEmpty() && acc.args.isEmpty()) {
                        acc.args.append(finalArgs);
                    }
                }
            } else if ("response.failed".equals(type) || "error".equals(type)) {
                String errMsg = chunk.path("response").path("error").path("message")
                        .asText(chunk.path("error").path("message").asText(chunk.path("message").asText("Responses 模型返回错误")));
                throw new IllegalStateException(errMsg);
            }
            return;
        }

        // OpenAI Chat Completions / Azure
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
        JsonNode tcArray = delta.path("tool_calls");
        if (tcArray.isArray()) {
            for (JsonNode tc : tcArray) {
                int idx = tc.path("index").asInt(0);
                ToolCallAccumulator acc = indexedToolAcc.computeIfAbsent(idx, k -> new ToolCallAccumulator());
                String id = tc.path("id").asText("");
                if (!id.isEmpty()) {
                    acc.id = id;
                }
                JsonNode fn = tc.path("function");
                String fnName = fn.path("name").asText("");
                if (!fnName.isEmpty()) {
                    acc.name = fnName;
                }
                String argDelta = fn.path("arguments").asText("");
                if (!argDelta.isEmpty()) {
                    acc.args.append(argDelta);
                }
            }
        }
    }

    private RoundStreamResult finalizeRoundResult(
            StringBuilder content,
            StringBuilder reasoning,
            Map<String, ToolCallAccumulator> toolAcc,
            Map<Integer, ToolCallAccumulator> indexedToolAcc
    ) {
        List<ToolCall> calls = new ArrayList<>();
        for (ToolCallAccumulator acc : indexedToolAcc.values()) {
            if (acc.name != null && !acc.name.isBlank()) {
                String id = (acc.id != null && !acc.id.isBlank()) ? acc.id : "call_" + UUID.randomUUID();
                calls.add(new ToolCall(id, acc.name, acc.args.isEmpty() ? "{}" : acc.args.toString()));
            }
        }
        for (ToolCallAccumulator acc : toolAcc.values()) {
            if (acc.name != null && !acc.name.isBlank()) {
                String id = (acc.id != null && !acc.id.isBlank()) ? acc.id : "call_" + UUID.randomUUID();
                calls.add(new ToolCall(id, acc.name, acc.args.isEmpty() ? "{}" : acc.args.toString()));
            }
        }
        return new RoundStreamResult(content.toString(), reasoning.toString(), calls);
    }

    private RoundStreamResult parseNonStreamingJson(
            String rawJson,
            boolean isAnthropic,
            boolean isResponses,
            Consumer<String> onDelta,
            Consumer<String> onReasoning
    ) throws Exception {
        JsonNode root = objectMapper.readTree(rawJson);
        StringBuilder content = new StringBuilder();
        StringBuilder reasoning = new StringBuilder();
        List<ToolCall> calls = new ArrayList<>();

        if (isAnthropic) {
            for (JsonNode block : root.path("content")) {
                String bType = block.path("type").asText("");
                if ("text".equals(bType)) {
                    content.append(block.path("text").asText(""));
                } else if ("thinking".equals(bType)) {
                    reasoning.append(block.path("thinking").asText(""));
                } else if ("tool_use".equals(bType)) {
                    String id = block.path("id").asText("call_" + UUID.randomUUID());
                    String name = block.path("name").asText("");
                    String argsJson = block.has("input") ? objectMapper.writeValueAsString(block.get("input")) : "{}";
                    if (!name.isBlank()) {
                        calls.add(new ToolCall(id, name, argsJson));
                    }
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
                } else if ("function_call".equals(iType)) {
                    String id = item.path("call_id").asText(item.path("id").asText("call_" + UUID.randomUUID()));
                    String name = item.path("name").asText("");
                    String argsJson = item.path("arguments").asText("{}");
                    if (!name.isBlank()) {
                        calls.add(new ToolCall(id, name, argsJson));
                    }
                }
            }
        } else {
            JsonNode msg = root.path("choices").path(0).path("message");
            content.append(msg.path("content").asText(""));
            reasoning.append(msg.path("reasoning_content").asText(msg.path("reasoning").asText("")));
            JsonNode tcArray = msg.path("tool_calls");
            if (tcArray.isArray()) {
                for (JsonNode tc : tcArray) {
                    String id = tc.path("id").asText("call_" + UUID.randomUUID());
                    JsonNode fn = tc.path("function");
                    String name = fn.path("name").asText("");
                    String argsJson = fn.path("arguments").asText("{}");
                    if (!name.isBlank()) {
                        calls.add(new ToolCall(id, name, argsJson));
                    }
                }
            }
        }
        if (!reasoning.isEmpty()) {
            onReasoning.accept(reasoning.toString());
        }
        if (!content.isEmpty()) {
            onDelta.accept(content.toString());
        }
        return new RoundStreamResult(content.toString(), reasoning.toString(), calls);
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> parseArgumentsMap(String rawArgs) {
        if (rawArgs == null || rawArgs.isBlank()) {
            return Map.of();
        }
        try {
            Object parsed = objectMapper.readValue(rawArgs, Map.class);
            return parsed instanceof Map<?, ?> map ? (Map<String, Object>) map : Map.of();
        } catch (Exception ex) {
            return Map.of();
        }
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
