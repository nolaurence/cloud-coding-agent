package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Service;

import java.net.URI;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * 个人助手内置工具执行器（联网搜索/网页抓取、个人历史聊天原文检索、跨工作区会话检索、Coding Agent 派发、
 * 交互点选卡、记忆治理与定时提醒，与 apps/server/src/bot/botTools.ts 能力完全对齐）。
 */
@Service
public class BotToolService {

    private static final DateTimeFormatter HISTORY_TIME_FMT =
            DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm").withZone(BotLlmService.resolveAppZone());

    private static final Map<String, String> TOOL_LABELS = Map.ofEntries(
            Map.entry("web_search", "联网搜索"),
            Map.entry("web_fetch", "读取网页"),
            Map.entry("search_chat_history", "翻找历史聊天"),
            Map.entry("ask_user", "提供快捷选项"),
            Map.entry("search_threads", "搜索历史会话"),
            Map.entry("list_threads", "查看会话列表"),
            Map.entry("read_thread", "读取会话详情"),
            Map.entry("list_workspaces", "查看可用工作区"),
            Map.entry("dispatch_coding_task", "指派 Coding Agent"),
            Map.entry("memory_save", "记住信息"),
            Map.entry("memory_search", "检索记忆"),
            Map.entry("memory_update", "更新记忆"),
            Map.entry("memory_forget", "遗忘记忆"),
            Map.entry("list_cron_jobs", "查看定时任务"),
            Map.entry("create_cron_job", "创建定时任务"),
            Map.entry("toggle_cron_job", "切换定时任务状态"),
            Map.entry("delete_cron_job", "删除定时任务")
    );

    private final BotMemoryService memoryService;
    private final BotCodingBridgeService codingBridge;
    private final BotWebToolService webToolService;
    private final BotThreadSearchService threadSearchService;
    private final BotStoreService botStore;
    private final ObjectMapper objectMapper;

    public BotToolService(
            BotMemoryService memoryService,
            BotCodingBridgeService codingBridge,
            BotWebToolService webToolService,
            BotThreadSearchService threadSearchService,
            BotStoreService botStore,
            ObjectMapper objectMapper
    ) {
        this.memoryService = memoryService;
        this.codingBridge = codingBridge;
        this.webToolService = webToolService;
        this.threadSearchService = threadSearchService;
        this.botStore = botStore;
        this.objectMapper = objectMapper;
    }

    public static String toolLabel(String name) {
        return TOOL_LABELS.getOrDefault(name, name);
    }

    /**
     * 将工具调用转换为面向用户的自然语言进行中状态描述（替代 Coding Agent 式的工具 turn 展示）。
     */
    public String describeActivity(BotLlmService.ToolCall call) {
        return describeActivity(call, objectMapper);
    }

    public static String describeActivity(BotLlmService.ToolCall call, ObjectMapper mapper) {
        if (call == null) {
            return "正在处理…";
        }
        JsonNode args = parseArgsStatic(call.arguments(), mapper);
        return switch (call.name()) {
            case "web_search" -> {
                String q = textArg(args, "query");
                yield q != null ? "正在上网查「" + clip(q, 24) + "」…" : "正在上网查询相关资料…";
            }
            case "web_fetch" -> {
                String url = textArg(args, "url");
                String host = extractHost(url);
                yield host != null ? "正在阅读 " + host + " 的内容…" : "正在阅读网页内容…";
            }
            case "search_chat_history" -> {
                String q = textArg(args, "query");
                yield q != null ? "正在翻找我们聊过的「" + clip(q, 18) + "」…" : "正在翻找之前的聊天记录…";
            }
            case "ask_user" -> "正在整理选项…";
            case "search_threads" -> {
                String q = textArg(args, "query");
                yield q != null ? "正在翻看和「" + clip(q, 20) + "」相关的历史对话…" : "正在翻看历史 Agent 对话…";
            }
            case "list_threads" -> "正在查看最近的 Agent 对话…";
            case "read_thread" -> "正在翻阅 Agent 对话记录…";
            case "list_workspaces" -> "正在确认你的工作区…";
            case "dispatch_coding_task" -> "正在把任务交给后台 Agent…";
            case "memory_search" -> "正在回忆之前记下的内容…";
            case "memory_save" -> "正在帮你记下这件事…";
            case "memory_update" -> "正在更新之前记下的内容…";
            case "memory_forget" -> "正在清理那条旧记录…";
            case "list_cron_jobs" -> "正在查看你的定时提醒…";
            case "create_cron_job" -> {
                String name = textArg(args, "name");
                yield name != null ? "正在设置定时提醒「" + clip(name, 20) + "」…" : "正在设置定时提醒…";
            }
            case "toggle_cron_job", "delete_cron_job" -> "正在调整你的定时提醒…";
            default -> "正在处理…";
        };
    }

    private static final Set<String> QQ_BOT_TOOL_NAMES = Set.of(
            "web_search",
            "web_fetch",
            "search_chat_history",
            "list_threads",
            "search_threads",
            "read_thread",
            "list_workspaces",
            "dispatch_coding_task",
            "memory_search",
            "memory_save",
            "memory_update",
            "memory_forget"
    );

