package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.persistence.entity.BotConversationEntity;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Mem0 风格的记忆提炼与冲突消解管道（Extract → Recall → ADD/UPDATE/INVALIDATE/NOOP）
 * 以及 48 小时过期消息的 L3 情节归档压缩调度器。
 */
@Service
public class BotMemoryConsolidationService {

    private static final Logger log = LoggerFactory.getLogger(BotMemoryConsolidationService.class);

    private static final int MAX_TRANSCRIPT_CHARS = 18_000;
    private static final int SINGLE_PASS_ACTIVE_LIMIT = 60;
    private static final DateTimeFormatter TS_FMT =
            DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm").withZone(BotLlmService.resolveAppZone());
    private static final DateTimeFormatter SHORT_DATE_FMT =
            DateTimeFormatter.ofPattern("MM-dd").withZone(BotLlmService.resolveAppZone());

    private final BotStoreService botStore;
    private final BotMemoryService memoryService;
    private final BotMem0Service mem0Service;
    private final BotLlmService botLlm;
    private final ObjectMapper objectMapper;

    private final ConcurrentHashMap<String, Object> userLocks = new ConcurrentHashMap<>();
    private final ExecutorService asyncExecutor = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "bot-memory-consolidator");
        t.setDaemon(true);
        return t;
    });

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ConsolidationResult(
            int processedMessages,
            int added,
            int updated,
            int invalidated,
            int noop,
            String error
    ) {
        public static ConsolidationResult empty() {
            return new ConsolidationResult(0, 0, 0, 0, 0, null);
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record CompactionResult(
            int compactedCount,
            BotMemoryService.BotMemoryEpisodeDto episode,
            ConsolidationResult consolidation,
            boolean usedFallback
    ) {
    }

    public BotMemoryConsolidationService(
            BotStoreService botStore,
            BotMemoryService memoryService,
            BotMem0Service mem0Service,
            BotLlmService botLlm,
            ObjectMapper objectMapper
    ) {
        this.botStore = botStore;
        this.memoryService = memoryService;
        this.mem0Service = mem0Service;
        this.botLlm = botLlm;
        this.objectMapper = objectMapper;
    }

    @PreDestroy
    void shutdown() {
        asyncExecutor.shutdownNow();
    }

    /**
     * 对话结束后异步触发增量记忆提炼（零阻塞主回复流，不处理 Cron 推送消息）。
     */
    public void scheduleAsyncConsolidation(String userId) {
        BotConversationEntity conv = botStore.getOrCreateConversation(userId);
        if (!conv.isAutoExtract()) {
            return;
        }
        asyncExecutor.submit(() -> {
            try {
                consolidateRecentMessages(userId, false);
            } catch (Exception ex) {
                log.debug("[cca-bot-memory] async consolidation skipped for {}: {}", userId, ex.getMessage());
            }
        });
    }

    /**
     * 提炼并消解尚未处理的新增对话消息（基于 lastExtractedMsgAt 水位线）。
     */
    public ConsolidationResult consolidateRecentMessages(String userId, boolean manualTrigger) {
        Object lock = userLocks.computeIfAbsent(userId, k -> new Object());
        synchronized (lock) {
            BotConversationEntity conv = botStore.getOrCreateConversation(userId);
            if (!manualTrigger && !conv.isAutoExtract()) {
                return ConsolidationResult.empty();
            }
            long watermark = conv.getLastExtractedMsgAt() != null ? conv.getLastExtractedMsgAt() : 0L;
            List<BotStoreService.BotMessageDto> pending = botStore.listMessagesAfter(userId, watermark);
            List<BotStoreService.BotMessageDto> chatOnly = pending.stream()
                    .filter(m -> !BotLlmService.isCronMessage(m))
                    .filter(m -> !BotLlmService.isErrorMessage(m))
                    .filter(m -> m.content() != null && !m.content().isBlank())
                    .toList();
            if (chatOnly.isEmpty()) {
                if (!pending.isEmpty()) {
                    long maxTs = pending.get(pending.size() - 1).createdAt();
                    botStore.updateLastExtractedMsgAt(userId, maxTs);
                }
                return ConsolidationResult.empty();
            }
            // 自动触发时至少有 1 轮完整对话（用户+助手 >= 2 条）才执行，避免冗余调用
            if (!manualTrigger && chatOnly.size() < 2) {
                return ConsolidationResult.empty();
            }

            ConsolidationResult res = consolidateMessagesInternal(userId, conv, chatOnly, "extracted");
            if (res.error() == null) {
                long maxTs = pending.get(pending.size() - 1).createdAt();
                botStore.updateLastExtractedMsgAt(userId, maxTs);
            }
            return res;
        }
    }

    /**
     * 定时清扫所有用户的 48 小时过期消息，将其归档为 L3 Episode 并补做 L2 记忆提炼。
     */
    @Scheduled(fixedDelay = 30 * 60 * 1000L, initialDelay = 60 * 1000L)
    public void sweepExpiredConversations() {
        long now = System.currentTimeMillis();
        long cutoff = now - BotStoreService.BOT_MESSAGE_RETENTION_MS;
        List<String> users = botStore.listUsersWithExpiredMessages(cutoff);
        for (String userId : users) {
            try {
                compactExpiredMessages(userId, now, BotStoreService.BOT_MESSAGE_RETENTION_MS);
            } catch (Exception ex) {
                log.warn("[cca-bot-memory] 48h compaction failed for {}: {}", userId, ex.getMessage());
            }
        }
    }

    public CompactionResult compactExpiredMessages(String userId) {
        return compactExpiredMessages(userId, System.currentTimeMillis(), BotStoreService.BOT_MESSAGE_RETENTION_MS);
    }

    public CompactionResult compactExpiredMessages(String userId, long nowMs, long retentionMs) {
        Object lock = userLocks.computeIfAbsent(userId, k -> new Object());
        synchronized (lock) {
            long cutoff = nowMs - retentionMs;
            List<BotStoreService.BotMessageDto> expired = botStore.listExpiredMessages(userId, cutoff);
            if (expired.isEmpty()) {
                return new CompactionResult(0, null, ConsolidationResult.empty(), false);
            }

            BotConversationEntity conv = botStore.getOrCreateConversation(userId);
            long watermark = conv.getLastExtractedMsgAt() != null ? conv.getLastExtractedMsgAt() : 0L;

            List<BotStoreService.BotMessageDto> nonCron = expired.stream()
                    .filter(m -> !BotLlmService.isCronMessage(m))
                    .filter(m -> !BotLlmService.isErrorMessage(m))
                    .toList();
            List<BotStoreService.BotMessageDto> unextracted = nonCron.stream()
                    .filter(m -> m.createdAt() > watermark)
                    .toList();

            ConsolidationResult consolidation = ConsolidationResult.empty();
            if (!unextracted.isEmpty() && conv.isAutoExtract()) {
                consolidation = consolidateMessagesInternal(userId, conv, unextracted, "compaction");
            }

            BotMemoryService.BotMemoryEpisodeDto episode = null;
            boolean usedFallback = false;
            if (!nonCron.isEmpty()) {
                EpisodeDraft draft = buildEpisodeDraft(conv, nonCron);
                usedFallback = draft.usedFallback();
                Set<String> relatedProjects = new LinkedHashSet<>();
                Set<String> relatedThreads = new LinkedHashSet<>();
                extractTaskLinks(nonCron, relatedProjects, relatedThreads);

                long periodStart = nonCron.get(0).createdAt();
                long periodEnd = nonCron.get(nonCron.size() - 1).createdAt();
                episode = memoryService.createEpisode(
                        userId,
                        new BotMemoryService.CreateEpisodeInput(
                                periodStart,
                                periodEnd,
                                draft.title(),
                                draft.summary(),
                                nonCron.size(),
                                List.copyOf(relatedProjects),
                                List.copyOf(relatedThreads)
                        )
                );
            }

            long lastExpiredTs = expired.get(expired.size() - 1).createdAt();
            botStore.commitCompaction(userId, expired.size(), lastExpiredTs, nowMs);
            botStore.updateLastExtractedMsgAt(userId, lastExpiredTs);
            memoryService.publishMemoryUpdated(userId);

            return new CompactionResult(expired.size(), episode, consolidation, usedFallback);
        }
    }

    // --- Core Mem0-style Extract -> Recall -> Reconcile pipeline ---

    private ConsolidationResult consolidateMessagesInternal(
            String userId,
            BotConversationEntity conv,
            List<BotStoreService.BotMessageDto> messages,
            String sourceTag
    ) {
        // 启用 Mem0 时优先交由 Mem0 语义提炼与冲突消解管道处理；失败时自动回退本地四级记忆提炼
        if (mem0Service.isActive()) {
            List<Map<String, String>> mem0Messages = new ArrayList<>();
            for (BotStoreService.BotMessageDto m : messages) {
                if (m.content() == null || m.content().isBlank()) {
                    continue;
                }
                String role = "assistant".equalsIgnoreCase(m.role()) ? "assistant" : "user";
                String content = m.content().trim();
                if (content.length() > 4000) {
                    content = content.substring(0, 4000) + "…";
                }
                mem0Messages.add(Map.of("role", role, "content", content));
            }
            if (!mem0Messages.isEmpty()) {
                BotMem0Service.Mem0AddResult mem0Res = mem0Service.addConversationMessages(
                        userId,
                        mem0Messages,
                        Map.of("source", sourceTag)
                );
                if (mem0Res.ok()) {
                    memoryService.publishMemoryUpdated(userId);
                    return new ConsolidationResult(
                            messages.size(),
                            mem0Res.addedCount(),
                            mem0Res.updatedCount(),
                            mem0Res.deletedCount(),
                            0,
                            null
                    );
                }
                log.warn("[cca-bot-memory] Mem0 consolidation failed for {}, falling back to local LLM pipeline: {}",
                        userId, mem0Res.error());
            }
        }

        BotStoreService.BotModelSelection savedSel = conv.getModelProviderId() != null && conv.getModelId() != null
                ? new BotStoreService.BotModelSelection(conv.getModelProviderId(), conv.getModelId())
                : null;
        BotLlmService.ResolvedTarget target = botLlm.resolveTarget(null, savedSel);
        if (target == null) {
            return new ConsolidationResult(messages.size(), 0, 0, 0, 0, "未配置可用模型");
        }

        String transcript = formatTranscript(messages);
        List<BotMemoryService.BotMemoryDto> activeMemories = memoryService.listMemories(
                userId, null, "active", null, null, false
        );

        try {
            List<BotMemoryService.BotMemoryDto> relevantExisting;
            String candidateFactsBlock;

            if (activeMemories.size() <= SINGLE_PASS_ACTIVE_LIMIT) {
                // 自适应单阶段优化：活跃记忆 <= 60 条时一次 LLM 调用同时完成抽取与冲突消解
                relevantExisting = activeMemories;
                candidateFactsBlock = null;
            } else {
                // 两阶段（标准 Mem0 管道）：先抽候选事实 -> 按候选事实召回 Top-K 历史记忆 -> 冲突消解
                List<String> candidates = extractCandidateFacts(target, transcript);
                if (candidates.isEmpty()) {
                    return new ConsolidationResult(messages.size(), 0, 0, 0, 1, null);
                }
                Map<String, BotMemoryService.BotMemoryDto> recalled = new LinkedHashMap<>();
                for (String fact : candidates) {
                    for (BotMemoryService.ScoredMemory s : memoryService.searchMemories(userId, fact, null, null, 6, false)) {
                        recalled.putIfAbsent(s.memory().id(), s.memory());
                        if (recalled.size() >= 35) {
                            break;
                        }
                    }
                    if (recalled.size() >= 35) {
                        break;
                    }
                }
                relevantExisting = new ArrayList<>(recalled.values());
                candidateFactsBlock = String.join("\n", candidates.stream().map(c -> "- " + c).toList());
            }

            JsonNode actionsNode = runReconciliationLlm(target, transcript, candidateFactsBlock, relevantExisting);
            return applyReconciliationActions(userId, actionsNode, activeMemories, sourceTag, messages.size());
        } catch (Exception ex) {
            log.warn("[cca-bot-memory] consolidation failed for {}: {}", userId, ex.getMessage());
            return new ConsolidationResult(messages.size(), 0, 0, 0, 0, ex.getMessage());
        }
    }

    private List<String> extractCandidateFacts(BotLlmService.ResolvedTarget target, String transcript) throws Exception {
        String systemPrompt = String.join("\n",
                "你是个人助手的记忆事实抽取器。请从下面对话中抽取对未来对话有长期价值的原子事实（用户身份、沟通/技术偏好、项目约定、长期事项、稳定事实）。",
                "规则：",
                "1. 忽略寒暄、一次性问答、临时报错日志、新闻摘要和无长期价值的内容。",
                "2. 每条事实必须独立完整、简洁（100字以内），不要编造。",
                "3. 严格输出 JSON 对象：{\"facts\": [\"事实1\", \"事实2\"]}；如果没有值得记住的内容，输出 {\"facts\": []}。"
        );
        String raw = botLlm.completeText(target, systemPrompt, "【新增对话】\n" + transcript, 800, 0.1);
        JsonNode root = parseJsonLenient(raw);
        List<String> facts = new ArrayList<>();
        JsonNode arr = root.isArray() ? root : root.path("facts");
        if (arr.isArray()) {
            for (JsonNode n : arr) {
                String text = n.isTextual() ? n.asText("").trim() : n.path("content").asText("").trim();
                if (!text.isEmpty()) {
                    facts.add(text);
                }
            }
        }
        return facts;
    }

    private JsonNode runReconciliationLlm(
            BotLlmService.ResolvedTarget target,
            String transcript,
            String candidateFactsBlock,
            List<BotMemoryService.BotMemoryDto> existingMemories
    ) throws Exception {
        StringBuilder existingBlock = new StringBuilder();
        if (existingMemories.isEmpty()) {
            existingBlock.append("（无）");
        } else {
            for (BotMemoryService.BotMemoryDto m : existingMemories) {
                existingBlock.append(BotMemoryService.formatMemoryLine(m)).append("\n");
            }
        }

        String systemPrompt = String.join("\n",
                "你是个人助手的长期记忆管理器（采用 Mem0 冲突消解协议）。请对比「已有长期记忆」和「新增对话」，决策需要对长期记忆执行的原子操作。",
                "支持的操作 action：",
                "- ADD：新增一条有持久价值的原子记忆（仅当已有记忆中没有覆盖该信息时）。",
                "- UPDATE：当新增对话修正、补充或改变了某条已有记忆时，指定 targetId 并输出合并/更新后的完整 content。",
                "- INVALIDATE：当某条已有记忆已明确过时、完成或用户要求遗忘时，指定 targetId。",
                "- NOOP：信息已存在或无长期价值，无需改动。",
                "分类 category 只能是：profile | preference | project | fact | task。",
                "严格过滤：忽略寒暄、一次性查询、临时代码报错、普通闲聊；宁缺毋滥，没有值得沉淀的内容就返回空数组。",
                "严格输出 JSON（不要输出其他解释文本）：",
                "{\"actions\":[{\"action\":\"ADD|UPDATE|INVALIDATE|NOOP\",\"targetId\":\"仅UPDATE/INVALIDATE必填\",\"category\":\"preference\",\"content\":\"精炼陈述\",\"tags\":[\"标签\"],\"importance\":3,\"pinned\":false,\"expiresDate\":\"可选YYYY-MM-DD\"}]}"
        );

        StringBuilder userPrompt = new StringBuilder();
        userPrompt.append("【已有长期记忆】\n").append(existingBlock).append("\n");
        if (candidateFactsBlock != null && !candidateFactsBlock.isBlank()) {
            userPrompt.append("【初步抽取的候选事实】\n").append(candidateFactsBlock).append("\n\n");
        }
        userPrompt.append("【新增对话】\n").append(transcript);

        String raw = botLlm.completeText(target, systemPrompt, userPrompt.toString(), 1200, 0.1);
        JsonNode root = parseJsonLenient(raw);
        return root.isArray() ? root : root.path("actions");
    }

    private ConsolidationResult applyReconciliationActions(
            String userId,
            JsonNode actionsNode,
            List<BotMemoryService.BotMemoryDto> existingMemories,
            String sourceTag,
            int processedMessages
    ) {
        if (actionsNode == null || !actionsNode.isArray()) {
            return new ConsolidationResult(processedMessages, 0, 0, 0, 0, null);
        }
        Set<String> existingNormalized = new LinkedHashSet<>();
        Set<String> validIds = new LinkedHashSet<>();
        for (BotMemoryService.BotMemoryDto m : existingMemories) {
            existingNormalized.add(normalizeForDedup(m.content()));
            validIds.add(m.id());
        }

        int added = 0;
        int updated = 0;
        int invalidated = 0;
        int noop = 0;

        for (JsonNode item : actionsNode) {
            String action = item.path("action").asText("NOOP").trim().toUpperCase(Locale.ROOT);
            String targetId = item.path("targetId").asText("").trim();
            String content = item.path("content").asText("").trim();
            String category = item.path("category").asText("fact").trim();
            String projectId = item.path("projectId").asText("").trim();
            List<String> tags = parseStringArray(item.path("tags"));
            Integer importance = item.has("importance") && item.get("importance").isInt()
                    ? item.get("importance").asInt()
                    : 3;
            Boolean pinned = item.has("pinned") && item.get("pinned").isBoolean()
                    ? item.get("pinned").asBoolean()
                    : false;
            Long expiresAt = BotToolService.parseExpirationDate(item.path("expiresDate").asText(null));

            switch (action) {
                case "ADD" -> {
                    if (content.isEmpty()) {
                        noop++;
                        continue;
                    }
                    String dedupKey = normalizeForDedup(content);
                    if (existingNormalized.contains(dedupKey)) {
                        noop++;
                        continue;
                    }
                    memoryService.createMemory(
                            userId,
                            new BotMemoryService.CreateMemoryInput(
                                    content, category, projectId.isEmpty() ? null : projectId,
                                    tags, sourceTag, importance, pinned, expiresAt
                            )
                    );
                    existingNormalized.add(dedupKey);
                    added++;
                }
                case "UPDATE" -> {
                    if (content.isEmpty() || targetId.isEmpty() || !validIds.contains(targetId)) {
                        if (!content.isEmpty() && !existingNormalized.contains(normalizeForDedup(content))) {
                            memoryService.createMemory(
                                    userId,
                                    new BotMemoryService.CreateMemoryInput(
                                            content, category, projectId.isEmpty() ? null : projectId,
                                            tags, sourceTag, importance, pinned, expiresAt
                                    )
                            );
                            existingNormalized.add(normalizeForDedup(content));
                            added++;
                        } else {
                            noop++;
                        }
                        continue;
                    }
                    memoryService.supersedeMemory(
                            userId,
                            targetId,
                            new BotMemoryService.CreateMemoryInput(
                                    content, category, projectId.isEmpty() ? null : projectId,
                                    tags, sourceTag, importance, pinned, expiresAt
                            )
                    );
                    existingNormalized.add(normalizeForDedup(content));
                    updated++;
                }
                case "INVALIDATE", "DELETE" -> {
                    if (!targetId.isEmpty() && validIds.contains(targetId) && memoryService.archiveMemory(userId, targetId)) {
                        invalidated++;
                    } else {
                        noop++;
                    }
                }
                default -> noop++;
            }
        }

        return new ConsolidationResult(processedMessages, added, updated, invalidated, noop, null);
    }

    // --- L3 Episode digest generation ---

    private record EpisodeDraft(String title, String summary, boolean usedFallback) {}

    private EpisodeDraft buildEpisodeDraft(BotConversationEntity conv, List<BotStoreService.BotMessageDto> messages) {
        BotStoreService.BotModelSelection savedSel = conv.getModelProviderId() != null && conv.getModelId() != null
                ? new BotStoreService.BotModelSelection(conv.getModelProviderId(), conv.getModelId())
                : null;
        BotLlmService.ResolvedTarget target = botLlm.resolveTarget(null, savedSel);
        if (target != null) {
            try {
                String systemPrompt = String.join("\n",
                        "你是个人助手的对话归档整理器。请把下面这批 48 小时前的历史对话压缩成一条结构化情节归档（Episode）。",
                        "要求：",
                        "1. title：简短概括核心主题（10~28字）。",
                        "2. summary：用精炼要点记录讨论背景、关键结论、决策与待跟进事项（400字以内），忽略寒暄。",
                        "3. 严格输出 JSON：{\"title\":\"...\",\"summary\":\"...\"}"
                );
                String raw = botLlm.completeText(target, systemPrompt, "【待归档对话】\n" + formatTranscript(messages), 900, 0.2);
                JsonNode parsed = parseJsonLenient(raw);
                String title = parsed.path("title").asText("").trim();
                String summary = parsed.path("summary").asText("").trim();
                if (!title.isEmpty() && !summary.isEmpty()) {
                    return new EpisodeDraft(title, summary, false);
                }
            } catch (Exception ex) {
                log.warn("[cca-bot-memory] episode LLM summary failed, falling back: {}", ex.getMessage());
            }
        }
        return buildFallbackEpisode(messages);
    }

    private static EpisodeDraft buildFallbackEpisode(List<BotStoreService.BotMessageDto> messages) {
        long start = messages.get(0).createdAt();
        long end = messages.get(messages.size() - 1).createdAt();
        String title = "历史对话归档（" + SHORT_DATE_FMT.format(Instant.ofEpochMilli(start))
                + "~" + SHORT_DATE_FMT.format(Instant.ofEpochMilli(end)) + "）";
        StringBuilder sb = new StringBuilder();
        int count = 0;
        for (BotStoreService.BotMessageDto m : messages) {
            String clean = m.content() == null ? "" : m.content().replaceAll("\\s+", " ").trim();
            if (clean.isEmpty()) {
                continue;
            }
            String speaker = "user".equals(m.role()) ? "用户" : "助手";
            String snippet = clean.length() > 140 ? clean.substring(0, 140) + "…" : clean;
            sb.append("- ").append(speaker).append(": ").append(snippet).append("\n");
            count++;
            if (count >= 12) {
                break;
            }
        }
        return new EpisodeDraft(title, sb.toString().trim(), true);
    }

    private static void extractTaskLinks(
            List<BotStoreService.BotMessageDto> messages,
            Set<String> projectsOut,
            Set<String> threadsOut
    ) {
        for (BotStoreService.BotMessageDto m : messages) {
            if (m.meta() instanceof JsonNode meta) {
                JsonNode tasks = meta.path("tasks");
                if (tasks.isArray()) {
                    for (JsonNode t : tasks) {
                        String pid = t.path("projectId").asText("").trim();
                        String tid = t.path("threadId").asText("").trim();
                        if (!pid.isEmpty()) {
                            projectsOut.add(pid);
                        }
                        if (!tid.isEmpty()) {
                            threadsOut.add(tid);
                        }
                    }
                }
            }
        }
    }

    private static String formatTranscript(List<BotStoreService.BotMessageDto> messages) {
        StringBuilder sb = new StringBuilder();
        for (BotStoreService.BotMessageDto m : messages) {
            String speaker = "user".equals(m.role()) ? "用户" : "助手";
            String body = m.content() == null ? "" : m.content().replaceAll("\\s+", " ").trim();
            if (body.length() > 800) {
                body = body.substring(0, 800) + "…";
            }
            sb.append("[").append(TS_FMT.format(Instant.ofEpochMilli(m.createdAt()))).append("] ")
                    .append(speaker).append(": ").append(body).append("\n");
        }
        String result = sb.toString().trim();
        if (result.length() > MAX_TRANSCRIPT_CHARS) {
            return result.substring(result.length() - MAX_TRANSCRIPT_CHARS);
        }
        return result;
    }

    private JsonNode parseJsonLenient(String raw) throws Exception {
        if (raw == null || raw.isBlank()) {
            return objectMapper.createObjectNode();
        }
        String trimmed = raw.trim();
        if (trimmed.startsWith("```")) {
            int firstNewline = trimmed.indexOf('\n');
            if (firstNewline > 0) {
                trimmed = trimmed.substring(firstNewline + 1);
            }
            int lastFence = trimmed.lastIndexOf("```");
            if (lastFence >= 0) {
                trimmed = trimmed.substring(0, lastFence).trim();
            }
        }
        int objStart = trimmed.indexOf('{');
        int arrStart = trimmed.indexOf('[');
        int start = -1;
        if (objStart >= 0 && arrStart >= 0) {
            start = Math.min(objStart, arrStart);
        } else if (objStart >= 0) {
            start = objStart;
        } else if (arrStart >= 0) {
            start = arrStart;
        }
        if (start > 0) {
            trimmed = trimmed.substring(start);
        }
        return objectMapper.readTree(trimmed);
    }

    private static List<String> parseStringArray(JsonNode node) {
        if (node == null || !node.isArray()) {
            return List.of();
        }
        List<String> list = new ArrayList<>();
        for (JsonNode n : node) {
            if (n.isTextual() && !n.asText().isBlank()) {
                list.add(n.asText().trim());
            }
        }
        return list;
    }

    private static String normalizeForDedup(String text) {
        if (text == null) {
            return "";
        }
        return text.toLowerCase(Locale.ROOT).replaceAll("[\\s\\p{Punct}，。、；：！？（）【】“”‘’]+", "");
    }
}
