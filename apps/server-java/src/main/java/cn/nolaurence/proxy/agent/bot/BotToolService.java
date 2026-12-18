package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Service;

import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 个人助手内置工具执行器（聚焦记忆治理工具 + 工作区查询，供 BotLlmService 多轮工具循环调用）。
 */
@Service
public class BotToolService {

    private static final Map<String, String> TOOL_LABELS = Map.of(
            "memory_save", "记住信息",
            "memory_search", "检索记忆",
            "memory_update", "更新记忆",
            "memory_forget", "遗忘记忆",
            "list_workspaces", "查看可用工作区",
            "dispatch_coding_task", "指派 Coding Agent"
    );

    private final BotMemoryService memoryService;
    private final BotCodingBridgeService codingBridge;
    private final ObjectMapper objectMapper;

    public BotToolService(
            BotMemoryService memoryService,
            BotCodingBridgeService codingBridge,
            ObjectMapper objectMapper
    ) {
        this.memoryService = memoryService;
        this.codingBridge = codingBridge;
        this.objectMapper = objectMapper;
    }

    public static String toolLabel(String name) {
        return TOOL_LABELS.getOrDefault(name, name);
    }

    public List<BotLlmService.ToolDefinition> getToolDefinitions(boolean allowMutation) {
        List<BotLlmService.ToolDefinition> defs = new ArrayList<>();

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
        }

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
        }

        return defs;
    }

    public BotLlmService.ToolExecutionResult executeTool(String userId, BotLlmService.ToolCall call) {
        String name = call.name();
        String label = toolLabel(name);
        try {
            JsonNode args = parseArgs(call.arguments());
            return switch (name) {
                case "memory_save" -> handleMemorySave(userId, args, label);
                case "memory_search" -> handleMemorySearch(userId, args, label);
                case "memory_update" -> handleMemoryUpdate(userId, args, label);
                case "memory_forget" -> handleMemoryForget(userId, args, label);
                case "list_workspaces" -> handleListWorkspaces(userId, label);
                case "dispatch_coding_task" -> handleDispatchCodingTask(userId, args, label);
                default -> errorResult(name, label, "未知工具: " + name);
            };
        } catch (Exception ex) {
            String msg = ex.getMessage() != null ? ex.getMessage() : "工具执行失败";
            return errorResult(name, label, msg);
        }
    }

    private BotLlmService.ToolExecutionResult handleMemorySave(String userId, JsonNode args, String label) throws Exception {
        String content = textArg(args, "content");
        String category = textArg(args, "category");
        String projectId = textArg(args, "projectId");
        List<String> tags = listArg(args, "tags");
        Integer importance = args.has("importance") && args.get("importance").isInt() ? args.get("importance").asInt() : null;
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
        int limit = args.has("limit") && args.get("limit").isInt() ? args.get("limit").asInt() : 8;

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
        Integer importance = args.has("importance") && args.get("importance").isInt() ? args.get("importance").asInt() : null;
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

    private BotLlmService.ToolExecutionResult handleDispatchCodingTask(String userId, JsonNode args, String label) throws Exception {
        String projectId = textArg(args, "projectId");
        String prompt = textArg(args, "prompt");
        String title = textArg(args, "title");
        String runtime = textArg(args, "runtime");
        if (projectId == null || prompt == null) {
            return errorResult("dispatch_coding_task", label, "缺少工作区 ID 或任务说明；如未指定工作区，请先调用 list_workspaces 询问用户");
        }

        BotCodingBridgeService.DispatchedTaskRef task = codingBridge.dispatchTask(
                userId,
                projectId,
                prompt,
                title,
                runtime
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
        if (raw == null || raw.isBlank()) {
            return objectMapper.createObjectNode();
        }
        try {
            return objectMapper.readTree(raw);
        } catch (Exception ex) {
            return objectMapper.createObjectNode();
        }
    }

    private static String textArg(JsonNode node, String field) {
        if (node == null || !node.has(field) || node.get(field).isNull()) {
            return null;
        }
        String val = node.get(field).asText("").trim();
        return val.isEmpty() ? null : val;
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
