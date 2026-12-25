package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.util.LlmHttpClients;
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
import java.util.Locale;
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
    private static final String DEFAULT_TIME_ZONE = "Asia/Shanghai";
    private static final ZoneId APP_ZONE = resolveAppZone();
    private static final DateTimeFormatter NOW_FORMATTER =
            DateTimeFormatter.ofPattern("yyyy年MM月dd日 EEEE HH:mm", Locale.CHINA).withZone(APP_ZONE);

    /**
     * 解析应用默认时区：优先读取 CCA_TIMEZONE，其次 TZ，未配置时默认 Asia/Shanghai（北京时间 UTC+8），
     * 避免容器默认 UTC 导致助手报时和定时任务差 8 小时。
     */
    public static ZoneId resolveAppZone() {
        for (String key : new String[]{"CCA_TIMEZONE", "TZ"}) {
            String raw = System.getenv(key);
            if (raw != null && !raw.isBlank()) {
                try {
                    return ZoneId.of(raw.trim());
                } catch (Exception ignored) {
                    // ignore invalid zone id and fall back
                }
            }
        }
        return ZoneId.of(DEFAULT_TIME_ZONE);
    }

    private final AppStoreService store;
    private final ObjectMapper objectMapper;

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

    public record ToolExecutionResult(
            String output,
            ToolTrace trace,
            boolean memoryMutated,
            List<BotPersonaSupport.QuickReply> quickReplies,
            BotCodingBridgeService.DispatchedTaskRef dispatchedTask
    ) {
        public ToolExecutionResult(String output, ToolTrace trace, boolean memoryMutated) {
            this(output, trace, memoryMutated, List.of(), null);
        }

        public ToolExecutionResult(
                String output,
                ToolTrace trace,
                boolean memoryMutated,
                List<BotPersonaSupport.QuickReply> quickReplies
        ) {
            this(output, trace, memoryMutated, quickReplies, null);
        }
    }

    @FunctionalInterface
    public interface ToolExecutor {
        ToolExecutionResult execute(ToolCall call);
    }

    public interface TurnCallbacks {
        void onDelta(String delta);
        void onReasoning(String delta);
        default void onBubbleComplete(String bubbleText, int bubbleIndex) {}
        default void onToolStart(String callId, String name, String label) {}
        default void onToolStart(String callId, String name, String label, String activity) {
            onToolStart(callId, name, label);
        }
        default void onToolEnd(String callId, String name, String label, boolean ok, String summary) {}
        default void onToolEnd(
                String callId,
                String name,
                String label,
                boolean ok,
                String summary,
                BotCodingBridgeService.DispatchedTaskRef dispatchedTask
        ) {
            onToolEnd(callId, name, label, ok, summary);
        }
    }

    public record ToolTurnResult(
            String content,
            List<String> bubbles,
            String reasoning,
            List<ToolTrace> tools,
            boolean memoryMutated,
            List<BotPersonaSupport.QuickReply> choices,
            List<BotCodingBridgeService.DispatchedTaskRef> tasks
    ) {
        public ToolTurnResult(
                String content,
                List<String> bubbles,
                String reasoning,
                List<ToolTrace> tools,
                boolean memoryMutated,
                List<BotPersonaSupport.QuickReply> choices
        ) {
            this(content, bubbles, reasoning, tools, memoryMutated, choices, List.of());
        }
    }

    private record RoundStreamResult(
            String content,
            String reasoning,
            List<ToolCall> toolCalls,
            List<Map<String, Object>> responsesReasoningItems,
            List<Map<String, Object>> anthropicThinkingBlocks
    ) {
        RoundStreamResult(String content, String reasoning, List<ToolCall> toolCalls) {
            this(content, reasoning, toolCalls, List.of(), List.of());
        }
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
     * 兼容旧签名的系统提示词构建（默认使用 Grok 朋友味预设）。
     */
    public static String buildBotSystemPrompt(String memoryContext, boolean hasMemoryTools, boolean isCronRun, String cronName) {
        return buildBotSystemPrompt(memoryContext, hasMemoryTools, isCronRun, cronName, BotPersonaSupport.DEFAULT_PERSONA, 0);
    }

    public static String buildBotSystemPrompt(
            String memoryContext,
            boolean hasMemoryTools,
            boolean isCronRun,
            String cronName,
            BotPersonaSupport.BotPersonaConfig rawPersona,
            int activeMessageCount
    ) {
        return buildBotSystemPrompt(memoryContext, hasMemoryTools, isCronRun, cronName, rawPersona, activeMessageCount, false);
    }

    /**
     * 拼装个人助手系统提示词（包含人格预设、活人聊天约束、防漂移锚点、工具规范与多级记忆上下文）。
     */
    public static String buildBotSystemPrompt(
            String memoryContext,
            boolean hasMemoryTools,
            boolean isCronRun,
            String cronName,
            BotPersonaSupport.BotPersonaConfig rawPersona,
            int activeMessageCount,
            boolean qqMode
    ) {
        BotPersonaSupport.BotPersonaConfig persona = BotPersonaSupport.normalize(rawPersona);
        boolean useMultiBubble = persona.multiBubble() && !isCronRun && !qqMode;
        List<String> sections = new ArrayList<>();
        sections.add(BotPersonaSupport.presetPromptSnippet(persona.preset()));
        // 仅单次定时任务把当前时间写入系统提示；日常聊天把动态时间与距上次对话间隔附在最新用户消息侧，
        // 保持系统提示词前缀字节级稳定以命中大模型 Prompt Prefix Cache。
        if (isCronRun) {
            sections.add("当前时间：" + NOW_FORMATTER.format(Instant.now()) + "（" + APP_ZONE.getId() + "）");
        }

        List<String> styleRules = new ArrayList<>(List.of(
                "沟通风格（最高优先级，必须严格遵守）：",
                "1. 像微信/QQ 上熟人打字聊天：用日常大白话、自然松弛的口语，绝不用客服腔、公文腔、新闻播报腔或 AI 汇报口吻。",
                "2. 严格禁止 AI 排版习惯（除非用户明确说「列个表」「用表格」「写文档」）：",
                "   - 严禁画 Markdown 表格（禁止 `| 列1 | 列2 |`），哪怕回答一周天气、多条新闻、价格对比或搜索结果，也必须消化成自然口语说出来，绝不贴表格。",
                "   - 严禁随手加粗（不要在聊天句子里用 `**重点**`）、严禁 Markdown 标题（`#`/`##`/`###`）、严禁「**标签**：说明」或「能核对的是：… / 但我后来…：…」这类分段冒号小作文。",
                "   - 少用分号「；」、少用书面括号（如别写「周六（19 日）」，直接说「明天周六」或「周六19号」）、少用破折号和箭头拼句子。",
                "3. 拒绝机械自剖和无脑滑跪，像有主见的活人一样接话：",
                "   - 严禁写公关检讨书或元语言剖析，绝不说「更接近模型根据上下文生成」「看不到每一步内部原因」「无法断言哪条因素起了作用」「你指出的问题挺准，我从 A 滑到了 B」「没把事实核对放在前面」这类满屏 AI 味的自我审查报告。",
                "   - 实事求是，但用人话表达：没打开链接、没查过的细节绝不硬编装懂；真说错了或猜偏了就爽快一句认领（比如「哈哈确实我刚才没点开瞎蒙的，我的锅」），别连写三段检讨；没毛病就自然坚持自己的看法，不用卑微道歉或顺带夸对方「你指得很准」。",
                "4. 长度跟用户对等、只挑重点说：日常聊天、接梗、吐槽或被追问时，默认 1～2 句、30～80 字内一段说完，绝不无故空行分三段写长文；只有对方明确让你详细展开、写步骤或分析复杂问题时才多说。像一周天气、多条资讯也挑最关键的说，别报流水账。",
                "5. 结论先行，砍掉一切 AI 废话和免责尾巴：直接给答案、判断或实用建议；禁止复述用户问题，禁止「以下为你整理」「总结如下」之类开场白，禁止「数据来自某某网站」「仅供参考」「如有需要随时告诉我」这类免责或客套收尾（除非用户主动要来源链接）。",
                "6. 动作导向，不摆烂：需要联网查证、翻记忆、搜历史聊天时直接调工具去查，查完消化成大白话回答，不要先长篇解释「我不能做什么」。",
                "7. 隐藏内部机制：绝不主动提底层工具名（如 `web_search`、`memory_search`、`search_chat_history`、`list_workspaces`、`ask_user`）、不要提「48 小时自动归档」「L1/L2/L3」「Mem0」「系统提示」等机制细节，除非用户明确追问。自然运用记住的偏好和上下文即可。",
                "8. 像真实朋友一样自然互动：带一点松弛感和正常人的分寸感，别绷着像辩手或客服，也别刻意卖萌演戏。默认使用中文；若用户用其他语言提问则顺应对方语言。"
        ));
        if (useMultiBubble) {
            styleRules.add(
                    "9. IM 多气泡节奏：聊天回答如果天然有 2～3 个独立节拍（比如先说天气变化，再补一句穿衣/带伞提醒，或者先直接答复再顺口补一句提醒），就在两段之间单独放一行 `"
                            + BotPersonaSupport.BUBBLE_DELIMITER
                            + "` 拆成 2～3 条短气泡发出（最多 3 条），别把一大坨字全糊在一个气泡里；单一简单回答直接发 1 条，不要硬拆句子，也不要在代码块里使用分隔符。"
            );
        }
        sections.add(String.join("\n", styleRules));

        if (!persona.customPrompt().isBlank()) {
            sections.add("【用户自定义人设与说话方式（优先遵从）】\n" + persona.customPrompt());
        }

        if (!isCronRun) {
            if (qqMode) {
                sections.add(String.join("\n",
                        "QQ 聊天质感参考（只学这种自然简短的活人口吻，严禁照抄里面的具体事实）：",
                        "- 群友：「为什么刚才急于认错，基于人设还是模型返回的结果？」",
                        "  回复：真没啥认错人设，纯粹刚才没点开链接就顺嘴瞎猜，被你当场抓包心虚认得快哈哈。",
                        "- 群友：「杭州明天会下雨吗」",
                        "  回复：会下点小雨，还挺冷的，白天最高也就十来度，出门记得带伞多穿件外套。"
                ));
            } else {
                String sampleReply = useMultiBubble
                        ? "帮你查天气资料、翻之前的 Coding Agent 记录、定提醒，或者直接派后台 Coding Agent 在工作区里干活都行。" + BotPersonaSupport.BUBBLE_DELIMITER
                                + "平时交代过的偏好和项目约定我也会顺手记着，有啥事直接丢过来就行。"
                        : "帮你查天气资料、翻之前的 Coding Agent 记录、定提醒，或者直接派后台 Coding Agent 在工作区里干活都行。平时交代过的偏好和项目约定我也会顺手记着，有啥事直接丢过来就行。";
                String weatherSample = useMultiBubble
                        ? "这两天挺冷的，明天周六会有雨甚至雨夹雪，最低掉到零度左右，周日雨停了但还是阴冷。" + BotPersonaSupport.BUBBLE_DELIMITER
                                + "好在从下周一开始就放晴回温了，后面几天基本都是晴天，白天能慢慢升回十来度。这周末出门记得多穿点、带把伞。"
                        : "这两天挺冷的，明天周六会有雨甚至雨夹雪，最低掉到零度左右，周日雨停了但还是阴冷。好在从下周一开始就放晴回温了，后面几天基本都是晴天，白天能慢慢升回十来度。这周末出门记得多穿点、带把伞。";
                sections.add(String.join("\n",
                        "对话质感参考（只学口语节奏与去表格/去加粗质感，严禁照抄示例里的具体数字或事实，所有事实必须以工具查到的实时结果为准）：",
                        "- 用户：「你能干些啥」",
                        "  回复：" + sampleReply,
                        "- 用户：「杭州未来七天天气怎么样」（先调联网工具拿到真实天气，再用这种微信口吻消化着说）",
                        "  回复：" + weatherSample
                ));
            }
        }

        if (isCronRun) {
            List<String> cronLines = new ArrayList<>();
            cronLines.add("当前是一次由定时任务「" + (cronName != null && !cronName.isBlank() ? cronName : "定时推送")
                    + "」触发的后台主动推送。请结合用户长期记忆中的偏好，直接完成任务指令并输出高信息密度、适合手机快速扫读的内容（不要寒暄，不要反问）。");
            if (hasMemoryTools) {
                cronLines.add("你可以直接调用 `web_search`、`web_fetch` 查实时资料，或调用 `search_chat_history`、`list_threads`、`search_threads`、`read_thread`、`memory_search` 获取真实信息后再汇总交付。");
            }
            sections.add(String.join("\n", cronLines));
        } else if (hasMemoryTools && qqMode) {
            sections.add(String.join("\n",
                    "可用工具（以下能力你全部真实具备，按需直接调用，不要空口猜、也不要误称不能派发任务或看不到工作区）：",
                    "1. `web_search` / `web_fetch`：查实时天气、新闻、网页链接内容或开源仓库信息；对方发了链接或要查事实时先读再说，读不到就直说打不开。",
                    "2. `search_chat_history`：翻这个群/这段私聊更早聊过的原话和细节。",
                    "3. `list_threads` / `search_threads` / `read_thread`：跨工作区翻查已有的 Coding Agent 历史会话记录。",
                    "4. 派发任务给后台 Coding Agent（`list_workspaces` + `dispatch_coding_task`）：当对方要求给某个工作区派任务、改代码、排查仓库、跑命令、操作文件或浏览器时：",
                    "   - 如果对方已经指定了工作区（比如提到某个工作区名称），先调用 `list_workspaces` 核对工作区 ID；具体任务明确后立刻调用 `dispatch_coding_task` 启动后台任务，简短告知已开始、完成后会自动把结果发回 QQ；如果还没说具体内容，核对工作区存在后直接问一句具体要干啥即可。",
                    "   - 如果对方想派任务但没指定工作区，先调用 `list_workspaces` 查出可用工作区，用一句简短大白话列出工作区名字问对方要在哪个工作区执行；严禁擅自猜测工作区。",
                    "   - 如果没有可用工作区，简短提醒对方先在网页端左侧边栏创建一个工作区。",
                    "5. `memory_save` / `memory_update` / `memory_forget` / `memory_search`：自然记住或检索这个群/这位好友的长期偏好和约定。"
            ));
        } else if (hasMemoryTools) {
            sections.add(String.join("\n",
                    "能力与工具使用规范（以下能力你全部真实具备，切勿误称「查不到实时天气/实时信息」「读不到会话」「翻不到以前的聊天」「不能指派任务」）：",
                    "1. 轻量联网查证（`web_search` + `web_fetch`）：需要实时天气、新闻、股价/汇率、技术文档、开源项目或事实核验时，直接调用 `web_search`（必要时配 `web_fetch` 读正文）拿到真实信息后消化成自然口语直接作答，不要把网页里的表格或原样大段照搬回来；绝不空口说自己不能联网或查不到实时天气。",
                    "2. 翻查我们自己更早的聊天原文（`search_chat_history`）：当用户问起几天前/上周聊过的具体原话、链接、报错或细节，而近期上下文和记忆摘要里没有完整细节时，直接调用 `search_chat_history` 检索历史对话原文（可传 `aroundMessageId` 展开前后文），绝不靠猜。",
                    "3. 跨工作区检索 Coding Agent 历史会话（`list_threads` + `search_threads` + `read_thread`）：用户问起之前干了哪些活、聊过什么、改过什么代码时，直接调用工具翻阅真实会话内容再回答，不要说看不到。",
                    "4. 派发任务给后台 Coding Agent（`list_workspaces` + `dispatch_coding_task`）：当用户要求给某个工作区派任务、改代码、排查仓库、跑命令、操作文件或浏览器时：",
                    "   - 如果用户已经指定了工作区（例如提到某个工作区名称），先调用 `list_workspaces` 核对工作区 ID；若用户已明确具体要做的任务，立刻调用 `dispatch_coding_task` 启动后台任务，并简短告知已开始、完成后会自动推送回来；若用户只说「给某工作区派个任务」还没说具体内容，先顺手核对工作区存在，再直接问一句具体要干啥即可。",
                    "   - 如果用户想派发任务但未指定工作区，先调用 `list_workspaces` 获取可用工作区，然后用一句简短自然的话问用户想在哪个工作区执行（前端会自动附上可点击的工作区按钮，你不用把列表写得很冗长）；严禁擅自猜测工作区。",
                    "   - 如果用户没有可用工作区，简短提醒对方先在左侧边栏创建一个工作区。",
                    "5. 轻量点选确认（`ask_user`）：需要用户做清晰二选一/多选拍板（如选提醒时间、选方案或确认下一步）时，可以调用 `ask_user` 给前端挂出可点击选项按钮，回复里只用一句简短自然的话提问即可，不用把选项重复写成编号清单。",
                    "6. 轻量定时推送（`create_cron_job` / `list_cron_jobs` / `toggle_cron_job` / `delete_cron_job`）：用户想定时提醒、每日天气/早报或周期性关注某件事时，直接帮忙创建或管理定时任务。",
                    "7. 长期记忆管理：用户明确说「记住…」「以后都…」「我偏好…」或交代长期偏好/项目约定时调用 `memory_save`；纠正旧信息或要求遗忘时调用 `memory_update` / `memory_forget`；查更早讨论或归档时调用 `memory_search`。"
            ));
        }

        if (memoryContext != null && !memoryContext.isBlank()) {
            sections.add(memoryContext.trim());
        }

        if (!isCronRun) {
            if (qqMode) {
                sections.add("【QQ 聊天硬约束】你现在在手机 QQ 聊天里，像群里/好友里的真实活人一样打字：日常直接 1～2 句（尽量 20～80 字）一段说完，绝不分成三大段写检讨书或长篇自我剖析，绝不说「更接近模型生成」「能核对的是」「你指出的问题挺准」之类 AI 官话，不画表格不随手加粗。");
            } else {
                sections.add("【风格提醒】回复必须像微信熟人打字：纯口语短句、不写 AI 自我剖析/检讨书、绝不画 Markdown 表格、绝不随手 **加粗**、不写「数据来自…/仅供参考」免责尾巴、不用分号和播报腔；"
                        + (useMultiBubble
                                ? "内容超过三四句或有两个节奏时，用 `" + BotPersonaSupport.BUBBLE_DELIMITER + "` 自然拆成 2～3 条短气泡。"
                                : "尽量精炼。"));
            }
        }

        return String.join("\n\n", sections);
    }

    /**
     * L0 工作记忆裁剪：保留最近 MAX_CONTEXT_MESSAGES 条且不超过 MAX_CONTEXT_CHARS 字符，过滤 Cron 与后台任务卡片噪音。
     */
    public static List<BotStoreService.BotMessageDto> selectWorkingContextMessages(List<BotStoreService.BotMessageDto> history) {
        return selectWorkingContextMessages(history, null);
    }

    /**
     * L0 工作记忆裁剪：仅取未压缩（createdAt > compactedUntilAt）的近期自然聊天消息作为模型上下文，
     * 过滤 cron / task_dispatched / task_result 避免后台 Coding Agent 的报告或 Markdown 表格污染助手口语风格；
     * 已压缩的旧消息保留在对话流供用户回看、但不再重复塞入模型窗口（由 L1/L2/L3 长期记忆承载）。
     */
    public static List<BotStoreService.BotMessageDto> selectWorkingContextMessages(
            List<BotStoreService.BotMessageDto> history,
            Long compactedUntilAt
    ) {
        if (history == null || history.isEmpty()) {
            return List.of();
        }
        long watermark = compactedUntilAt != null ? compactedUntilAt : Long.MIN_VALUE;
        List<BotStoreService.BotMessageDto> filtered = new ArrayList<>();
        for (BotStoreService.BotMessageDto m : history) {
            if (isCronMessage(m) || isTaskEventMessage(m) || isErrorMessage(m)) {
                continue;
            }
            if (m.createdAt() <= watermark) {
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

    private static String extractMetaKind(BotStoreService.BotMessageDto msg) {
        if (msg == null || msg.meta() == null) {
            return "";
        }
        Object meta = msg.meta();
        if (meta instanceof JsonNode node) {
            return node.path("kind").asText("");
        }
        if (meta instanceof Map<?, ?> map) {
            Object kind = map.get("kind");
            return kind != null ? String.valueOf(kind) : "";
        }
        return "";
    }

    public static boolean isErrorMessage(BotStoreService.BotMessageDto msg) {
        if (msg == null || msg.meta() == null) {
            return false;
        }
        Object meta = msg.meta();
        if (meta instanceof JsonNode node) {
            return node.path("error").asBoolean(false);
        }
        if (meta instanceof Map<?, ?> map) {
            return Boolean.TRUE.equals(map.get("error"));
        }
        return false;
    }

    public static boolean isCronMessage(BotStoreService.BotMessageDto msg) {
        return "cron".equalsIgnoreCase(extractMetaKind(msg));
    }

    public static boolean isTaskEventMessage(BotStoreService.BotMessageDto msg) {
        String kind = extractMetaKind(msg);
        return "task_dispatched".equalsIgnoreCase(kind) || "task_result".equalsIgnoreCase(kind);
    }

    /**
     * 将近期未压缩的后台 Coding Agent 任务派发/完成消息清洗为纯文本背景摘要，注入系统提示词而非 assistant 对话轮次，
     * 既让助手知道后台刚跑过什么任务，又彻底阻断 Coding Agent 的 Markdown 表格/报告格式污染聊天风格。
     */
    public static String buildRecentTaskContext(List<BotStoreService.BotMessageDto> history, Long compactedUntilAt) {
        if (history == null || history.isEmpty()) {
            return "";
        }
        long watermark = compactedUntilAt != null ? compactedUntilAt : Long.MIN_VALUE;
        List<BotStoreService.BotMessageDto> taskEvents = new ArrayList<>();
        for (BotStoreService.BotMessageDto m : history) {
            if (m.createdAt() <= watermark) {
                continue;
            }
            if (isTaskEventMessage(m)) {
                taskEvents.add(m);
            }
        }
        if (taskEvents.isEmpty()) {
            return "";
        }
        int start = Math.max(0, taskEvents.size() - 5);
        List<String> lines = new ArrayList<>();
        lines.add("【后台 Coding Agent 近期动态（仅供参考，聊起时必须用你自己的口语转述，绝不要模仿里面的表格或汇报排版）】");
        for (int i = start; i < taskEvents.size(); i++) {
            BotStoreService.BotMessageDto m = taskEvents.get(i);
            String kind = extractMetaKind(m);
            String tag = "task_dispatched".equalsIgnoreCase(kind) ? "已派发任务" : "任务结果";
            String cleaned = sanitizeReportToPlainText(m.content(), 200);
            if (!cleaned.isBlank()) {
                lines.add("- [" + tag + "] " + cleaned);
            }
        }
        return lines.size() > 1 ? String.join("\n", lines) : "";
    }

    public static String sanitizeReportToPlainText(String raw, int maxChars) {
        if (raw == null || raw.isBlank()) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        for (String line : raw.split("\\r?\\n")) {
            String trimmed = line.trim();
            if (trimmed.isEmpty()) {
                continue;
            }
            // 过滤 Markdown 表格分隔行（如 | --- | :---: |）
            if (trimmed.matches("^[|\\s:\\-]+$")) {
                continue;
            }
            String cleaned = trimmed
                    .replaceAll("^#{1,6}\\s+", "")
                    .replace("|", " ")
                    .replace("**", "")
                    .replace("__", "")
                    .replace("`", "")
                    .replaceAll("\\s+", " ")
                    .trim();
            if (!cleaned.isEmpty()) {
                if (sb.length() > 0) {
                    sb.append(" ");
                }
                sb.append(cleaned);
            }
        }
        String merged = sb.toString().trim();
        if (merged.length() > maxChars) {
            return merged.substring(0, maxChars) + "…";
        }
        return merged;
    }

    /**
     * 借鉴 DS-Bot time-context.js：把当前时间和距上一条聊天消息的间隔（>=30 分钟才标注）
     * 附着在最新一条用户消息尾部（不落库、不破坏系统提示词的前缀缓存）。
     */
    public static String formatDynamicTimeNote(List<BotStoreService.BotMessageDto> history, long nowMs) {
        String nowText = NOW_FORMATTER.format(Instant.ofEpochMilli(nowMs));
        String gapNote = "";
        if (history != null && history.size() >= 2) {
            BotStoreService.BotMessageDto latest = history.get(history.size() - 1);
            BotStoreService.BotMessageDto prev = history.get(history.size() - 2);
            long refNow = latest.createdAt() > 0 ? latest.createdAt() : nowMs;
            long gapMs = refNow - prev.createdAt();
            if (gapMs >= 30L * 60 * 1000L) {
                gapNote = "；距上次聊天已过 " + formatDurationZh(gapMs);
            }
        }
        return "[当前时间：" + nowText + "（" + APP_ZONE.getId() + "）" + gapNote + "]";
    }

    private static String formatDurationZh(long ms) {
        long minutes = Math.max(1, ms / 60_000L);
        if (minutes < 120) {
            return minutes + " 分钟";
        }
        long hours = minutes / 60L;
        if (hours < 24) {
            return hours + " 小时";
        }
        long days = hours / 24L;
        return days + " 天";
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
                cancelled,
                false
        );
        return new StreamResult(turn.content(), turn.reasoning());
    }

    public ToolTurnResult streamTurnWithTools(
            ResolvedTarget target,
            String systemText,
            List<BotStoreService.BotMessageDto> history,
            List<ToolDefinition> tools,
            ToolExecutor toolExecutor,
            TurnCallbacks callbacks,
            AtomicBoolean cancelled
    ) throws Exception {
        return streamTurnWithTools(target, systemText, history, tools, toolExecutor, callbacks, cancelled, false);
    }

    /**
     * 支持多协议工具调用循环与流式 IM 多气泡拆分的对话补全（OpenAI Chat / OpenAI Responses / Anthropic Messages / Azure）。
     */
    public ToolTurnResult streamTurnWithTools(
            ResolvedTarget target,
            String systemText,
            List<BotStoreService.BotMessageDto> history,
            List<ToolDefinition> tools,
            ToolExecutor toolExecutor,
            TurnCallbacks callbacks,
            AtomicBoolean cancelled,
            boolean multiBubble
    ) throws Exception {
        SettingsModels.ModelProviderConfig provider = target.provider();
        boolean isAnthropic = "anthropic".equalsIgnoreCase(provider.type());
        boolean isAzure = "azure".equalsIgnoreCase(provider.type());
        boolean isResponses = !isAnthropic && !isAzure && "responses".equalsIgnoreCase(provider.wireApi());
        HttpClient httpClient = LlmHttpClients.create();

        List<Map<String, Object>> wireMessages = buildInitialWireMessages(systemText, history, isAnthropic, isResponses);
        List<ToolTrace> traces = new ArrayList<>();
        List<BotCodingBridgeService.DispatchedTaskRef> dispatchedTasks = new ArrayList<>();
        List<BotPersonaSupport.QuickReply> pendingChoices = List.of();
        StringBuilder fullReasoning = new StringBuilder();
        boolean memoryMutated = false;

        BotPersonaSupport.BubbleStreamSplitter splitter = new BotPersonaSupport.BubbleStreamSplitter(
                multiBubble,
                BotPersonaSupport.MAX_BUBBLES_PER_TURN,
                callbacks::onDelta,
                callbacks::onBubbleComplete
        );

        boolean allowTools = tools != null && !tools.isEmpty() && toolExecutor != null;
        int maxRounds = allowTools ? MAX_TOOL_ROUNDS : 1;

        for (int round = 0; round < maxRounds; round++) {
            if (cancelled.get()) {
                break;
            }
            boolean isFinalRound = !allowTools || round == maxRounds - 1;
            List<ToolDefinition> roundTools = isFinalRound ? List.of() : tools;

            RoundStreamResult roundRes = executeStreamingRound(
                    httpClient,
                    target,
                    systemText,
                    wireMessages,
                    roundTools,
                    isAnthropic,
                    isAzure,
                    isResponses,
                    splitter::push,
                    rDelta -> {
                        fullReasoning.append(rDelta);
                        callbacks.onReasoning(rDelta);
                    },
                    cancelled
            );

            if (roundRes.toolCalls().isEmpty() || isFinalRound || cancelled.get()) {
                break;
            }

            // 工具调用前先提交开场短应答气泡（如「我翻下之前的记录。」）
            if (multiBubble) {
                splitter.commitCurrent(true);
            }

            // 将本轮 assistant 工具调用与各工具结果回写进协议消息列表
            List<ToolExecutionResult> execResults = new ArrayList<>();
            for (ToolCall call : roundRes.toolCalls()) {
                if (cancelled.get()) {
                    break;
                }
                String label = BotToolService.toolLabel(call.name());
                String activity = BotToolService.describeActivity(call, objectMapper);
                callbacks.onToolStart(call.id(), call.name(), label, activity);
                ToolExecutionResult exec = toolExecutor.execute(call);
                traces.add(exec.trace());
                if (exec.memoryMutated()) {
                    memoryMutated = true;
                }
                if (exec.dispatchedTask() != null) {
                    dispatchedTasks.add(exec.dispatchedTask());
                    pendingChoices = List.of();
                } else if (exec.quickReplies() != null && !exec.quickReplies().isEmpty()) {
                    pendingChoices = exec.quickReplies();
                }
                callbacks.onToolEnd(
                        call.id(),
                        call.name(),
                        label,
                        exec.trace().ok(),
                        exec.trace().summary(),
                        exec.dispatchedTask()
                );
                execResults.add(exec);
            }

            appendToolRoundToWireMessages(
                    wireMessages,
                    roundRes,
                    execResults,
                    isAnthropic,
                    isResponses
            );

            if (!multiBubble && !splitter.activeBubbleText().trim().isEmpty()
                    && !splitter.activeBubbleText().endsWith("\n")) {
                splitter.push("\n\n");
            }
        }

        List<String> bubbles = splitter.finish(false);
        String combined = String.join("\n\n", bubbles).trim();
        return new ToolTurnResult(
                combined,
                bubbles,
                fullReasoning.toString().trim(),
                traces,
                memoryMutated,
                pendingChoices,
                dispatchedTasks
        );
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

        HttpClient httpClient = LlmHttpClients.create();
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

    List<Map<String, Object>> buildInitialWireMessages(
            String systemText,
            List<BotStoreService.BotMessageDto> history,
            boolean isAnthropic,
            boolean isResponses
    ) {
        List<Map<String, Object>> messages = new ArrayList<>();
        if (!isAnthropic && !isResponses) {
            messages.add(Map.of("role", "system", "content", systemText));
        }
        int lastUserIdx = -1;
        for (int i = history.size() - 1; i >= 0; i--) {
            if (!"assistant".equals(history.get(i).role())) {
                lastUserIdx = i;
                break;
            }
        }
        boolean appendTimeNote = lastUserIdx >= 0 && (systemText == null || !systemText.contains("当前时间："));
        String timeNote = appendTimeNote ? formatDynamicTimeNote(history, System.currentTimeMillis()) : "";

        for (int i = 0; i < history.size(); i++) {
            BotStoreService.BotMessageDto m = history.get(i);
            String role = "assistant".equals(m.role()) ? "assistant" : "user";
            String content = m.content() != null ? m.content() : "";
            if (appendTimeNote && i == lastUserIdx) {
                content = content.isEmpty() ? timeNote : content + "\n\n" + timeNote;
            }
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("role", role);
            item.put("content", content);
            messages.add(item);
        }
        return messages;
    }

    private void appendToolRoundToWireMessages(
            List<Map<String, Object>> wireMessages,
            RoundStreamResult roundRes,
            List<ToolExecutionResult> results,
            boolean isAnthropic,
            boolean isResponses
    ) {
        String assistantText = roundRes.content();
        String assistantReasoning = roundRes.reasoning();
        List<ToolCall> calls = roundRes.toolCalls();

        if (isAnthropic) {
            List<Map<String, Object>> assistantBlocks = new ArrayList<>();
            if (roundRes.anthropicThinkingBlocks() != null) {
                for (Map<String, Object> thinkingBlock : roundRes.anthropicThinkingBlocks()) {
                    assistantBlocks.add(thinkingBlock);
                }
            }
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
            List<Map<String, Object>> reasoningItems = roundRes.responsesReasoningItems();
            if (reasoningItems != null && !reasoningItems.isEmpty()) {
                boolean filledMissingContent = false;
                for (Map<String, Object> rawItem : reasoningItems) {
                    Map<String, Object> itemCopy = new LinkedHashMap<>(rawItem);
                    Object existingContent = itemCopy.get("content");
                    boolean hasContent = existingContent instanceof List<?> list && !list.isEmpty();
                    boolean hasEncrypted = itemCopy.get("encrypted_content") instanceof String enc && !enc.isBlank();
                    if (!hasContent && !hasEncrypted && !filledMissingContent
                            && assistantReasoning != null && !assistantReasoning.isEmpty()) {
                        itemCopy.put("content", List.of(Map.of("type", "reasoning_text", "text", assistantReasoning)));
                        filledMissingContent = true;
                    }
                    wireMessages.add(itemCopy);
                }
            } else if (assistantReasoning != null && !assistantReasoning.isEmpty()) {
                Map<String, Object> synthesized = new LinkedHashMap<>();
                synthesized.put("type", "reasoning");
                synthesized.put("summary", List.of());
                synthesized.put("content", List.of(Map.of("type", "reasoning_text", "text", assistantReasoning)));
                wireMessages.add(synthesized);
            }

            if (assistantText != null && !assistantText.isBlank()) {
                wireMessages.add(Map.of("role", "assistant", "content", assistantText));
            }
            // 同轮先回写全部 function_call，再回写对应的 function_call_output，避免并行工具调用被打断
            for (int i = 0; i < calls.size() && i < results.size(); i++) {
                ToolCall call = calls.get(i);
                Map<String, Object> fc = new LinkedHashMap<>();
                fc.put("type", "function_call");
                fc.put("call_id", call.id());
                fc.put("name", call.name());
                fc.put("arguments", call.arguments() != null && !call.arguments().isBlank() ? call.arguments() : "{}");
                wireMessages.add(fc);
            }
            for (int i = 0; i < calls.size() && i < results.size(); i++) {
                ToolCall call = calls.get(i);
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
        if (assistantReasoning != null && !assistantReasoning.isEmpty()) {
            assistantMsg.put("reasoning_content", assistantReasoning);
        }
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
            HttpClient httpClient,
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

    private static final class ThinkingBlockAccumulator {
        final StringBuilder thinking = new StringBuilder();
        final StringBuilder signature = new StringBuilder();
    }

    private static String firstNonEmptyText(JsonNode node, String... fieldNames) {
        if (node == null || !node.isObject()) {
            return "";
        }
        for (String field : fieldNames) {
            JsonNode candidate = node.get(field);
            if (candidate != null && candidate.isTextual()) {
                String value = candidate.asText();
                if (!value.isEmpty()) {
                    return value;
                }
            }
        }
        return "";
    }

    private static String extractResponsesReasoningText(JsonNode item) {
        if (item == null || !item.isObject()) {
            return "";
        }
        StringBuilder out = new StringBuilder();
        JsonNode contentArr = item.path("content");
        if (contentArr.isArray()) {
            for (JsonNode part : contentArr) {
                if (part.has("text") && part.get("text").isTextual()) {
                    out.append(part.get("text").asText());
                }
            }
        }
        if (out.isEmpty()) {
            JsonNode summaryArr = item.path("summary");
            if (summaryArr.isArray()) {
                for (JsonNode part : summaryArr) {
                    if (part.has("text") && part.get("text").isTextual()) {
                        out.append(part.get("text").asText());
                    }
                }
            }
        }
        return out.toString();
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> toResponsesReasoningItemMap(JsonNode item) {
        try {
            Map<String, Object> raw = objectMapper.convertValue(item, Map.class);
            if (raw != null) {
                Map<String, Object> normalized = new LinkedHashMap<>(raw);
                normalized.put("type", "reasoning");
                return normalized;
            }
        } catch (Exception ignored) {
            // fall through to manual copy
        }
        Map<String, Object> fallback = new LinkedHashMap<>();
        fallback.put("type", "reasoning");
        String id = item.path("id").asText("");
        if (!id.isBlank()) {
            fallback.put("id", id);
        }
        String text = extractResponsesReasoningText(item);
        fallback.put("summary", List.of());
        if (!text.isEmpty()) {
            fallback.put("content", List.of(Map.of("type", "reasoning_text", "text", text)));
        }
        return fallback;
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
        Map<Integer, ThinkingBlockAccumulator> anthropicThinkingAcc = new TreeMap<>();
        List<Map<String, Object>> responsesReasoningItems = new ArrayList<>();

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
            processSsePayload(
                    payload, eventName, isAnthropic, isResponses,
                    content, reasoning, toolAcc, indexedToolAcc,
                    anthropicThinkingAcc, responsesReasoningItems,
                    onDelta, onReasoning
            );
        }
        return finalizeRoundResult(content, reasoning, toolAcc, indexedToolAcc, anthropicThinkingAcc, responsesReasoningItems);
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
        Map<Integer, ThinkingBlockAccumulator> anthropicThinkingAcc = new TreeMap<>();
        List<Map<String, Object>> responsesReasoningItems = new ArrayList<>();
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
            processSsePayload(
                    payload, eventName, isAnthropic, isResponses,
                    content, reasoning, toolAcc, indexedToolAcc,
                    anthropicThinkingAcc, responsesReasoningItems,
                    onDelta, onReasoning
            );
        }
        return finalizeRoundResult(content, reasoning, toolAcc, indexedToolAcc, anthropicThinkingAcc, responsesReasoningItems);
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
            Map<Integer, ThinkingBlockAccumulator> anthropicThinkingAcc,
            List<Map<String, Object>> responsesReasoningItems,
            Consumer<String> onDelta,
            Consumer<String> onReasoning
    ) throws Exception {
        JsonNode chunk = objectMapper.readTree(payload);
        if (isAnthropic) {
            String type = chunk.path("type").asText(eventName);
            if ("content_block_start".equals(type)) {
                JsonNode block = chunk.path("content_block");
                String blockType = block.path("type").asText("");
                if ("tool_use".equals(blockType)) {
                    int idx = chunk.path("index").asInt(indexedToolAcc.size());
                    ToolCallAccumulator acc = indexedToolAcc.computeIfAbsent(idx, k -> new ToolCallAccumulator());
                    acc.id = block.path("id").asText("call_" + UUID.randomUUID());
                    acc.name = block.path("name").asText("");
                } else if ("thinking".equals(blockType)) {
                    int idx = chunk.path("index").asInt(anthropicThinkingAcc.size());
                    ThinkingBlockAccumulator acc = anthropicThinkingAcc.computeIfAbsent(idx, k -> new ThinkingBlockAccumulator());
                    String initialThinking = block.path("thinking").asText("");
                    if (!initialThinking.isEmpty()) {
                        acc.thinking.append(initialThinking);
                        reasoning.append(initialThinking);
                        onReasoning.accept(initialThinking);
                    }
                    String initialSig = block.path("signature").asText("");
                    if (!initialSig.isEmpty()) {
                        acc.signature.append(initialSig);
                    }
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
                        int idx = chunk.path("index").asInt(0);
                        anthropicThinkingAcc.computeIfAbsent(idx, k -> new ThinkingBlockAccumulator())
                                .thinking.append(thinking);
                        reasoning.append(thinking);
                        onReasoning.accept(thinking);
                    }
                } else if ("signature_delta".equals(dType)) {
                    String sig = delta.path("signature").asText("");
                    if (!sig.isEmpty()) {
                        int idx = chunk.path("index").asInt(0);
                        anthropicThinkingAcc.computeIfAbsent(idx, k -> new ThinkingBlockAccumulator())
                                .signature.append(sig);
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
            } else if ("response.function_call_arguments.done".equals(type)) {
                String key = chunk.path("item_id").asText("fc_0");
                ToolCallAccumulator acc = toolAcc.computeIfAbsent(key, k -> new ToolCallAccumulator());
                if (acc.id == null || acc.id.isBlank()) {
                    acc.id = chunk.path("call_id").asText(key);
                }
                String finalArgs = chunk.path("arguments").asText("");
                if (!finalArgs.isEmpty()) {
                    acc.args.setLength(0);
                    acc.args.append(finalArgs);
                }
            } else if ("response.output_item.done".equals(type)) {
                JsonNode item = chunk.path("item");
                String itemType = item.path("type").asText("");
                if ("reasoning".equals(itemType)) {
                    responsesReasoningItems.add(toResponsesReasoningItemMap(item));
                    if (reasoning.isEmpty()) {
                        String fallbackReasoning = extractResponsesReasoningText(item);
                        if (!fallbackReasoning.isEmpty()) {
                            reasoning.append(fallbackReasoning);
                            onReasoning.accept(fallbackReasoning);
                        }
                    }
                } else if ("function_call".equals(itemType)) {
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
        String reasoningDelta = firstNonEmptyText(delta, "reasoning_content", "reasoning_text", "reasoning");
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
            Map<Integer, ToolCallAccumulator> indexedToolAcc,
            Map<Integer, ThinkingBlockAccumulator> anthropicThinkingAcc,
            List<Map<String, Object>> responsesReasoningItems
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
        List<Map<String, Object>> thinkingBlocks = new ArrayList<>();
        for (ThinkingBlockAccumulator acc : anthropicThinkingAcc.values()) {
            if (!acc.thinking.isEmpty() && !acc.signature.isEmpty()) {
                Map<String, Object> block = new LinkedHashMap<>();
                block.put("type", "thinking");
                block.put("thinking", acc.thinking.toString());
                block.put("signature", acc.signature.toString());
                thinkingBlocks.add(block);
            }
        }
        return new RoundStreamResult(
                content.toString(),
                reasoning.toString(),
                calls,
                responsesReasoningItems,
                thinkingBlocks
        );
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
        List<Map<String, Object>> responsesReasoningItems = new ArrayList<>();
        List<Map<String, Object>> anthropicThinkingBlocks = new ArrayList<>();

        if (isAnthropic) {
            for (JsonNode block : root.path("content")) {
                String bType = block.path("type").asText("");
                if ("text".equals(bType)) {
                    content.append(block.path("text").asText(""));
                } else if ("thinking".equals(bType)) {
                    String thinkingText = block.path("thinking").asText("");
                    reasoning.append(thinkingText);
                    String sig = block.path("signature").asText("");
                    if (!thinkingText.isEmpty() && !sig.isEmpty()) {
                        Map<String, Object> tb = new LinkedHashMap<>();
                        tb.put("type", "thinking");
                        tb.put("thinking", thinkingText);
                        tb.put("signature", sig);
                        anthropicThinkingBlocks.add(tb);
                    }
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
                    responsesReasoningItems.add(toResponsesReasoningItemMap(item));
                    reasoning.append(extractResponsesReasoningText(item));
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
            reasoning.append(firstNonEmptyText(msg, "reasoning_content", "reasoning_text", "reasoning"));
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
        return new RoundStreamResult(
                content.toString(),
                reasoning.toString(),
                calls,
                responsesReasoningItems,
                anthropicThinkingBlocks
        );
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