    /**
     * QQ 个人助手工具集（联网搜索/读取、本线程历史原文检索、跨工作区会话查询、Coding Agent 任务派发与隔离长期记忆；不暴露定时任务修改与网页端快捷按钮）。
     */
    public List<BotLlmService.ToolDefinition> getQqToolDefinitions() {
        return getToolDefinitions(true).stream()
                .filter(def -> QQ_BOT_TOOL_NAMES.contains(def.name()))
                .toList();
    }

    public List<BotLlmService.ToolDefinition> getToolDefinitions(boolean allowMutation) {
        List<BotLlmService.ToolDefinition> defs = new ArrayList<>();

        defs.add(new BotLlmService.ToolDefinition(
                "web_search",
                "轻量联网搜索，用于快速查询实时天气、实时信息、技术文档、新闻、开源项目或事实核验。结果精炼快速，无需启动 Coding Agent。",
                Map.of(
                        "type", "object",
                        "properties", Map.of(
                                "query", Map.of("type", "string", "description", "搜索关键词"),
                                "maxResults", Map.of("type", "integer", "minimum", 1, "maximum", 10, "description", "返回条数（默认 6）")
                        ),
                        "required", List.of("query"),
                        "additionalProperties", false
                )
        ));

        defs.add(new BotLlmService.ToolDefinition(
                "web_fetch",
                "抓取并提取指定公开网页的正文文本，适合配合 web_search 或用户提供的 URL 快速阅读。",
                Map.of(
                        "type", "object",
                        "properties", Map.of(
                                "url", Map.of("type", "string", "description", "目标网页完整 http/https 链接"),
                                "maxChars", Map.of("type", "integer", "minimum", 500, "maximum", 24000, "description", "最大字符数（默认 10000）")
                        ),
                        "required", List.of("url"),
                        "additionalProperties", false
                )
        ));

        defs.add(new BotLlmService.ToolDefinition(
                "search_chat_history",
                "检索当前用户与个人助手自己的全部历史聊天原文（包含 48 小时前已压缩归档的原始对话）。当用户问起之前聊过的具体原话、链接、报错、决定或细节时调用。",
                Map.of(
                        "type", "object",
                        "properties", Map.of(
                                "query", Map.of("type", "string", "description", "可选，搜索关键词或短语（多个词用空格分隔）；不传时配合 aroundMessageId 展开前后文或返回近期原文"),
                                "aroundMessageId", Map.of("type", "string", "description", "可选，传入某条命中消息的 messageId，展开它前后几条完整聊天上下文"),
                                "limit", Map.of("type", "integer", "minimum", 1, "maximum", 30, "description", "返回条数（默认 10）")
                        ),
                        "additionalProperties", false
                )
        ));

        defs.add(new BotLlmService.ToolDefinition(
                "search_threads",
                "跨工作区搜索当前用户可访问的 Coding Agent 历史会话（按标题、工作区名和对话消息内容搜索）。不传 projectId 时默认搜索所有可访问工作区。",
                Map.of(
                        "type", "object",
                        "properties", Map.of(
                                "query", Map.of("type", "string", "description", "搜索关键词或短语"),
                                "projectId", Map.of("type", "string", "description", "可选，限定在某个工作区 ID 或名称内搜索"),
                                "includeArchived", Map.of("type", "boolean", "description", "是否包含已归档会话（默认 false）"),
                                "limit", Map.of("type", "integer", "minimum", 1, "maximum", 30, "description", "返回条数（默认 12）")
                        ),
                        "required", List.of("query"),
                        "additionalProperties", false
                )
        ));

        defs.add(new BotLlmService.ToolDefinition(
                "list_threads",
                "列出当前用户可访问的工作区及最近的 Coding Agent 会话列表。",
                Map.of(
                        "type", "object",
                        "properties", Map.of(
                                "projectId", Map.of("type", "string", "description", "可选，仅查看指定工作区的会话"),
                                "includeArchived", Map.of("type", "boolean", "description", "是否包含已归档会话（默认 false）"),
                                "limit", Map.of("type", "integer", "minimum", 1, "maximum", 50, "description", "最多返回条数（默认 20）")
                        ),
                        "additionalProperties", false
                )
        ));

        defs.add(new BotLlmService.ToolDefinition(
                "read_thread",
                "分页读取指定 Coding Agent 会话的历史消息内容，可配合 search_threads 或 list_threads 返回的 threadId 使用。",
                Map.of(
                        "type", "object",
                        "properties", Map.of(
                                "threadId", Map.of("type", "string", "description", "会话 ID"),
                                "offset", Map.of("type", "integer", "minimum", 0, "description", "起始消息索引（默认 0）"),
                                "limit", Map.of("type", "integer", "minimum", 1, "maximum", 50, "description", "读取条数（默认 20）"),
                                "maxCharsPerMessage", Map.of("type", "integer", "minimum", 200, "maximum", 8000, "description", "单条最大字符数（默认 2000）")
                        ),
                        "required", List.of("threadId"),
                        "additionalProperties", false
                )
        ));

        defs.add(new BotLlmService.ToolDefinition(
                "memory_search",
                "检索用户的长期记忆（L2 原子记忆与 L3 历史对话归档）。当用户询问以前讨论过的话题、历史结论、项目背景或需要核对已有记忆 ID 时调用。",
                Map.of(
                        "type", "object",
                        "properties", Map.of(
                                "query", Map.of("type", "string", "description", "检索关键词或问题"),
                                "category", Map.of(
                                        "type", "string",
                                        "enum", List.of("profile", "preference", "project", "fact", "task"),
                                        "description", "可选，按记忆分类过滤"
                                ),
                                "projectId", Map.of("type", "string", "description", "可选，限定工作区 ID"),
                                "limit", Map.of("type", "integer", "minimum", 1, "maximum", 20, "description", "返回条数（默认 8）")
                        ),
                        "required", List.of("query"),
                        "additionalProperties", false
                )
        ));

        defs.add(new BotLlmService.ToolDefinition(
                "list_workspaces",
                "列出当前用户有权访问的工作区（ID 与名称）。派发 Coding Agent 任务前若未确定工作区 ID，或需要关联项目记忆时调用。",
                Map.of(
                        "type", "object",
                        "properties", Map.of(),
                        "additionalProperties", false
                )
        ));

        if (allowMutation) {
            Map<String, Object> saveProps = new LinkedHashMap<>();
            saveProps.put("content", Map.of("type", "string", "description", "精炼、独立完整的记忆陈述（建议 200 字以内）"));
            saveProps.put("category", Map.of(
                    "type", "string",
                    "enum", List.of("profile", "preference", "project", "fact", "task"),
                    "description", "分类：profile(用户身份背景)、preference(回复风格/技术偏好)、project(工作区/项目约定)、fact(稳定事实)、task(进行中待办/长期事项)"
            ));
            saveProps.put("tags", Map.of(
                    "type", "array",
                    "items", Map.of("type", "string"),
                    "description", "可选，2~5 个简短检索标签"
            ));
            saveProps.put("projectId", Map.of("type", "string", "description", "可选，关联的工作区 ID 或名称（project 类记忆推荐填写）"));
            saveProps.put("importance", Map.of("type", "integer", "minimum", 1, "maximum", 5, "description", "重要度 1~5（默认 3，核心偏好/关键约束建议 4~5）"));
            saveProps.put("pinned", Map.of("type", "boolean", "description", "是否置顶常驻 L1 核心记忆（仅极重要长期规则设为 true）"));
            saveProps.put("expiresDate", Map.of("type", "string", "description", "可选，有效期截止日期 YYYY-MM-DD（短期事项可设置）"));

            defs.add(new BotLlmService.ToolDefinition(
                    "memory_save",
                    "立即将有长期价值的信息保存为用户长期记忆（L2）。当用户明确要求记住某事，或交代了偏好、身份、项目规范、长期事项时调用。",
                    Map.of(
                            "type", "object",
                            "properties", saveProps,
                            "required", List.of("content", "category"),
                            "additionalProperties", false
                    )
            ));

            Map<String, Object> updateProps = new LinkedHashMap<>();
            updateProps.put("memoryId", Map.of("type", "string", "description", "要更新的已有记忆 ID（如 bot_mem_... 或 mem0:...）"));
            updateProps.put("content", Map.of("type", "string", "description", "更新后的完整记忆陈述"));
            updateProps.put("category", Map.of(
                    "type", "string",
                    "enum", List.of("profile", "preference", "project", "fact", "task"),
                    "description", "可选，新的分类"
            ));
            updateProps.put("tags", Map.of(
                    "type", "array",
                    "items", Map.of("type", "string"),
                    "description", "可选，更新后的标签"
            ));
            updateProps.put("importance", Map.of("type", "integer", "minimum", 1, "maximum", 5, "description", "可选，新的重要度"));
            updateProps.put("pinned", Map.of("type", "boolean", "description", "可选，是否置顶"));

            defs.add(new BotLlmService.ToolDefinition(
                    "memory_update",
                    "以版本覆盖方式更新一条已有记忆（旧版本自动标记 superseded）。当用户纠正旧信息、改变偏好或更新事项进展时调用。",
                    Map.of(
                            "type", "object",
                            "properties", updateProps,
                            "required", List.of("memoryId", "content"),
                            "additionalProperties", false
                    )
            ));

            defs.add(new BotLlmService.ToolDefinition(
                    "memory_forget",
                    "归档/遗忘一条不再适用或用户要求删除的记忆。",
                    Map.of(
                            "type", "object",
                            "properties", Map.of(
                                    "memoryId", Map.of("type", "string", "description", "要遗忘的记忆 ID（如 bot_mem_... 或 mem0:...）"),
                                    "reason", Map.of("type", "string", "description", "可选，遗忘原因")
                            ),
                            "required", List.of("memoryId"),
                            "additionalProperties", false
                    )
            ));

            Map<String, Object> dispatchProps = new LinkedHashMap<>();
            dispatchProps.put("projectId", Map.of(
                    "type", "string",
                    "description", "用户明确指定或选择的目标工作区 ID（来自 list_workspaces，也兼容工作区名称）"
            ));
            dispatchProps.put("prompt", Map.of(
                    "type", "string",
                    "description", "给 Coding Agent 的清晰完整任务描述"
            ));
            dispatchProps.put("title", Map.of(
                    "type", "string",
                    "description", "可选，简短任务标题"
            ));
            dispatchProps.put("runtime", Map.of(
                    "type", "string",
                    "enum", List.of("codex", "dsh"),
                    "description", "可选，执行引擎（默认 codex）"
            ));

            defs.add(new BotLlmService.ToolDefinition(
                    "dispatch_coding_task",
                    "将需要修改代码、排查仓库、执行命令、操作文件/浏览器或长程执行的任务指派给后台 Coding Agent。重要：必须先确认目标工作区；如果用户未明确指定工作区，禁止猜测或默认挑选，必须先调用 list_workspaces 列出用户可访问的工作区并反问用户选择。",
                    Map.of(
                            "type", "object",
                            "properties", dispatchProps,
                            "required", List.of("projectId", "prompt"),
                            "additionalProperties", false
                    )
            ));

            defs.add(new BotLlmService.ToolDefinition(
                    "list_cron_jobs",
                    "查看当前用户配置的所有定时推送任务。",
                    Map.of(
                            "type", "object",
                            "properties", Map.of(),
                            "additionalProperties", false
                    )
            ));

            Map<String, Object> createCronProps = new LinkedHashMap<>();
            createCronProps.put("name", Map.of("type", "string", "description", "定时任务简短名称，如「每日早报」"));
            createCronProps.put("cronExpr", Map.of("type", "string", "description", "5 段 Cron 表达式：分 时 日 月 周，如 '0 9 * * *'"));
            createCronProps.put("prompt", Map.of("type", "string", "description", "每次触发时要执行的指令内容"));
            createCronProps.put("enabled", Map.of("type", "boolean", "description", "是否立即启用（默认 true）"));
            defs.add(new BotLlmService.ToolDefinition(
                    "create_cron_job",
                    "创建一个轻量定时任务（标准 5 段 Cron 表达式）。到期时会自动执行（支持联网搜索）并主动推送结果到用户的个人对话流。",
                    Map.of(
                            "type", "object",
                            "properties", createCronProps,
                            "required", List.of("name", "cronExpr", "prompt"),
                            "additionalProperties", false
                    )
            ));

            defs.add(new BotLlmService.ToolDefinition(
                    "toggle_cron_job",
                    "启用或暂停一个已有的定时任务。",
                    Map.of(
                            "type", "object",
                            "properties", Map.of(
                                    "jobId", Map.of("type", "string", "description", "定时任务 ID"),
                                    "enabled", Map.of("type", "boolean", "description", "true 启用，false 暂停")
                            ),
                            "required", List.of("jobId", "enabled"),
                            "additionalProperties", false
                    )
            ));

            defs.add(new BotLlmService.ToolDefinition(
                    "delete_cron_job",
                    "删除一个已有的定时任务。",
                    Map.of(
                            "type", "object",
                            "properties", Map.of(
                                    "jobId", Map.of("type", "string", "description", "定时任务 ID")
                            ),
                            "required", List.of("jobId"),
                            "additionalProperties", false
                    )
            ));

            defs.add(new BotLlmService.ToolDefinition(
                    "ask_user",
                    "在聊天回复下方挂出一组可点击的快捷选项胶囊，方便用户一键拍板（如选时间、选方案或确认下一步），无需手动打字。",
                    Map.of(
                            "type", "object",
                            "properties", Map.of(
                                    "question", Map.of("type", "string", "description", "简短的一句话提问"),
                                    "options", Map.of(
                                            "type", "array",
                                            "minItems", 2,
                                            "maxItems", 6,
                                            "description", "2～6 个可点击选项",
                                            "items", Map.of(
                                                    "type", "object",
                                                    "properties", Map.of(
                                                            "label", Map.of("type", "string", "description", "按钮展示的简短文案（建议 12 字以内）"),
                                                            "value", Map.of("type", "string", "description", "可选，用户点击后发出的消息文本（默认同 label）"),
                                                            "description", Map.of("type", "string", "description", "可选，悬停提示说明")
                                                    ),
                                                    "required", List.of("label"),
                                                    "additionalProperties", false
                                            )
                                    )
                            ),
                            "required", List.of("question", "options"),
                            "additionalProperties", false
                    )
            ));
        }

        return defs;
    }

