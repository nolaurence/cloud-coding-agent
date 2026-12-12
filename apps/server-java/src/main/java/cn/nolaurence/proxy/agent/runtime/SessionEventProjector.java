package cn.nolaurence.proxy.agent.runtime;

import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;

/**
 * 将 MySQL thread_events 表中持久化的 @github/copilot-sdk SessionEvent（同时兼容早期 Java 写入的事件结构）
 * 精确投影为前端所需的 snapshot（messages/activities/subagents/contextUsage/error）与 Codex 轨迹事件。
 * 语义严格对齐 apps/server/src/copilot.ts#applyHistoryEvents 与 apps/server/src/codexTrajectory.ts。
 */
public final class SessionEventProjector {

    private static final int MAX_TOOL_RESULT_CHARS = 16_000;
    private static final int HTML_RENDER_MIN_HEIGHT = 80;
    private static final int HTML_RENDER_MAX_HEIGHT = 2000;
    private static final int HTML_RENDER_MAX_TITLE_LENGTH = 200;
    private static final int MAX_MEASURED_HEIGHTS = 24;
    private static final Pattern RENDER_ID_PATTERN = Pattern.compile("^[A-Za-z0-9_-]{8,128}$");
    private static final Pattern DOMAIN_PATTERN = Pattern.compile(
            "^(?:https?|wss?):\\/\\/(?:\\*\\.)?[a-z0-9-]+(?:\\.[a-z0-9-]+)*(?::\\d{1,5})?$",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern MCP_APP_CONTEXT_PREFIX = Pattern.compile(
            "^<mcp_app_context>[\\s\\S]*?</mcp_app_context>\\s*"
    );

    private SessionEventProjector() {
    }

    public record ProjectedHistory(
            List<RuntimeModels.ChatMessage> messages,
            List<RuntimeModels.ToolActivity> activities,
            List<RuntimeModels.SubagentActivity> subagents,
            WorkspaceModels.ContextUsage contextUsage,
            String lastError
    ) {
    }

    private static final class PendingAssistant {
        String messageId;
        String turnId;
        final StringBuilder text = new StringBuilder();
        final StringBuilder reasoning = new StringBuilder();
        long startedAt;

        PendingAssistant(String messageId, String turnId, long startedAt) {
            this.messageId = messageId;
            this.turnId = turnId;
            this.startedAt = startedAt;
        }
    }

    private static final class MutableToolActivity {
        String id;
        String turnId;
        String toolName;
        String status;
        String args;
        String result;
        RuntimeModels.HtmlRenderReference htmlRender;
        RuntimeModels.McpAppReference mcpApp;
        long startedAt;
        Long endedAt;

        RuntimeModels.ToolActivity toModel() {
            return new RuntimeModels.ToolActivity(
                    nonNull(id, "tool"),
                    nonNull(turnId, ""),
                    nonNull(toolName, "tool"),
                    nonNull(status, "complete"),
                    args,
                    result,
                    htmlRender,
                    mcpApp,
                    startedAt,
                    endedAt
            );
        }
    }

    private static final class MutableSubagentLive {
        String messageId;
        final StringBuilder text = new StringBuilder();
        final StringBuilder reasoning = new StringBuilder();
        long startedAt;

        MutableSubagentLive(String messageId, long startedAt) {
            this.messageId = messageId;
            this.startedAt = startedAt;
        }
    }

    private static final class MutableSubagent {
        String id;
        String turnId;
        String parentAgentId;
        String toolCallId;
        String agentName;
        String agentDisplayName;
        String agentDescription;
        String taskDescription;
        String prompt;
        String model;
        String status;
        final List<RuntimeModels.SubagentMessage> messages = new ArrayList<>();
        final List<MutableToolActivity> activities = new ArrayList<>();
        long startedAt;
        Long idleSince;
        Long endedAt;
        Long durationMs;
        Long totalTokens;
        Integer totalToolCalls;
        String error;
        MutableSubagentLive live;

        RuntimeModels.SubagentActivity toModel() {
            List<RuntimeModels.ToolActivity> mappedActivities = new ArrayList<>(activities.size());
            for (MutableToolActivity act : activities) {
                mappedActivities.add(act.toModel());
            }
            Map<String, Object> liveMap = null;
            if (live != null) {
                liveMap = new LinkedHashMap<>();
                if (live.messageId != null) {
                    liveMap.put("messageId", live.messageId);
                }
                liveMap.put("text", live.text.toString());
                liveMap.put("reasoning", live.reasoning.toString());
                liveMap.put("startedAt", live.startedAt);
            }
            return new RuntimeModels.SubagentActivity(
                    nonNull(id, "subagent"),
                    nonNull(turnId, ""),
                    parentAgentId,
                    nonNull(toolCallId, nonNull(id, "subagent")),
                    nonNull(agentName, "subagent"),
                    nonNull(agentDisplayName, "子代理"),
                    nonNull(agentDescription, "正在执行委派任务"),
                    taskDescription,
                    prompt,
                    model,
                    nonNull(status, "complete"),
                    List.copyOf(messages),
                    mappedActivities,
                    startedAt,
                    idleSince,
                    endedAt,
                    durationMs,
                    totalTokens,
                    totalToolCalls,
                    error,
                    liveMap
            );
        }
    }

    /**
     * 投影完整历史事件为快照结构。
     */
    public static ProjectedHistory projectHistory(
            List<JsonNode> events,
            WorkspaceModels.ThreadMeta threadMeta,
            boolean currentlyRunning,
            ObjectMapper objectMapper
    ) {
        List<RuntimeModels.ChatMessage> messages = new ArrayList<>();
        List<MutableToolActivity> activities = new ArrayList<>();
        List<MutableSubagent> subagents = new ArrayList<>();
        PendingAssistant pendingAssistant = null;
        WorkspaceModels.ContextUsage contextUsage = null;
        String lastError = null;
        String turnId = "";
        long lastTimestamp = System.currentTimeMillis();

        Map<String, String> messageAuthors = threadMeta != null && threadMeta.getMessageAuthors() != null
                ? threadMeta.getMessageAuthors() : Map.of();
        Map<String, List<WorkspaceModels.MessageAttachment>> messageAttachments = threadMeta != null && threadMeta.getMessageAttachments() != null
                ? threadMeta.getMessageAttachments() : Map.of();

        for (JsonNode env : events) {
            if (env == null || !env.isObject()) {
                continue;
            }
            String type = env.path("type").asText("");
            JsonNode data = env.get("data");
            if (type.isEmpty() || data == null || !data.isObject()) {
                continue;
            }

            long ts = parseTimestamp(env, data);
            lastTimestamp = ts;
            String agentId = textOrNull(env, "agentId");

            switch (type) {
                case "assistant.turn_start" -> {
                    if (agentId == null && turnId.isEmpty()) {
                        String explicit = textOrNull(data, "turnId");
                        if (explicit != null && !explicit.isBlank()) {
                            turnId = explicit;
                        }
                    }
                }
                case "user.message" -> {
                    String rawContent = readMessageContent(data);
                    if (isInternalUserMessage(data, rawContent)) {
                        break;
                    }
                    String eventId = firstNonBlank(textOrNull(env, "id"), textOrNull(data, "id"), UUID.randomUUID().toString());
                    if (agentId != null) {
                        MutableSubagent subagent = ensureSubagent(subagents, activities, agentId, null, turnId, ts, null, objectMapper);
                        activateSubagent(subagent);
                        if (subagent.prompt == null) {
                            subagent.prompt = rawContent;
                        }
                        upsertSubagentMessage(subagent, new RuntimeModels.SubagentMessage(
                                eventId, "user", rawContent, null, ts
                        ));
                        break;
                    }
                    pendingAssistant = commitPendingAssistant(messages, pendingAssistant);
                    lastError = null;
                    String explicitTurnId = textOrNull(data, "turnId");
                    turnId = (explicitTurnId != null && !explicitTurnId.isBlank())
                            ? explicitTurnId
                            : "turn-" + UUID.randomUUID();
                    String visibleText = visibleUserMessageText(rawContent);
                    String authorId = firstNonBlank(messageAuthors.get(eventId), textOrNull(data, "authorId"), null);
                    List<WorkspaceModels.MessageAttachment> attachments = messageAttachments.get(eventId);
                    if (attachments == null) {
                        attachments = readAttachments(data, objectMapper);
                    }
                    messages.add(new RuntimeModels.ChatMessage(
                            eventId,
                            "user",
                            visibleText,
                            authorId,
                            (attachments != null && !attachments.isEmpty()) ? attachments : null,
                            null,
                            null,
                            turnId,
                            ts
                    ));
                }
                case "assistant.message_delta" -> {
                    String delta = firstNonNull(textOrNull(data, "deltaContent"), textOrNull(data, "delta"), "");
                    String msgId = textOrNull(data, "messageId");
                    if (agentId != null) {
                        MutableSubagent subagent = ensureSubagent(subagents, activities, agentId, null, turnId, ts, null, objectMapper);
                        activateSubagent(subagent);
                        MutableSubagentLive live = ensurePendingSubagentMessage(subagent, ts, msgId);
                        live.text.append(delta);
                        break;
                    }
                    pendingAssistant = ensurePendingAssistant(messages, pendingAssistant, turnId, ts, msgId);
                    pendingAssistant.text.append(delta);
                }
                case "assistant.reasoning_delta" -> {
                    String delta = firstNonNull(textOrNull(data, "deltaContent"), textOrNull(data, "delta"), "");
                    if (agentId != null) {
                        MutableSubagent subagent = ensureSubagent(subagents, activities, agentId, null, turnId, ts, null, objectMapper);
                        activateSubagent(subagent);
                        MutableSubagentLive live = ensurePendingSubagentMessage(subagent, ts, null);
                        live.reasoning.append(delta);
                        break;
                    }
                    pendingAssistant = ensurePendingAssistant(messages, pendingAssistant, turnId, ts, null);
                    pendingAssistant.reasoning.append(delta);
                }
                case "assistant.message" -> {
                    String content = readMessageContent(data);
                    String msgId = firstNonBlank(
                            textOrNull(data, "messageId"),
                            textOrNull(data, "id"),
                            textOrNull(env, "id"),
                            UUID.randomUUID().toString()
                    );
                    if (agentId != null) {
                        MutableSubagent subagent = ensureSubagent(subagents, activities, agentId, null, turnId, ts, null, objectMapper);
                        MutableSubagentLive live = subagent.live;
                        boolean sameMessage = live == null || live.messageId == null || live.messageId.equals(msgId);
                        String reasoning = firstNonBlank(
                                textOrNull(data, "reasoningText"),
                                textOrNull(data, "reasoning"),
                                sameMessage && live != null && !live.reasoning.isEmpty() ? live.reasoning.toString() : null
                        );
                        if (content.isEmpty() && (reasoning == null || reasoning.isEmpty())) {
                            break;
                        }
                        if (live != null && live.messageId != null && !live.messageId.equals(msgId)) {
                            commitPendingSubagentMessage(subagent);
                        } else {
                            subagent.live = null;
                        }
                        upsertSubagentMessage(subagent, new RuntimeModels.SubagentMessage(
                                msgId, "assistant", content, reasoning, ts
                        ));
                        break;
                    }
                    List<WorkspaceModels.MessageAttachment> attachments = readAttachments(data, objectMapper);
                    if (attachments == null || attachments.isEmpty()) {
                        attachments = messageAttachments.get(msgId);
                    }
                    String pendingReasoning = pendingAssistant != null && !pendingAssistant.reasoning.isEmpty()
                            ? pendingAssistant.reasoning.toString() : null;
                    String reasoning = firstNonBlank(
                            textOrNull(data, "reasoningText"),
                            textOrNull(data, "reasoning"),
                            pendingReasoning
                    );
                    if (content.isEmpty() && (reasoning == null || reasoning.isEmpty())
                            && (attachments == null || attachments.isEmpty())) {
                        break;
                    }
                    pendingAssistant = null;
                    String effectiveTurnId = !turnId.isEmpty()
                            ? turnId
                            : nonNull(textOrNull(data, "turnId"), "");
                    upsertMessage(messages, new RuntimeModels.ChatMessage(
                            msgId,
                            "assistant",
                            content,
                            null,
                            (attachments != null && !attachments.isEmpty()) ? attachments : null,
                            reasoning,
                            null,
                            effectiveTurnId,
                            ts
                    ));
                }
                case "tool.execution_start", "tool.start" -> {
                    String toolCallId = firstNonBlank(
                            textOrNull(data, "toolCallId"),
                            textOrNull(data, "id"),
                            textOrNull(env, "id"),
                            UUID.randomUUID().toString()
                    );
                    String effectiveTurnId = !turnId.isEmpty()
                            ? turnId
                            : nonNull(textOrNull(data, "turnId"), "");
                    MutableToolActivity act = new MutableToolActivity();
                    act.id = toolCallId;
                    act.turnId = effectiveTurnId;
                    act.toolName = activityName(data);
                    act.status = "running";
                    act.args = readToolArgs(data, objectMapper);
                    act.startedAt = data.has("startedAt") && data.get("startedAt").isNumber()
                            ? data.get("startedAt").asLong() : ts;

                    if (agentId != null) {
                        MutableSubagent subagent = ensureSubagent(subagents, activities, agentId, null, turnId, ts, null, objectMapper);
                        activateSubagent(subagent);
                        upsertToolActivity(subagent.activities, act);
                        MutableSubagent child = findSubagent(subagents, null, act.id);
                        if (child != null) {
                            enrichSubagentFromTool(child, act, subagent.id, objectMapper);
                        }
                        break;
                    }
                    upsertToolActivity(activities, act);
                    MutableSubagent delegated = findSubagent(subagents, null, act.id);
                    if (delegated != null) {
                        enrichSubagentFromTool(delegated, act, null, objectMapper);
                    }
                }
                case "tool.execution_complete", "tool.complete" -> {
                    String toolCallId = firstNonBlank(
                            textOrNull(data, "toolCallId"),
                            textOrNull(data, "id"),
                            textOrNull(env, "id"),
                            UUID.randomUUID().toString()
                    );
                    MutableSubagent owner = agentId != null
                            ? ensureSubagent(subagents, activities, agentId, null, turnId, ts, null, objectMapper)
                            : null;
                    List<MutableToolActivity> targetList = owner != null ? owner.activities : activities;
                    MutableToolActivity existing = findToolActivity(targetList, toolCallId);
                    MutableToolActivity act = existing;
                    if (act == null) {
                        act = new MutableToolActivity();
                        act.id = toolCallId;
                        act.turnId = !turnId.isEmpty() ? turnId : nonNull(textOrNull(data, "turnId"), "");
                        act.toolName = firstNonBlank(
                                data.path("toolDescription").path("name").asText(null),
                                activityName(data),
                                "tool"
                        );
                        act.args = readToolArgs(data, objectMapper);
                        act.startedAt = data.has("startedAt") && data.get("startedAt").isNumber()
                                ? data.get("startedAt").asLong() : ts;
                        targetList.add(act);
                    }
                    boolean success = resolveToolSuccess(data);
                    act.status = success ? "complete" : "error";
                    act.result = extractToolResult(data, success);
                    act.endedAt = data.has("endedAt") && data.get("endedAt").isNumber()
                            ? data.get("endedAt").asLong() : ts;
                    enrichActivityArtifacts(act, data, objectMapper);
                    captureDelegatedToolResult(subagents, act, ts);
                }
                case "subagent.started" -> {
                    String toolCallId = textOrNull(data, "toolCallId");
                    MutableSubagent subagent = ensureSubagent(subagents, activities, agentId, toolCallId, turnId, ts, data, objectMapper);
                    activateSubagent(subagent);
                }
                case "subagent.completed" -> {
                    String toolCallId = textOrNull(data, "toolCallId");
                    MutableSubagent subagent = ensureSubagent(subagents, activities, agentId, toolCallId, turnId, ts, null, objectMapper);
                    commitPendingSubagentMessage(subagent);
                    subagent.status = "complete";
                    subagent.idleSince = null;
                    if (textOrNull(data, "agentName") != null) {
                        subagent.agentName = textOrNull(data, "agentName");
                    }
                    if (textOrNull(data, "agentDisplayName") != null) {
                        subagent.agentDisplayName = textOrNull(data, "agentDisplayName");
                    }
                    if (textOrNull(data, "model") != null) {
                        subagent.model = textOrNull(data, "model");
                    }
                    subagent.endedAt = ts;
                    subagent.durationMs = longOrNull(data, "durationMs");
                    subagent.totalTokens = longOrNull(data, "totalTokens");
                    subagent.totalToolCalls = intOrNull(data, "totalToolCalls");
                }
                case "subagent.failed" -> {
                    String toolCallId = textOrNull(data, "toolCallId");
                    MutableSubagent subagent = ensureSubagent(subagents, activities, agentId, toolCallId, turnId, ts, null, objectMapper);
                    commitPendingSubagentMessage(subagent);
                    subagent.status = "error";
                    subagent.idleSince = null;
                    if (textOrNull(data, "agentName") != null) {
                        subagent.agentName = textOrNull(data, "agentName");
                    }
                    if (textOrNull(data, "agentDisplayName") != null) {
                        subagent.agentDisplayName = textOrNull(data, "agentDisplayName");
                    }
                    if (textOrNull(data, "model") != null) {
                        subagent.model = textOrNull(data, "model");
                    }
                    subagent.endedAt = ts;
                    subagent.durationMs = longOrNull(data, "durationMs");
                    subagent.totalTokens = longOrNull(data, "totalTokens");
                    subagent.totalToolCalls = intOrNull(data, "totalToolCalls");
                    subagent.error = textOrNull(data, "error");
                }
                case "system.notification" -> {
                    JsonNode kind = data.get("kind");
                    if (kind != null && kind.isObject()) {
                        String notifType = kind.path("type").asText("");
                        if ("agent_idle".equals(notifType)) {
                            String notifAgentId = textOrNull(kind, "agentId");
                            MutableSubagent subagent = ensureSubagent(subagents, activities, notifAgentId, null, turnId, ts, null, objectMapper);
                            commitPendingSubagentMessage(subagent);
                            subagent.status = "idle";
                            if (textOrNull(kind, "agentType") != null) {
                                subagent.agentName = textOrNull(kind, "agentType");
                            }
                            if (subagent.taskDescription == null) {
                                subagent.taskDescription = textOrNull(kind, "description");
                            }
                            subagent.idleSince = ts;
                            subagent.endedAt = null;
                            subagent.error = null;
                        } else if ("agent_completed".equals(notifType)) {
                            String notifAgentId = textOrNull(kind, "agentId");
                            MutableSubagent subagent = ensureSubagent(subagents, activities, notifAgentId, null, turnId, ts, null, objectMapper);
                            commitPendingSubagentMessage(subagent);
                            String statusStr = kind.path("status").asText("");
                            subagent.status = "completed".equals(statusStr) ? "complete" : "error";
                            if (textOrNull(kind, "agentType") != null) {
                                subagent.agentName = textOrNull(kind, "agentType");
                            }
                            if (subagent.taskDescription == null) {
                                subagent.taskDescription = textOrNull(kind, "description");
                            }
                            if (subagent.prompt == null) {
                                subagent.prompt = textOrNull(kind, "prompt");
                            }
                            subagent.idleSince = null;
                            subagent.endedAt = ts;
                            if ("failed".equals(statusStr) && subagent.error == null) {
                                subagent.error = "子代理执行失败";
                            }
                        }
                    }
                }
                case "session.usage_info" -> {
                    if (agentId == null) {
                        Long currentTokens = longOrNull(data, "currentTokens");
                        Long tokenLimit = longOrNull(data, "tokenLimit");
                        if (currentTokens != null && tokenLimit != null && tokenLimit > 0) {
                            contextUsage = new WorkspaceModels.ContextUsage(
                                    (int) Math.max(0L, Math.min(Integer.MAX_VALUE, currentTokens)),
                                    (int) Math.min(Integer.MAX_VALUE, tokenLimit),
                                    null
                            );
                        }
                    }
                }
                case "session.error" -> {
                    if (agentId == null) {
                        lastError = textOrNull(data, "message");
                    }
                }
                default -> {
                    // ignore other SessionEvent types (e.g. session.idle, assistant.turn_end, session.start)
                }
            }
        }

        if (!currentlyRunning) {
            commitPendingAssistant(messages, pendingAssistant);
            for (MutableToolActivity act : activities) {
                if ("running".equals(act.status)) {
                    act.status = "error";
                    act.result = "工具执行被中断";
                    act.endedAt = lastTimestamp;
                }
            }
            for (MutableSubagent subagent : subagents) {
                if ("running".equals(subagent.status) || "idle".equals(subagent.status)) {
                    commitPendingSubagentMessage(subagent);
                    subagent.status = "cancelled";
                    subagent.error = "子代理执行已中断";
                    subagent.idleSince = null;
                    subagent.endedAt = lastTimestamp;
                    for (MutableToolActivity act : subagent.activities) {
                        if ("running".equals(act.status)) {
                            act.status = "error";
                            act.result = "工具执行被中断";
                            act.endedAt = lastTimestamp;
                        }
                    }
                }
            }
        }

        List<RuntimeModels.ToolActivity> finalActivities = new ArrayList<>(activities.size());
        for (MutableToolActivity act : activities) {
            finalActivities.add(act.toModel());
        }
        List<RuntimeModels.SubagentActivity> finalSubagents = new ArrayList<>(subagents.size());
        for (MutableSubagent sub : subagents) {
            finalSubagents.add(sub.toModel());
        }
        return new ProjectedHistory(messages, finalActivities, finalSubagents, contextUsage, lastError);
    }

    /**
     * 对应 apps/server/src/codexTrajectory.ts#projectCodexTrajectoryEvents，
     * 将持久化 SessionEvent 列表投影为 DSH 轨迹页面可用的事件序列。
     */
    public static List<RuntimeModels.DshTrajectoryEvent> projectCodexTrajectoryEvents(
            List<JsonNode> rawEvents,
            ObjectMapper objectMapper
    ) {
        List<RuntimeModels.DshTrajectoryEvent> drafts = new ArrayList<>();
        int turn = 0;
        int step = 0;
        boolean turnOpen = false;
        boolean stepOpen = false;
        long lastTime = 0L;

        for (JsonNode env : rawEvents) {
            if (env == null || !env.isObject()) {
                continue;
            }
            String type = env.path("type").asText("");
            JsonNode data = env.get("data");
            if (type.isEmpty() || data == null || !data.isObject()) {
                continue;
            }
            long time = parseTimestamp(env, data);
            if (lastTime == 0L) {
                lastTime = time;
            }

            switch (type) {
                case "user.message" -> {
                    if (stepOpen) {
                        drafts.add(new RuntimeModels.DshTrajectoryEvent(drafts.size(), time, "step/end", Map.of("turn", turn, "step", step)));
                        stepOpen = false;
                    }
                    if (turnOpen) {
                        drafts.add(new RuntimeModels.DshTrajectoryEvent(drafts.size(), time, "turn/end",
                                Map.of("turn", turn, "reason", Map.of("kind", "interrupted"))));
                        turnOpen = false;
                    }
                    turn += 1;
                    step = 0;
                    drafts.add(new RuntimeModels.DshTrajectoryEvent(drafts.size(), time, "turn/start", Map.of("turn", turn)));
                    turnOpen = true;

                    String text = readMessageContent(data);
                    String id = firstNonBlank(textOrNull(env, "id"), textOrNull(data, "id"), UUID.randomUUID().toString());
                    Map<String, Object> msgData = new LinkedHashMap<>();
                    msgData.put("id", id);
                    msgData.put("role", "user");
                    msgData.put("content", List.of(Map.of("type", "text", "text", text)));
                    msgData.put("source", Map.of("kind", "user"));
                    drafts.add(new RuntimeModels.DshTrajectoryEvent(drafts.size(), time, "user/message", msgData));
                }
                case "assistant.turn_start" -> {
                    if (!turnOpen) {
                        turn += 1;
                        step = 0;
                        stepOpen = false;
                        drafts.add(new RuntimeModels.DshTrajectoryEvent(drafts.size(), time, "turn/start", Map.of("turn", turn)));
                        turnOpen = true;
                    }
                }
                case "assistant.message" -> {
                    if (!turnOpen) {
                        turn += 1;
                        step = 0;
                        stepOpen = false;
                        drafts.add(new RuntimeModels.DshTrajectoryEvent(drafts.size(), time, "turn/start", Map.of("turn", turn)));
                        turnOpen = true;
                    }
                    if (stepOpen) {
                        drafts.add(new RuntimeModels.DshTrajectoryEvent(drafts.size(), lastTime, "step/end", Map.of("turn", turn, "step", step)));
                    }
                    step += 1;
                    drafts.add(new RuntimeModels.DshTrajectoryEvent(drafts.size(), lastTime, "step/start", Map.of("turn", turn, "step", step)));
                    stepOpen = true;

                    String content = readMessageContent(data);
                    String msgId = firstNonBlank(textOrNull(data, "messageId"), textOrNull(data, "id"), textOrNull(env, "id"), UUID.randomUUID().toString());
                    Map<String, Object> message = new LinkedHashMap<>();
                    message.put("id", msgId);
                    message.put("role", "assistant");
                    message.put("content", content.isEmpty() ? List.of() : List.of(Map.of("type", "text", "text", content)));
                    message.put("source", Map.of("kind", "model", "provider", "codex", "model", nonNull(textOrNull(data, "model"), "")));

                    Map<String, Object> payload = new LinkedHashMap<>();
                    payload.put("turn", turn);
                    payload.put("step", step);
                    payload.put("message", message);
                    payload.put("stream", List.of());
                    drafts.add(new RuntimeModels.DshTrajectoryEvent(drafts.size(), time, "assistant/message", payload));
                }
                case "tool.execution_start", "tool.start" -> {
                    if (!turnOpen) {
                        turn += 1;
                        step = 0;
                        stepOpen = false;
                        drafts.add(new RuntimeModels.DshTrajectoryEvent(drafts.size(), time, "turn/start", Map.of("turn", turn)));
                        turnOpen = true;
                    }
                    int pendingStep = stepOpen ? step : step + 1;
                    String callId = firstNonBlank(textOrNull(data, "toolCallId"), textOrNull(data, "id"), UUID.randomUUID().toString());
                    String args = readToolArgs(data, objectMapper);
                    Map<String, Object> payload = new LinkedHashMap<>();
                    payload.put("turn", turn);
                    payload.put("step", pendingStep);
                    payload.put("callId", callId);
                    payload.put("name", activityName(data));
                    payload.put("arguments", args != null ? args : "{}");
                    drafts.add(new RuntimeModels.DshTrajectoryEvent(drafts.size(), time, "tool/call", payload));
                }
                case "tool.execution_complete", "tool.complete" -> {
                    if (!turnOpen) {
                        turn += 1;
                        step = 0;
                        stepOpen = false;
                        drafts.add(new RuntimeModels.DshTrajectoryEvent(drafts.size(), time, "turn/start", Map.of("turn", turn)));
                        turnOpen = true;
                    }
                    int pendingStep = stepOpen ? step : step + 1;
                    boolean success = resolveToolSuccess(data);
                    String callId = firstNonBlank(textOrNull(data, "toolCallId"), textOrNull(data, "id"), UUID.randomUUID().toString());
                    String content = nonNull(extractToolResult(data, success), "");
                    String id = firstNonBlank(textOrNull(env, "id"), callId);

                    Map<String, Object> msg = new LinkedHashMap<>();
                    msg.put("id", id);
                    msg.put("role", "tool");
                    msg.put("content", content.isEmpty() ? List.of() : List.of(Map.of("type", "text", "text", content)));
                    msg.put("source", Map.of("kind", "tool", "callId", callId));
                    msg.put("toolCallId", callId);
                    msg.put("isError", !success);

                    Map<String, Object> payload = new LinkedHashMap<>();
                    payload.put("turn", turn);
                    payload.put("step", pendingStep);
                    payload.put("message", msg);
                    JsonNode errNode = data.get("error");
                    if (!success && errNode != null && errNode.isObject()) {
                        payload.put("error", Map.of(
                                "name", "ToolError",
                                "code", nonNull(textOrNull(errNode, "code"), "TOOL_FAILED"),
                                "reason", nonNull(textOrNull(errNode, "message"), "")
                        ));
                    }
                    drafts.add(new RuntimeModels.DshTrajectoryEvent(drafts.size(), time, "tool/result", payload));
                }
                case "session.idle" -> {
                    if (stepOpen) {
                        drafts.add(new RuntimeModels.DshTrajectoryEvent(drafts.size(), time, "step/end", Map.of("turn", turn, "step", step)));
                        stepOpen = false;
                    }
                    if (turnOpen) {
                        boolean aborted = data.path("aborted").asBoolean(false);
                        Object reason = aborted
                                ? Map.of("kind", "aborted", "reason", Map.of("kind", "user"))
                                : Map.of("kind", "completed");
                        drafts.add(new RuntimeModels.DshTrajectoryEvent(drafts.size(), time, "turn/end", Map.of("turn", turn, "reason", reason)));
                        turnOpen = false;
                    }
                }
                default -> {
                    // ignore
                }
            }
            lastTime = time;
        }
        return drafts;
    }

    // ---- helpers ----

    private static PendingAssistant ensurePendingAssistant(
            List<RuntimeModels.ChatMessage> messages,
            PendingAssistant pending,
            String turnId,
            long startedAt,
            String messageId
    ) {
        if (pending != null && (!pending.turnId.equals(turnId)
                || (messageId != null && pending.messageId != null && !pending.messageId.equals(messageId)))) {
            commitPendingAssistant(messages, pending);
            pending = null;
        }
        if (pending == null) {
            return new PendingAssistant(messageId, nonNull(turnId, ""), startedAt);
        }
        if (messageId != null && pending.messageId == null) {
            pending.messageId = messageId;
        }
        return pending;
    }

    private static PendingAssistant commitPendingAssistant(
            List<RuntimeModels.ChatMessage> messages,
            PendingAssistant pending
    ) {
        if (pending == null || (pending.text.isEmpty() && pending.reasoning.isEmpty())) {
            return null;
        }
        String id = pending.messageId != null
                ? pending.messageId
                : "partial-" + (pending.turnId.isEmpty() ? "turn" : pending.turnId);
        upsertMessage(messages, new RuntimeModels.ChatMessage(
                id,
                "assistant",
                pending.text.toString(),
                null,
                null,
                pending.reasoning.isEmpty() ? null : pending.reasoning.toString(),
                null,
                nonNull(pending.turnId, ""),
                pending.startedAt
        ));
        return null;
    }

    private static void upsertMessage(List<RuntimeModels.ChatMessage> messages, RuntimeModels.ChatMessage message) {
        for (int i = 0; i < messages.size(); i++) {
            if (messages.get(i).id().equals(message.id())) {
                messages.set(i, message);
                return;
            }
        }
        messages.add(message);
    }

    private static void upsertSubagentMessage(MutableSubagent subagent, RuntimeModels.SubagentMessage message) {
        for (int i = 0; i < subagent.messages.size(); i++) {
            if (subagent.messages.get(i).id().equals(message.id())) {
                subagent.messages.set(i, message);
                return;
            }
        }
        subagent.messages.add(message);
    }

    private static void upsertToolActivity(List<MutableToolActivity> list, MutableToolActivity activity) {
        for (int i = 0; i < list.size(); i++) {
            if (list.get(i).id.equals(activity.id)) {
                list.set(i, activity);
                return;
            }
        }
        list.add(activity);
    }

    private static MutableToolActivity findToolActivity(List<MutableToolActivity> list, String id) {
        for (MutableToolActivity act : list) {
            if (act.id.equals(id)) {
                return act;
            }
        }
        return null;
    }

    private static MutableSubagent findSubagent(List<MutableSubagent> subagents, String agentId, String toolCallId) {
        for (MutableSubagent s : subagents) {
            if ((agentId != null && agentId.equals(s.id)) || (toolCallId != null && toolCallId.equals(s.toolCallId))) {
                return s;
            }
        }
        return null;
    }

    private static void activateSubagent(MutableSubagent subagent) {
        if ("running".equals(subagent.status)) {
            return;
        }
        subagent.status = "running";
        subagent.idleSince = null;
        subagent.endedAt = null;
        subagent.durationMs = null;
        subagent.totalTokens = null;
        subagent.totalToolCalls = null;
        subagent.error = null;
    }

    private static MutableSubagent ensureSubagent(
            List<MutableSubagent> subagents,
            List<MutableToolActivity> rootActivities,
            String agentId,
            String toolCallId,
            String currentTurnId,
            long startedAt,
            JsonNode startData,
            ObjectMapper objectMapper
    ) {
        MutableSubagent existing = findSubagent(subagents, agentId, toolCallId);
        if (existing != null) {
            if (toolCallId != null) {
                existing.toolCallId = toolCallId;
            }
            if (startData != null) {
                if (textOrNull(startData, "agentName") != null) {
                    existing.agentName = textOrNull(startData, "agentName");
                }
                if (textOrNull(startData, "agentDisplayName") != null) {
                    existing.agentDisplayName = textOrNull(startData, "agentDisplayName");
                }
                if (textOrNull(startData, "agentDescription") != null) {
                    existing.agentDescription = textOrNull(startData, "agentDescription");
                }
                if (textOrNull(startData, "model") != null) {
                    existing.model = textOrNull(startData, "model");
                }
            }
            if (toolCallId != null) {
                enrichFromSpawningActivity(subagents, rootActivities, existing, toolCallId, objectMapper);
            }
            return existing;
        }

        String id = firstNonBlank(agentId, toolCallId, "subagent-" + UUID.randomUUID());
        String resolvedToolCallId = toolCallId != null ? toolCallId : id;
        MutableSubagent created = new MutableSubagent();
        created.id = id;
        created.turnId = nonNull(currentTurnId, "");
        created.toolCallId = resolvedToolCallId;
        created.agentName = firstNonBlank(startData != null ? textOrNull(startData, "agentName") : null, "subagent");
        created.agentDisplayName = firstNonBlank(startData != null ? textOrNull(startData, "agentDisplayName") : null, "子代理");
        created.agentDescription = firstNonBlank(startData != null ? textOrNull(startData, "agentDescription") : null, "正在执行委派任务");
        created.model = startData != null ? textOrNull(startData, "model") : null;
        created.status = "running";
        created.startedAt = startedAt;
        enrichFromSpawningActivity(subagents, rootActivities, created, resolvedToolCallId, objectMapper);
        subagents.add(created);
        return created;
    }

    private static void enrichFromSpawningActivity(
            List<MutableSubagent> subagents,
            List<MutableToolActivity> rootActivities,
            MutableSubagent subagent,
            String toolCallId,
            ObjectMapper objectMapper
    ) {
        MutableToolActivity rootAct = findToolActivity(rootActivities, toolCallId);
        if (rootAct != null) {
            enrichSubagentFromTool(subagent, rootAct, null, objectMapper);
            return;
        }
        for (MutableSubagent candidate : subagents) {
            MutableToolActivity nested = findToolActivity(candidate.activities, toolCallId);
            if (nested != null) {
                enrichSubagentFromTool(subagent, nested, candidate.id, objectMapper);
                return;
            }
        }
    }

    private static void enrichSubagentFromTool(
            MutableSubagent subagent,
            MutableToolActivity activity,
            String parentAgentId,
            ObjectMapper objectMapper
    ) {
        if (subagent.parentAgentId == null && parentAgentId != null) {
            subagent.parentAgentId = parentAgentId;
        }
        if (activity.args == null || activity.args.isBlank()) {
            return;
        }
        try {
            JsonNode args = objectMapper.readTree(activity.args);
            if (!args.isObject()) {
                return;
            }
            if (subagent.prompt == null) {
                subagent.prompt = firstNonBlank(textOrNull(args, "prompt"), textOrNull(args, "task"), null);
            }
            String desc = firstNonBlank(textOrNull(args, "description"), textOrNull(args, "name"), null);
            if (desc != null) {
                subagent.taskDescription = desc;
            }
            String agentName = firstNonBlank(
                    textOrNull(args, "subagent_type"),
                    textOrNull(args, "agent_type"),
                    textOrNull(args, "agentType"),
                    null
            );
            if (agentName != null && "subagent".equals(subagent.agentName)) {
                subagent.agentName = agentName;
            }
        } catch (Exception ignored) {
            // ignore non-JSON tool args
        }
    }

    private static MutableSubagentLive ensurePendingSubagentMessage(MutableSubagent subagent, long startedAt, String messageId) {
        if (subagent.live != null && messageId != null && subagent.live.messageId != null
                && !subagent.live.messageId.equals(messageId)) {
            commitPendingSubagentMessage(subagent);
        }
        if (subagent.live == null) {
            subagent.live = new MutableSubagentLive(messageId, startedAt);
        } else if (messageId != null && subagent.live.messageId == null) {
            subagent.live.messageId = messageId;
        }
        return subagent.live;
    }

    private static void commitPendingSubagentMessage(MutableSubagent subagent) {
        MutableSubagentLive live = subagent.live;
        subagent.live = null;
        if (live == null || (live.text.isEmpty() && live.reasoning.isEmpty())) {
            return;
        }
        String id = live.messageId != null ? live.messageId : "partial-" + subagent.id + "-" + subagent.messages.size();
        upsertSubagentMessage(subagent, new RuntimeModels.SubagentMessage(
                id,
                "assistant",
                live.text.toString(),
                live.reasoning.isEmpty() ? null : live.reasoning.toString(),
                live.startedAt
        ));
    }

    private static void captureDelegatedToolResult(
            List<MutableSubagent> subagents,
            MutableToolActivity activity,
            long createdAt
    ) {
        MutableSubagent subagent = findSubagent(subagents, null, activity.id);
        if (subagent == null || !"complete".equals(subagent.status) || !"complete".equals(activity.status)
                || activity.result == null || activity.result.isEmpty()
                || !subagent.messages.isEmpty() || subagent.live != null) {
            return;
        }
        upsertSubagentMessage(subagent, new RuntimeModels.SubagentMessage(
                "result-" + activity.id,
                "assistant",
                activity.result,
                null,
                createdAt
        ));
    }

    private static boolean isInternalUserMessage(JsonNode data, String content) {
        String source = textOrNull(data, "source");
        if (source != null) {
            String normalized = source.trim().toLowerCase(Locale.ROOT);
            if ("jit-instruction".equals(normalized)
                    || "skill".equals(normalized)
                    || normalized.startsWith("skill-")
                    || normalized.startsWith("skill:")) {
                return true;
            }
        }
        return content != null && content.stripLeading().startsWith("<skill-context");
    }

    private static String visibleUserMessageText(String content) {
        if (content == null || content.isEmpty()) {
            return "";
        }
        return MCP_APP_CONTEXT_PREFIX.matcher(content).replaceFirst("");
    }

    private static String readMessageContent(JsonNode data) {
        JsonNode content = data.get("content");
        if (content != null && content.isTextual()) {
            return content.asText();
        }
        JsonNode text = data.get("text");
        if (text != null && text.isTextual()) {
            return text.asText();
        }
        return "";
    }

    private static List<WorkspaceModels.MessageAttachment> readAttachments(JsonNode data, ObjectMapper objectMapper) {
        JsonNode node = data.get("attachments");
        if (node == null || !node.isArray() || node.isEmpty()) {
            return null;
        }
        try {
            List<WorkspaceModels.MessageAttachment> parsed = objectMapper.convertValue(
                    node, new TypeReference<List<WorkspaceModels.MessageAttachment>>() {}
            );
            List<WorkspaceModels.MessageAttachment> valid = new ArrayList<>();
            for (WorkspaceModels.MessageAttachment item : parsed) {
                if (item != null && item.id() != null && !item.id().isBlank()) {
                    valid.add(item);
                }
            }
            return valid.isEmpty() ? null : valid;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String activityName(JsonNode data) {
        String mcpTool = textOrNull(data, "mcpToolName");
        String toolName = firstNonBlank(mcpTool, textOrNull(data, "toolName"), "tool");
        String mcpServer = textOrNull(data, "mcpServerName");
        return (mcpServer != null && !mcpServer.isBlank()) ? (mcpServer + "/" + toolName) : toolName;
    }

    private static String readToolArgs(JsonNode data, ObjectMapper objectMapper) {
        JsonNode argsNode = data.get("arguments");
        if (argsNode == null || argsNode.isNull()) {
            argsNode = data.get("args");
        }
        if (argsNode == null || argsNode.isNull()) {
            return null;
        }
        if (argsNode.isTextual()) {
            return argsNode.asText();
        }
        try {
            return objectMapper.writeValueAsString(argsNode);
        } catch (Exception ex) {
            return argsNode.toString();
        }
    }

    private static boolean resolveToolSuccess(JsonNode data) {
        if (data.has("success") && data.get("success").isBoolean()) {
            return data.get("success").asBoolean();
        }
        String status = textOrNull(data, "status");
        if (status != null) {
            return !"error".equalsIgnoreCase(status);
        }
        return true;
    }

    private static String extractToolResult(JsonNode data, boolean success) {
        String value = null;
        JsonNode resultNode = data.get("result");
        String resultContent = null;
        if (resultNode != null && !resultNode.isNull()) {
            if (resultNode.isTextual()) {
                resultContent = resultNode.asText();
            } else if (resultNode.isObject()) {
                resultContent = firstNonBlank(
                        textOrNull(resultNode, "detailedContent"),
                        textOrNull(resultNode, "content"),
                        null
                );
            }
        }
        if (success) {
            value = resultContent;
        } else {
            JsonNode errNode = data.get("error");
            String errMsg = errNode != null && errNode.isObject()
                    ? textOrNull(errNode, "message")
                    : (errNode != null && errNode.isTextual() ? errNode.asText() : null);
            value = firstNonBlank(errMsg, resultContent, "工具执行失败");
        }
        if (value == null || value.isEmpty()) {
            return null;
        }
        return value.length() > MAX_TOOL_RESULT_CHARS ? value.substring(0, MAX_TOOL_RESULT_CHARS) : value;
    }

    private static void enrichActivityArtifacts(MutableToolActivity act, JsonNode data, ObjectMapper objectMapper) {
        if (data.has("htmlRender") && data.get("htmlRender").isObject()) {
            RuntimeModels.HtmlRenderReference direct = readHtmlRenderReference(data.get("htmlRender"));
            if (direct != null) {
                act.htmlRender = direct;
            }
        }
        if (data.has("mcpApp") && data.get("mcpApp").isObject()) {
            RuntimeModels.McpAppReference direct = readMcpAppReference(data.get("mcpApp"));
            if (direct != null) {
                act.mcpApp = direct;
            }
        }
        if (!"complete".equals(act.status) || act.result == null || act.result.isEmpty()) {
            return;
        }
        if (act.htmlRender == null && isHtmlRenderToolName(act.toolName)) {
            JsonNode parsed = tryParseJson(act.result, objectMapper);
            act.htmlRender = readHtmlRenderFromEnvelope(parsed, objectMapper);
        }
        if (act.mcpApp == null) {
            JsonNode parsed = tryParseJson(act.result, objectMapper);
            if (parsed != null && parsed.isObject()) {
                act.mcpApp = readMcpAppReference(parsed.get("ccaMcpApp"));
            }
        }
    }

    public static RuntimeModels.HtmlRenderReference extractHtmlRenderFromToolOutput(
            String toolName,
            String result,
            ObjectMapper objectMapper
    ) {
        if (result == null || result.isEmpty() || !isHtmlRenderToolName(toolName)) {
            return null;
        }
        JsonNode parsed = tryParseJson(result, objectMapper);
        return readHtmlRenderFromEnvelope(parsed, objectMapper);
    }

    public static boolean isHtmlRenderToolName(String toolName) {
        if (toolName == null) {
            return false;
        }
        String normalized = toolName.trim().toLowerCase(Locale.ROOT);
        return "html_render".equals(normalized)
                || "cca_ui/html_render".equals(normalized)
                || "cca_ui.html_render".equals(normalized)
                || "mcp__cca_ui__html_render".equals(normalized);
    }

    private static RuntimeModels.HtmlRenderReference readHtmlRenderFromEnvelope(JsonNode node, ObjectMapper objectMapper) {
        if (node == null || !node.isObject()) {
            return null;
        }
        RuntimeModels.HtmlRenderReference direct = readHtmlRenderReference(node.get("htmlRender"));
        if (direct != null) {
            return direct;
        }
        if (node.has("result") && node.get("result").isObject()) {
            RuntimeModels.HtmlRenderReference nested = readHtmlRenderFromEnvelope(node.get("result"), objectMapper);
            if (nested != null) {
                return nested;
            }
        }
        JsonNode content = node.get("content");
        if (content != null && content.isArray()) {
            for (JsonNode block : content) {
                if (block != null && block.isObject() && block.has("text") && block.get("text").isTextual()) {
                    JsonNode parsed = tryParseJson(block.get("text").asText(), objectMapper);
                    RuntimeModels.HtmlRenderReference found = readHtmlRenderFromEnvelope(parsed, objectMapper);
                    if (found != null) {
                        return found;
                    }
                }
            }
        }
        return null;
    }

    private static RuntimeModels.HtmlRenderReference readHtmlRenderReference(JsonNode node) {
        if (node == null || !node.isObject()) {
            return null;
        }
        String id = firstNonBlank(textOrNull(node, "id"), textOrNull(node, "attachmentId"), null);
        String title = textOrNull(node, "title");
        JsonNode heightNode = node.get("height");
        if (id == null || !RENDER_ID_PATTERN.matcher(id).matches()
                || title == null || heightNode == null || !heightNode.isNumber()) {
            return null;
        }
        String trimmedTitle = title.trim();
        if (trimmedTitle.length() > HTML_RENDER_MAX_TITLE_LENGTH) {
            trimmedTitle = trimmedTitle.substring(0, HTML_RENDER_MAX_TITLE_LENGTH);
        }
        if (trimmedTitle.isEmpty()) {
            trimmedTitle = "可视化页面";
        }
        int height = clampHtmlRenderHeight(heightNode.asDouble());
        List<List<Integer>> heights = readMeasuredHeights(node.get("heights"));
        return new RuntimeModels.HtmlRenderReference(id, trimmedTitle, height, heights);
    }

    private static int clampHtmlRenderHeight(double height) {
        if (!Double.isFinite(height)) {
            return 320;
        }
        int rounded = (int) Math.round(height);
        return Math.min(HTML_RENDER_MAX_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, rounded));
    }

    private static List<List<Integer>> readMeasuredHeights(JsonNode node) {
        if (node == null || !node.isArray() || node.isEmpty() || node.size() > MAX_MEASURED_HEIGHTS) {
            return null;
        }
        List<List<Integer>> out = new ArrayList<>();
        for (JsonNode entry : node) {
            if (!entry.isArray() || entry.size() != 2 || !entry.get(0).isIntegralNumber() || !entry.get(1).isNumber()) {
                return null;
            }
            int w = entry.get(0).asInt();
            double h = entry.get(1).asDouble();
            if (w < 1 || w > 10_000 || !Double.isFinite(h)) {
                return null;
            }
            out.add(List.of(w, clampHtmlRenderHeight(h)));
        }
        out.sort(Comparator.comparingInt(pair -> pair.get(0)));
        return out;
    }

    private static RuntimeModels.McpAppReference readMcpAppReference(JsonNode node) {
        if (node == null || !node.isObject()) {
            return null;
        }
        String id = firstNonBlank(textOrNull(node, "id"), textOrNull(node, "attachmentId"), null);
        String server = textOrNull(node, "server");
        String tool = textOrNull(node, "tool");
        String resourceUri = textOrNull(node, "resourceUri");
        if (id == null || !RENDER_ID_PATTERN.matcher(id).matches()
                || server == null || server.isBlank() || server.length() > 256
                || tool == null || tool.isBlank() || tool.length() > 256
                || resourceUri == null || resourceUri.length() > 4096 || !resourceUri.startsWith("ui://")) {
            return null;
        }
        Map<String, Object> csp = readMcpAppCsp(node.get("csp"));
        Map<String, Object> permissions = readMcpAppPermissions(node.get("permissions"));
        Boolean prefersBorder = node.has("prefersBorder") && node.get("prefersBorder").isBoolean()
                ? node.get("prefersBorder").asBoolean() : null;
        return new RuntimeModels.McpAppReference(id, server, tool, resourceUri, csp, permissions, prefersBorder);
    }

    private static Map<String, Object> readMcpAppCsp(JsonNode node) {
        if (node == null || !node.isObject()) {
            return null;
        }
        Map<String, Object> csp = new LinkedHashMap<>();
        for (String key : List.of("connectDomains", "resourceDomains", "frameDomains", "baseUriDomains")) {
            JsonNode arr = node.get(key);
            if (arr != null && arr.isArray()) {
                List<String> valid = new ArrayList<>();
                for (JsonNode item : arr) {
                    if (item.isTextual()) {
                        String d = item.asText();
                        if (d.length() <= 256 && DOMAIN_PATTERN.matcher(d).matches()) {
                            valid.add(d);
                            if (valid.size() >= 32) {
                                break;
                            }
                        }
                    }
                }
                if (!valid.isEmpty()) {
                    csp.put(key, valid);
                }
            }
        }
        return csp.isEmpty() ? null : csp;
    }

    private static Map<String, Object> readMcpAppPermissions(JsonNode node) {
        if (node == null || !node.isObject()) {
            return null;
        }
        Map<String, Object> perms = new LinkedHashMap<>();
        for (String key : List.of("camera", "microphone", "geolocation", "clipboardWrite")) {
            JsonNode val = node.get(key);
            if (val != null && val.isObject()) {
                perms.put(key, Map.of());
            }
        }
        return perms.isEmpty() ? null : perms;
    }

    private static JsonNode tryParseJson(String raw, ObjectMapper objectMapper) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        try {
            return objectMapper.readTree(raw);
        } catch (Exception ignored) {
            return null;
        }
    }

    private static long parseTimestamp(JsonNode env, JsonNode data) {
        String tsStr = textOrNull(env, "timestamp");
        if (tsStr != null && !tsStr.isBlank()) {
            try {
                return Instant.parse(tsStr).toEpochMilli();
            } catch (Exception ignored) {
                try {
                    return OffsetDateTime.parse(tsStr).toInstant().toEpochMilli();
                } catch (Exception ignored2) {
                    try {
                        return Long.parseLong(tsStr);
                    } catch (Exception ignored3) {
                        // fallback
                    }
                }
            }
        }
        if (data.has("createdAt") && data.get("createdAt").isNumber()) {
            return data.get("createdAt").asLong();
        }
        if (data.has("startedAt") && data.get("startedAt").isNumber()) {
            return data.get("startedAt").asLong();
        }
        return System.currentTimeMillis();
    }

    private static String textOrNull(JsonNode node, String field) {
        if (node == null) {
            return null;
        }
        JsonNode child = node.get(field);
        return child != null && child.isTextual() ? child.asText() : null;
    }

    private static Long longOrNull(JsonNode node, String field) {
        if (node == null) {
            return null;
        }
        JsonNode child = node.get(field);
        return child != null && child.isNumber() ? child.asLong() : null;
    }

    private static Integer intOrNull(JsonNode node, String field) {
        if (node == null) {
            return null;
        }
        JsonNode child = node.get(field);
        return child != null && child.isNumber() ? child.asInt() : null;
    }

    private static String nonNull(String value, String fallback) {
        return value != null ? value : fallback;
    }

    private static String firstNonNull(String a, String b, String fallback) {
        if (a != null) {
            return a;
        }
        if (b != null) {
            return b;
        }
        return fallback;
    }

    private static String firstNonBlank(String... values) {
        for (int i = 0; i < values.length - 1; i++) {
            if (values[i] != null && !values[i].isBlank()) {
                return values[i];
            }
        }
        return values.length > 0 ? values[values.length - 1] : null;
    }
}