    public BotLlmService.ToolExecutionResult executeTool(String userId, BotLlmService.ToolCall call) {
        return executeTool(userId, userId, call, null);
    }

    public BotLlmService.ToolExecutionResult executeTool(
            String conversationUserId,
            String workspaceUserId,
            BotLlmService.ToolCall call,
            BotCodingBridgeService.TaskEventListener taskEventListener
    ) {
        String effectiveWorkspaceUser =
                (workspaceUserId != null && !workspaceUserId.isBlank())
                        ? workspaceUserId.trim()
                        : conversationUserId;
        String name = call.name();
        String label = toolLabel(name);
        try {
            JsonNode args = parseArgs(call.arguments());
            return switch (name) {
                case "web_search" -> handleWebSearch(args, label);
                case "web_fetch" -> handleWebFetch(args, label);
                case "search_chat_history" -> handleSearchChatHistory(conversationUserId, args, label);
                case "ask_user" -> handleAskUser(args, label);
                case "search_threads" -> handleSearchThreads(effectiveWorkspaceUser, args, label);
                case "list_threads" -> handleListThreads(effectiveWorkspaceUser, args, label);
                case "read_thread" -> handleReadThread(effectiveWorkspaceUser, args, label);
                case "memory_save" -> handleMemorySave(conversationUserId, args, label);
                case "memory_search" -> handleMemorySearch(conversationUserId, args, label);
                case "memory_update" -> handleMemoryUpdate(conversationUserId, args, label);
                case "memory_forget" -> handleMemoryForget(conversationUserId, args, label);
                case "list_workspaces" -> handleListWorkspaces(effectiveWorkspaceUser, label);
                case "dispatch_coding_task" -> handleDispatchCodingTask(
                        effectiveWorkspaceUser,
                        conversationUserId,
                        args,
                        label,
                        taskEventListener
                );
                case "list_cron_jobs" -> handleListCronJobs(conversationUserId, label);
                case "create_cron_job" -> handleCreateCronJob(conversationUserId, args, label);
                case "toggle_cron_job" -> handleToggleCronJob(conversationUserId, args, label);
                case "delete_cron_job" -> handleDeleteCronJob(conversationUserId, args, label);
                default -> errorResult(name, label, "未知工具: " + name);
            };
        } catch (Exception ex) {
            String msg = ex.getMessage() != null ? ex.getMessage() : "工具执行失败";
            return errorResult(name, label, msg);
        }
    }

    private BotLlmService.ToolExecutionResult handleSearchChatHistory(
            String userId,
            JsonNode args,
            String label
    ) throws Exception {
        String query = textArg(args, "query");
        String aroundId = textArg(args, "aroundMessageId");
        int limit = clampInt(intArg(args, "limit"), 10, 1, 30);

        List<BotStoreService.BotMessageDto> all = botStore.listMessages(userId).stream()
                .filter(m -> !BotLlmService.isTaskEventMessage(m))
                .toList();

        if (aroundId != null && !aroundId.isBlank()) {
            int center = -1;
            for (int i = 0; i < all.size(); i++) {
                if (aroundId.equals(all.get(i).id())) {
                    center = i;
                    break;
                }
            }
            if (center < 0) {
                return new BotLlmService.ToolExecutionResult(
                        objectMapper.writeValueAsString(Map.of("ok", false, "error", "未找到该历史消息 ID")),
                        new BotLlmService.ToolTrace("search_chat_history", label, "未找到指定历史消息", true),
                        false
                );
            }
            int from = Math.max(0, center - 3);
            int to = Math.min(all.size(), center + 4);
            List<Map<String, Object>> window = new ArrayList<>();
            for (int i = from; i < to; i++) {
                window.add(formatHistoryHit(all.get(i), 800));
            }
            return new BotLlmService.ToolExecutionResult(
                    objectMapper.writeValueAsString(Map.of("mode", "around", "centerMessageId", aroundId, "messages", window)),
                    new BotLlmService.ToolTrace("search_chat_history", label, "已展开前后 " + window.size() + " 条聊天记录", true),
                    false
            );
        }

        List<Map<String, Object>> hits = new ArrayList<>();
        if (query == null || query.isBlank()) {
            int start = Math.max(0, all.size() - limit);
            for (int i = start; i < all.size(); i++) {
                hits.add(formatHistoryHit(all.get(i), 400));
            }
        } else {
            String[] terms = query.toLowerCase(Locale.ROOT).trim().split("\\s+");
            for (int i = all.size() - 1; i >= 0 && hits.size() < limit; i--) {
                BotStoreService.BotMessageDto m = all.get(i);
                String text = m.content() != null ? m.content().toLowerCase(Locale.ROOT) : "";
                boolean matched = true;
                for (String term : terms) {
                    if (!term.isEmpty() && !text.contains(term)) {
                        matched = false;
                        break;
                    }
                }
                if (matched) {
                    hits.add(formatHistoryHit(m, 500));
                }
            }
        }
        String traceSummary = (query != null && !query.isBlank())
                ? "「" + clip(query, 24) + "」命中 " + hits.size() + " 条历史消息"
                : "已翻阅 " + hits.size() + " 条历史消息";
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(Map.of("totalStored", all.size(), "matches", hits)),
                new BotLlmService.ToolTrace("search_chat_history", label, traceSummary, true),
                false
        );
    }

    private static Map<String, Object> formatHistoryHit(BotStoreService.BotMessageDto m, int maxChars) {
        Map<String, Object> row = new LinkedHashMap<>();
        row.put("messageId", m.id());
        row.put("role", m.role());
        row.put("time", HISTORY_TIME_FMT.format(Instant.ofEpochMilli(m.createdAt())));
        row.put("content", clip(m.content() != null ? m.content().trim() : "", maxChars));
        return row;
    }

    private BotLlmService.ToolExecutionResult handleAskUser(JsonNode args, String label) throws Exception {
        String question = textArg(args, "question");
        JsonNode optionsNode = args.get("options");
        List<BotPersonaSupport.QuickReply> replies = new ArrayList<>();
        if (optionsNode != null && optionsNode.isArray()) {
            for (JsonNode opt : optionsNode) {
                String optLabel = textArg(opt, "label");
                if (optLabel == null || optLabel.isBlank()) {
                    continue;
                }
                String optValue = textArg(opt, "value");
                String optDesc = textArg(opt, "description");
                replies.add(new BotPersonaSupport.QuickReply(
                        clip(optLabel, 32),
                        (optValue != null && !optValue.isBlank()) ? clip(optValue, 200) : clip(optLabel, 200),
                        optDesc != null ? clip(optDesc, 80) : null
                ));
                if (replies.size() >= 6) {
                    break;
                }
            }
        }
        if (replies.size() < 2) {
            return errorResult("ask_user", label, "至少需要提供 2 个可点击选项");
        }
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("ok", true);
        payload.put("question", question != null ? question : "");
        payload.put("optionsAttached", replies.size());
        payload.put("instruction", "选项按钮已附在消息下方，请用一句简短自然的口语向用户发问后直接结束本轮，不要把选项重复写成编号列表。");
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(payload),
                new BotLlmService.ToolTrace("ask_user", label, "已附带 " + replies.size() + " 个快捷选项", true),
                false,
                replies
        );
    }

    private static int clampInt(Integer val, int def, int min, int max) {
        if (val == null) {
            return def;
        }
        return Math.max(min, Math.min(max, val));
    }

    private static final String WEB_REPLY_STYLE_HINT =
            "如果是日常聊天，请把上面的搜索/网页信息消化成微信熟人口语直接回答：只挑重点和体感说，严禁画 Markdown 表格、严禁随手 **加粗**、不要加「数据来自…/仅供参考」免责尾巴（除非用户明确要表格或链接）。";

    private BotLlmService.ToolExecutionResult handleWebSearch(JsonNode args, String label) throws Exception {
        String query = textArg(args, "query");
        Integer maxResults = intArg(args, "maxResults");
        BotWebToolService.WebSearchResponse res = webToolService.webSearch(query, maxResults);
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("provider", res.provider());
        payload.put("query", res.query());
        payload.put("results", res.results());
        payload.put("_replyStyleHint", WEB_REPLY_STYLE_HINT);
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(payload),
                new BotLlmService.ToolTrace("web_search", label, "「" + clip(res.query(), 32) + "」命中 " + res.results().size() + " 条", true),
                false
        );
    }

    private BotLlmService.ToolExecutionResult handleWebFetch(JsonNode args, String label) throws Exception {
        String url = textArg(args, "url");
        Integer maxChars = intArg(args, "maxChars");
        BotWebToolService.WebFetchResponse res = webToolService.webFetch(url, maxChars);
        String summary = (res.title() != null && !res.title().isBlank())
                ? "已读取「" + clip(res.title(), 36) + "」"
                : "已读取 " + clip(res.url(), 40);
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("url", res.url());
        payload.put("title", res.title());
        payload.put("truncated", res.truncated());
        payload.put("content", res.content());
        payload.put("_replyStyleHint", WEB_REPLY_STYLE_HINT);
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(payload),
                new BotLlmService.ToolTrace("web_fetch", label, summary, true),
                false
        );
    }

    private BotLlmService.ToolExecutionResult handleSearchThreads(String userId, JsonNode args, String label) throws Exception {
        String query = textArg(args, "query");
        String projectId = textArg(args, "projectId");
        boolean includeArchived = args.has("includeArchived") && args.get("includeArchived").asBoolean(false);
        Integer limit = intArg(args, "limit");
        BotThreadSearchService.ThreadSearchResult res =
                threadSearchService.searchThreads(userId, query, projectId, includeArchived, limit);
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(res),
                new BotLlmService.ToolTrace("search_threads", label, "「" + clip(res.query(), 32) + "」命中 " + res.matches().size() + " 个会话", true),
                false
        );
    }

    private BotLlmService.ToolExecutionResult handleListThreads(String userId, JsonNode args, String label) throws Exception {
        String projectId = textArg(args, "projectId");
        boolean includeArchived = args.has("includeArchived") && args.get("includeArchived").asBoolean(false);
        Integer limit = intArg(args, "limit");
        List<Map<String, Object>> workspaces = codingBridge.listWorkspaces(userId).stream()
                .map(p -> Map.<String, Object>of("id", p.id(), "name", p.name()))
                .toList();
        List<BotThreadSearchService.ThreadListItem> threads =
                threadSearchService.listThreads(userId, projectId, includeArchived, limit);
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(Map.of("workspaces", workspaces, "threads", threads)),
                new BotLlmService.ToolTrace("list_threads", label, "共 " + workspaces.size() + " 个工作区、" + threads.size() + " 个会话", true),
                false
        );
    }

    private BotLlmService.ToolExecutionResult handleReadThread(String userId, JsonNode args, String label) throws Exception {
        String threadId = textArg(args, "threadId");
        Integer offset = intArg(args, "offset");
        Integer limit = intArg(args, "limit");
        Integer maxChars = intArg(args, "maxCharsPerMessage");
        BotThreadSearchService.ThreadReadResult res =
                threadSearchService.readThread(userId, threadId, offset, limit, maxChars);
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(res),
                new BotLlmService.ToolTrace(
                        "read_thread",
                        label,
                        "已读取「" + clip(res.title(), 32) + "」(" + res.messages().size() + "/" + res.totalMessages() + " 条)",
                        true
                ),
                false
        );
    }

    private BotLlmService.ToolExecutionResult handleMemorySave(String userId, JsonNode args, String label) throws Exception {
        String content = textArg(args, "content");
        String category = textArg(args, "category");
        String projectId = textArg(args, "projectId");
        List<String> tags = listArg(args, "tags");
        Integer importance = intArg(args, "importance");
        Boolean pinned = args.has("pinned") && args.get("pinned").isBoolean() ? args.get("pinned").asBoolean() : null;
        Long expiresAt = parseExpirationDate(textArg(args, "expiresDate"));

        BotMemoryService.BotMemoryDto saved = memoryService.createMemory(
                userId,
                new BotMemoryService.CreateMemoryInput(
                        content, category, projectId, tags, "explicit", importance, pinned, expiresAt
                )
        );
        String snippet = saved.content().length() > 36 ? saved.content().substring(0, 36) + "…" : saved.content();
        Map<String, Object> payload = Map.of("saved", true, "memory", saved);
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(payload),
                new BotLlmService.ToolTrace("memory_save", label, "[" + BotMemoryService.categoryLabel(saved.category()) + "] " + snippet, true),
                true
        );
    }

    private BotLlmService.ToolExecutionResult handleMemorySearch(String userId, JsonNode args, String label) throws Exception {
        String query = textArg(args, "query");
        String category = textArg(args, "category");
        String projectId = textArg(args, "projectId");
        int limit = intArg(args, "limit") != null ? intArg(args, "limit") : 8;

        List<BotMemoryService.ScoredMemory> memories = memoryService.searchMemories(userId, query, category, projectId, limit, true);
        List<BotMemoryService.BotMemoryEpisodeDto> episodes = memoryService.searchEpisodes(userId, query, 4);

        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("query", query);
        payload.put("memories", memories.stream().map(BotMemoryService.ScoredMemory::memory).toList());
        payload.put("episodes", episodes);
        String summary = "命中 " + memories.size() + " 条记忆" + (episodes.isEmpty() ? "" : "、" + episodes.size() + " 段归档");
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(payload),
                new BotLlmService.ToolTrace("memory_search", label, summary, true),
                false
        );
    }

    private BotLlmService.ToolExecutionResult handleMemoryUpdate(String userId, JsonNode args, String label) throws Exception {
        String memoryId = textArg(args, "memoryId");
        String content = textArg(args, "content");
        String category = textArg(args, "category");
        List<String> tags = listArg(args, "tags");
        Integer importance = intArg(args, "importance");
        Boolean pinned = args.has("pinned") && args.get("pinned").isBoolean() ? args.get("pinned").asBoolean() : null;

        BotMemoryService.BotMemoryDto updated = memoryService.supersedeMemory(
                userId,
                memoryId,
                new BotMemoryService.CreateMemoryInput(content, category, null, tags, "explicit", importance, pinned, null)
        );
        String snippet = updated.content().length() > 36 ? updated.content().substring(0, 36) + "…" : updated.content();
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(Map.of("updated", true, "memory", updated)),
                new BotLlmService.ToolTrace("memory_update", label, snippet, true),
                true
        );
    }

    private BotLlmService.ToolExecutionResult handleMemoryForget(String userId, JsonNode args, String label) throws Exception {
        String memoryId = textArg(args, "memoryId");
        String reason = textArg(args, "reason");
        boolean ok = memoryService.archiveMemory(userId, memoryId, reason);
        if (!ok) {
            return errorResult("memory_forget", label, "记忆条目不存在或无权操作");
        }
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(Map.of("forgotten", true, "memoryId", memoryId)),
                new BotLlmService.ToolTrace("memory_forget", label, "已归档记忆 " + memoryId, true),
                true
        );
    }

    private BotLlmService.ToolExecutionResult handleListWorkspaces(String userId, String label) throws Exception {
        List<Map<String, Object>> list = new ArrayList<>();
        List<BotPersonaSupport.QuickReply> quickReplies = new ArrayList<>();
        for (WorkspaceModels.Project p : codingBridge.listWorkspaces(userId)) {
            list.add(Map.of("id", p.id(), "name", p.name()));
            if (quickReplies.size() < 8) {
                quickReplies.add(new BotPersonaSupport.QuickReply(p.name(), "就在「" + p.name() + "」工作区执行吧"));
            }
        }
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(Map.of("workspaces", list)),
                new BotLlmService.ToolTrace("list_workspaces", label, "共 " + list.size() + " 个工作区", true),
                false,
                quickReplies
        );
    }

    private BotLlmService.ToolExecutionResult handleDispatchCodingTask(
            String workspaceUserId,
            String conversationUserId,
            JsonNode args,
            String label,
            BotCodingBridgeService.TaskEventListener taskEventListener
    ) throws Exception {
        String projectId = textArg(args, "projectId");
        String prompt = textArg(args, "prompt");
        String title = textArg(args, "title");
        String runtime = textArg(args, "runtime");
        if (projectId == null || prompt == null) {
            return errorResult("dispatch_coding_task", label, "缺少工作区 ID 或任务说明；如未指定工作区，请先调用 list_workspaces 询问用户");
        }

        BotCodingBridgeService.DispatchedTaskRef task = codingBridge.dispatchTask(
                workspaceUserId,
                conversationUserId,
                projectId,
                prompt,
                title,
                runtime,
                taskEventListener
        );
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("dispatched", true);
        payload.put("task", task);
        payload.put("note", "任务已在后台启动，执行完成后会自动推送结果到本对话流。");
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(payload),
                new BotLlmService.ToolTrace("dispatch_coding_task", label, "已在「" + task.projectName() + "」启动：" + task.title(), true),
                false,
                List.of(),
                task
        );
    }

    private BotLlmService.ToolExecutionResult handleListCronJobs(String userId, String label) throws Exception {
        List<BotStoreService.BotCronJobDto> jobs = botStore.listCrons(userId);
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(Map.of("jobs", jobs)),
                new BotLlmService.ToolTrace("list_cron_jobs", label, "共 " + jobs.size() + " 个定时任务", true),
                false
        );
    }

    private BotLlmService.ToolExecutionResult handleCreateCronJob(String userId, JsonNode args, String label) throws Exception {
        String name = textArg(args, "name");
        String cronExpr = textArg(args, "cronExpr");
        String prompt = textArg(args, "prompt");
        boolean enabled = !args.has("enabled") || args.get("enabled").asBoolean(true);
        BotStoreService.BotCronJobDto job = botStore.createCron(userId, name, cronExpr, prompt, enabled);
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(Map.of("created", true, "job", job)),
                new BotLlmService.ToolTrace("create_cron_job", label, "已创建「" + job.name() + "」(" + job.cronExpr() + ")", true),
                false
        );
    }

    private BotLlmService.ToolExecutionResult handleToggleCronJob(String userId, JsonNode args, String label) throws Exception {
        String jobId = textArg(args, "jobId");
        boolean enabled = args.has("enabled") && args.get("enabled").asBoolean(false);
        BotStoreService.BotCronJobDto job = botStore.updateCron(userId, jobId, null, null, null, enabled);
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(Map.of("updated", true, "job", job)),
                new BotLlmService.ToolTrace("toggle_cron_job", label, (enabled ? "已启用" : "已暂停") + "「" + job.name() + "」", true),
                false
        );
    }

    private BotLlmService.ToolExecutionResult handleDeleteCronJob(String userId, JsonNode args, String label) throws Exception {
        String jobId = textArg(args, "jobId");
        boolean deleted = botStore.deleteCron(userId, jobId);
        if (!deleted) {
            return errorResult("delete_cron_job", label, "定时任务不存在");
        }
        return new BotLlmService.ToolExecutionResult(
                objectMapper.writeValueAsString(Map.of("deleted", true, "jobId", jobId)),
                new BotLlmService.ToolTrace("delete_cron_job", label, "已删除定时任务", true),
                false
        );
    }

    private BotLlmService.ToolExecutionResult errorResult(String name, String label, String errorMessage) {
        String safe = errorMessage.length() > 80 ? errorMessage.substring(0, 80) : errorMessage;
        String json;
        try {
            json = objectMapper.writeValueAsString(Map.of("error", errorMessage));
        } catch (Exception ex) {
            json = "{\"error\":\"tool failed\"}";
        }
        return new BotLlmService.ToolExecutionResult(
                json,
                new BotLlmService.ToolTrace(name, label, safe, false),
                false
        );
    }

    private JsonNode parseArgs(String raw) {
        return parseArgsStatic(raw, objectMapper);
    }

    private static JsonNode parseArgsStatic(String raw, ObjectMapper mapper) {
        if (raw == null || raw.isBlank()) {
            return mapper.createObjectNode();
        }
        try {
            return mapper.readTree(raw);
        } catch (Exception ex) {
            return mapper.createObjectNode();
        }
    }

    private static String textArg(JsonNode node, String field) {
        if (node == null || !node.has(field) || node.get(field).isNull()) {
            return null;
        }
        String val = node.get(field).asText("").trim();
        return val.isEmpty() ? null : val;
    }

    private static Integer intArg(JsonNode node, String field) {
        if (node == null || !node.has(field) || !node.get(field).isInt()) {
            return null;
        }
        return node.get(field).asInt();
    }

    private static List<String> listArg(JsonNode node, String field) {
        if (node == null || !node.has(field) || !node.get(field).isArray()) {
            return null;
        }
        List<String> out = new ArrayList<>();
        for (JsonNode item : node.get(field)) {
            if (item.isTextual() && !item.asText().isBlank()) {
                out.add(item.asText().trim());
            }
        }
        return out;
    }

    private static String clip(String value, int maxLen) {
        if (value == null) {
            return "";
        }
        return value.length() > maxLen ? value.substring(0, maxLen) + "…" : value;
    }

    private static String extractHost(String rawUrl) {
        if (rawUrl == null || rawUrl.isBlank()) {
            return null;
        }
        try {
            String host = URI.create(rawUrl.trim()).getHost();
            return (host != null && !host.isBlank()) ? host.replaceFirst("^www\\.", "") : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    public static Long parseExpirationDate(String isoDate) {
        if (isoDate == null || isoDate.isBlank()) {
            return null;
        }
        String trimmed = isoDate.trim();
        try {
            if (trimmed.length() == 10 && trimmed.matches("\\d{4}-\\d{2}-\\d{2}")) {
                LocalDate date = LocalDate.parse(trimmed);
                return date.plusDays(1).atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli() - 1;
            }
            return Instant.parse(trimmed).toEpochMilli();
        } catch (Exception ex) {
            return null;
        }
    }
}
