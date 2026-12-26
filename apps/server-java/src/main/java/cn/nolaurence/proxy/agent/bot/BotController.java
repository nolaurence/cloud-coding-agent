package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.auth.AuthService;
import cn.nolaurence.proxy.agent.config.ApiException;
import cn.nolaurence.proxy.agent.persistence.entity.BotConversationEntity;
import cn.nolaurence.proxy.agent.protocol.model.AuthModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import jakarta.annotation.PreDestroy;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

@RestController
public class BotController {

    private static final int MAX_USER_MESSAGE_CHARS = 32_000;

    private final AuthService authService;
    private final BotStoreService botStore;
    private final BotLlmService botLlm;
    private final BotCronSchedulerService cronScheduler;
    private final BotMemoryService memoryService;
    private final BotMem0Service mem0Service;
    private final BotMemoryConsolidationService consolidationService;
    private final BotToolService toolService;

    private final Map<String, AtomicBoolean> inFlightCancels = new ConcurrentHashMap<>();
    private final ExecutorService streamExecutor = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "bot-sse-stream");
        t.setDaemon(true);
        return t;
    });
    private final ScheduledExecutorService heartbeatScheduler = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "bot-sse-heartbeat");
        t.setDaemon(true);
        return t;
    });

    public BotController(
            AuthService authService,
            BotStoreService botStore,
            BotLlmService botLlm,
            BotCronSchedulerService cronScheduler,
            BotMemoryService memoryService,
            BotMem0Service mem0Service,
            BotMemoryConsolidationService consolidationService,
            BotToolService toolService
    ) {
        this.authService = authService;
        this.botStore = botStore;
        this.botLlm = botLlm;
        this.cronScheduler = cronScheduler;
        this.memoryService = memoryService;
        this.mem0Service = mem0Service;
        this.consolidationService = consolidationService;
        this.toolService = toolService;
    }

    @PreDestroy
    void shutdown() {
        heartbeatScheduler.shutdownNow();
        streamExecutor.shutdownNow();
    }

    public record CronPayload(String name, String cronExpr, String prompt, Boolean enabled) {
    }

    public record MessagePayload(String content, BotStoreService.BotModelSelection model, Boolean steer) {
    }

    public record CreateMemoryPayload(
            String content,
            String category,
            String scopeProjectId,
            List<String> tags,
            Integer importance,
            Boolean pinned,
            String expiresDate
    ) {
    }

    public record UpdateMemoryPayload(
            String content,
            String category,
            String scopeProjectId,
            Boolean clearScopeProject,
            List<String> tags,
            Integer importance,
            Boolean pinned,
            String status,
            String expiresDate,
            Boolean clearExpiresAt
    ) {
    }

    public record MemorySettingsPayload(Boolean autoExtract) {
    }

    public record PersonaPayload(String preset, String customPrompt, Boolean multiBubble) {
    }

    @GetMapping("/api/bot/stream")
    public Map<String, Object> getStreamSnapshot(@RequestHeader(value = "Authorization", required = false) String auth) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        consolidationService.compactExpiredMessages(user.username());
        BotConversationEntity conv = botStore.getOrCreateConversation(user.username());
        List<BotStoreService.BotMessageDto> messages = botStore.listMessages(user.username());
        List<BotStoreService.BotCronJobDto> crons = botStore.listCrons(user.username());
        List<BotStoreService.BotModelOption> models = botLlm.listBotModels();
        BotMemoryService.BotMemoryStatsDto memoryStats = memoryService.getMemoryStats(user.username(), conv.isAutoExtract());

        BotStoreService.BotModelSelection saved = conv.getModelProviderId() != null && conv.getModelId() != null
                ? new BotStoreService.BotModelSelection(conv.getModelProviderId(), conv.getModelId())
                : null;
        BotLlmService.ResolvedTarget resolved = botLlm.resolveTarget(null, saved);

        Map<String, Object> snapshot = new LinkedHashMap<>();
        snapshot.put("summary", conv.getSummary());
        snapshot.put("compactedCount", conv.getCompactedCount());
        snapshot.put("lastCompactedAt", conv.getLastCompactedAt());
        snapshot.put("compactedUntilAt", conv.getCompactedUntilAt());
        snapshot.put("retentionHours", BotStoreService.BOT_MESSAGE_RETENTION_HOURS);
        if (resolved != null) {
            snapshot.put("model", new BotStoreService.BotModelSelection(resolved.provider().id(), resolved.modelId()));
        } else if (saved != null) {
            snapshot.put("model", saved);
        }
        snapshot.put("persona", botStore.getPersona(conv));
        snapshot.put("models", models);
        snapshot.put("messages", messages);
        snapshot.put("crons", crons);
        snapshot.put("memoryStats", memoryStats);
        return snapshot;
    }

    @GetMapping(value = "/api/bot/events", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public ResponseEntity<SseEmitter> liveEvents(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestParam(value = "token", required = false) String queryToken
    ) {
        String effectiveHeader = auth != null ? auth : (queryToken != null ? "Bearer " + queryToken : null);
        AuthModels.AuthUser user = authService.requireAuth(effectiveHeader);

        SseEmitter emitter = new SseEmitter(0L);
        sendSse(emitter, "connected", Map.of("ok", true));

        Runnable unsubscribe = botStore.subscribeLive(user.username(), event -> {
            String eventName = String.valueOf(event.getOrDefault("type", "message"));
            sendSse(emitter, eventName, event);
        });
        ScheduledFuture<?> ping = heartbeatScheduler.scheduleAtFixedRate(() -> {
            try {
                emitter.send(SseEmitter.event().comment("ping"));
            } catch (IOException ex) {
                emitter.complete();
            }
        }, 25, 25, TimeUnit.SECONDS);

        Runnable cleanup = () -> {
            ping.cancel(false);
            unsubscribe.run();
        };
        emitter.onCompletion(cleanup);
        emitter.onTimeout(cleanup);
        emitter.onError(ex -> cleanup.run());
        return sseResponse(emitter);
    }

    @PutMapping("/api/bot/model")
    public Map<String, Object> updateModel(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestBody(required = false) BotStoreService.BotModelSelection body
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        if (body == null || body.providerId() == null || body.providerId().isBlank()
                || body.modelId() == null || body.modelId().isBlank()) {
            throw ApiException.badRequest("模型参数无效");
        }
        boolean matched = botLlm.listBotModels().stream()
                .anyMatch(m -> m.providerId().equals(body.providerId().trim()) && m.modelId().equals(body.modelId().trim()));
        if (!matched) {
            throw ApiException.badRequest("所选模型不可用，请刷新页面后重试");
        }
        BotStoreService.BotModelSelection sel = new BotStoreService.BotModelSelection(body.providerId().trim(), body.modelId().trim());
        botStore.setModel(user.username(), sel);
        return Map.of("model", sel);
    }

    @PutMapping("/api/bot/persona")
    public Map<String, Object> updatePersona(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestBody(required = false) PersonaPayload body
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        if (body == null) {
            throw ApiException.badRequest("对话风格参数无效");
        }
        if (body.preset() != null && !BotPersonaSupport.isValidPreset(body.preset())) {
            throw ApiException.badRequest("不支持的对话风格预设");
        }
        if (body.customPrompt() != null && body.customPrompt().trim().length() > BotPersonaSupport.MAX_CUSTOM_PROMPT_CHARS) {
            throw ApiException.badRequest("自定义人设不能超过 " + BotPersonaSupport.MAX_CUSTOM_PROMPT_CHARS + " 个字符");
        }
        BotConversationEntity conv = botStore.getOrCreateConversation(user.username());
        BotPersonaSupport.BotPersonaConfig current = botStore.getPersona(conv);
        BotPersonaSupport.BotPersonaConfig next = BotPersonaSupport.normalize(
                body.preset() != null ? body.preset() : current.preset(),
                body.customPrompt() != null ? body.customPrompt() : current.customPrompt(),
                body.multiBubble() != null ? body.multiBubble() : current.multiBubble()
        );
        BotPersonaSupport.BotPersonaConfig saved = botStore.setPersona(user.username(), next);
        return Map.of("persona", saved);
    }

    // --- Multi-level Memory Management APIs ---

    @GetMapping("/api/bot/memories")
    public Map<String, Object> listMemories(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestParam(value = "category", required = false) String category,
            @RequestParam(value = "status", required = false, defaultValue = "active") String status,
            @RequestParam(value = "projectId", required = false) String projectId,
            @RequestParam(value = "q", required = false) String query,
            @RequestParam(value = "includeExpired", required = false, defaultValue = "false") boolean includeExpired
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        BotConversationEntity conv = botStore.getOrCreateConversation(user.username());
        String effectiveStatus = "all".equalsIgnoreCase(status) ? null : status;
        BotMemoryService.MemoriesWithMem0 view = memoryService.listMemoriesWithMem0(
                user.username(), category, effectiveStatus, projectId, query, includeExpired
        );
        List<BotMemoryService.BotMemoryEpisodeDto> episodes = (query != null && !query.isBlank())
                ? memoryService.searchEpisodes(user.username(), query, 20)
                : memoryService.listEpisodes(user.username());
        BotMemoryService.BotMemoryStatsDto stats = memoryService.getMemoryStats(
                user.username(), conv.isAutoExtract(), view.mem0Status()
        );

        Map<String, Object> res = new LinkedHashMap<>();
        res.put("memories", view.memories());
        res.put("archivedMemories", memoryService.listArchivedMemories(user.username(), 50));
        res.put("episodes", episodes);
        res.put("stats", stats);
        res.put("legacySummary", conv.getSummary());
        return res;
    }

    @PostMapping("/api/bot/memory/mem0/test")
    public BotMem0Service.Mem0TestResult testMem0Connection(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestBody(required = false) SettingsModels.Mem0Config body
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        if (body != null && !"admin".equalsIgnoreCase(user.role())) {
            throw ApiException.forbidden("仅管理员可测试自定义 Mem0 配置");
        }
        return mem0Service.testConnection(user.username(), body);
    }

    @PostMapping("/api/bot/memories")
    public Map<String, Object> createMemory(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestBody(required = false) CreateMemoryPayload body
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        if (body == null || body.content() == null || body.content().isBlank()) {
            throw ApiException.badRequest("记忆内容不能为空");
        }
        try {
            Long expiresAt = BotToolService.parseExpirationDate(body.expiresDate());
            BotMemoryService.BotMemoryDto created = memoryService.createMemory(
                    user.username(),
                    new BotMemoryService.CreateMemoryInput(
                            body.content(),
                            body.category(),
                            body.scopeProjectId(),
                            body.tags(),
                            "manual",
                            body.importance(),
                            body.pinned(),
                            expiresAt
                    )
            );
            BotConversationEntity conv = botStore.getOrCreateConversation(user.username());
            return Map.of(
                    "memory", created,
                    "stats", memoryService.getMemoryStats(user.username(), conv.isAutoExtract())
            );
        } catch (IllegalArgumentException ex) {
            throw ApiException.badRequest(ex.getMessage());
        }
    }

    @PatchMapping("/api/bot/memories/{id}")
    public Map<String, Object> updateMemory(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String id,
            @RequestBody(required = false) UpdateMemoryPayload body
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        if (body == null) {
            throw ApiException.badRequest("参数不能为空");
        }
        try {
            Long expiresAt = BotToolService.parseExpirationDate(body.expiresDate());
            BotMemoryService.BotMemoryDto updated = memoryService.updateMemory(
                    user.username(),
                    id,
                    new BotMemoryService.UpdateMemoryInput(
                            body.content(),
                            body.category(),
                            body.scopeProjectId(),
                            Boolean.TRUE.equals(body.clearScopeProject()),
                            body.tags(),
                            body.importance(),
                            body.pinned(),
                            body.status(),
                            expiresAt,
                            Boolean.TRUE.equals(body.clearExpiresAt())
                    )
            );
            BotConversationEntity conv = botStore.getOrCreateConversation(user.username());
            return Map.of(
                    "memory", updated,
                    "stats", memoryService.getMemoryStats(user.username(), conv.isAutoExtract())
            );
        } catch (IllegalArgumentException ex) {
            if (ex.getMessage() != null && ex.getMessage().contains("不存在")) {
                throw ApiException.notFound(ex.getMessage());
            }
            throw ApiException.badRequest(ex.getMessage());
        }
    }

    @PostMapping("/api/bot/memories/{id}/restore")
    public Map<String, Object> restoreMemory(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String id
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        try {
            BotMemoryService.BotMemoryDto restored = memoryService.restoreMemory(user.username(), id);
            BotConversationEntity conv = botStore.getOrCreateConversation(user.username());
            return Map.of(
                    "memory", restored,
                    "stats", memoryService.getMemoryStats(user.username(), conv.isAutoExtract())
            );
        } catch (IllegalArgumentException ex) {
            if (ex.getMessage() != null && ex.getMessage().contains("不存在")) {
                throw ApiException.notFound(ex.getMessage());
            }
            throw ApiException.badRequest(ex.getMessage());
        }
    }

    @DeleteMapping("/api/bot/memories/{id}")
    public ResponseEntity<Void> deleteMemory(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String id,
            @RequestParam(value = "hard", required = false) String hard
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        boolean hardDelete = "1".equals(hard) || "true".equalsIgnoreCase(hard);
        if (!memoryService.deleteMemory(user.username(), id, hardDelete)) {
            throw ApiException.notFound("记忆条目不存在");
        }
        return ResponseEntity.noContent().build();
    }

    @DeleteMapping("/api/bot/memories/episodes/{id}")
    public ResponseEntity<Void> deleteEpisode(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String id
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        if (!memoryService.deleteEpisode(user.username(), id)) {
            throw ApiException.notFound("归档记录不存在");
        }
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/api/bot/memories/consolidate")
    public Map<String, Object> consolidateMemories(
            @RequestHeader(value = "Authorization", required = false) String auth
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        BotMemoryConsolidationService.CompactionResult compaction = consolidationService.compactExpiredMessages(user.username());
        BotMemoryConsolidationService.ConsolidationResult consolidation = consolidationService.consolidateRecentMessages(user.username(), true);
        BotConversationEntity conv = botStore.getOrCreateConversation(user.username());
        Map<String, Object> res = new LinkedHashMap<>();
        res.put("compaction", compaction);
        res.put("consolidation", consolidation);
        res.put("compactedCount", conv.getCompactedCount());
        res.put("lastCompactedAt", conv.getLastCompactedAt());
        res.put("compactedUntilAt", conv.getCompactedUntilAt());
        res.put("stats", memoryService.getMemoryStats(user.username(), conv.isAutoExtract()));
        return res;
    }

    @PutMapping("/api/bot/memory/settings")
    public Map<String, Object> updateMemorySettings(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestBody(required = false) MemorySettingsPayload body
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        if (body == null || body.autoExtract() == null) {
            throw ApiException.badRequest("参数无效");
        }
        BotConversationEntity updated = botStore.setAutoExtract(user.username(), body.autoExtract());
        return Map.of(
                "autoExtract", updated.isAutoExtract(),
                "stats", memoryService.getMemoryStats(user.username(), updated.isAutoExtract())
        );
    }

    @DeleteMapping("/api/bot/memory")
    public Map<String, Object> clearMemory(@RequestHeader(value = "Authorization", required = false) String auth) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        BotConversationEntity updated = botStore.clearMemory(user.username());
        memoryService.clearAllMemory(user.username());
        Map<String, Object> res = memoryResponse(updated);
        res.put("memoryStats", memoryService.getMemoryStats(user.username(), updated.isAutoExtract()));
        return res;
    }

    @DeleteMapping("/api/bot/messages")
    public Map<String, Object> clearMessages(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestParam(value = "includeMemory", required = false) String includeMemory
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        if (inFlightCancels.containsKey(user.username())) {
            throw ApiException.conflict("当前正在生成回复，请先停止后再清空");
        }
        boolean withMem = "1".equals(includeMemory) || "true".equalsIgnoreCase(includeMemory);
        BotConversationEntity updated = botStore.clearMessages(user.username(), withMem);
        if (withMem) {
            memoryService.clearAllMemory(user.username());
        }
        Map<String, Object> res = memoryResponse(updated);
        res.put("memoryStats", memoryService.getMemoryStats(user.username(), updated.isAutoExtract()));
        return res;
    }

    // --- Cron endpoints ---

    @GetMapping("/api/bot/crons")
    public Map<String, Object> listCrons(@RequestHeader(value = "Authorization", required = false) String auth) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        return Map.of("crons", botStore.listCrons(user.username()));
    }

    @PostMapping("/api/bot/crons")
    public Map<String, Object> createCron(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestBody(required = false) CronPayload body
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        if (body == null) {
            throw ApiException.badRequest("定时任务参数不能为空");
        }
        boolean enabled = !Boolean.FALSE.equals(body.enabled());
        return Map.of("job", botStore.createCron(user.username(), body.name(), body.cronExpr(), body.prompt(), enabled));
    }

    @PatchMapping("/api/bot/crons/{id}")
    public Map<String, Object> patchCron(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String id,
            @RequestBody(required = false) CronPayload body
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        if (body == null) {
            throw ApiException.badRequest("参数无效");
        }
        try {
            return Map.of("job", botStore.updateCron(user.username(), id, body.name(), body.cronExpr(), body.prompt(), body.enabled()));
        } catch (IllegalArgumentException ex) {
            if (ex.getMessage() != null && ex.getMessage().contains("不存在")) {
                throw ApiException.notFound(ex.getMessage());
            }
            throw ApiException.badRequest(ex.getMessage());
        }
    }

    @DeleteMapping("/api/bot/crons/{id}")
    public ResponseEntity<Void> deleteCron(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String id
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        if (!botStore.deleteCron(user.username(), id)) {
            throw ApiException.notFound("定时任务不存在");
        }
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/api/bot/crons/{id}/run")
    public Map<String, Object> runCron(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String id
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        BotStoreService.BotCronJobDto executed = cronScheduler.runJobById(user.username(), id);
        if (executed == null) {
            throw ApiException.notFound("定时任务不存在");
        }
        return Map.of("job", executed);
    }

    // --- Streaming Chat with Multi-level Memory & Memory Tools ---

    @PostMapping(value = "/api/bot/messages", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public ResponseEntity<SseEmitter> sendMessage(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestBody(required = false) MessagePayload body
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        String content = body != null && body.content() != null ? body.content().trim() : "";
        if (content.isEmpty()) {
            throw ApiException.badRequest("消息内容不能为空");
        }
        if (content.length() > MAX_USER_MESSAGE_CHARS) {
            throw ApiException.badRequest("单条消息不能超过 " + MAX_USER_MESSAGE_CHARS + " 个字符");
        }

        boolean steer = body != null && Boolean.TRUE.equals(body.steer());
        AtomicBoolean cancelled = new AtomicBoolean(false);
        if (!acquireInFlightSlot(user.username(), cancelled, steer)) {
            throw ApiException.conflict("上一条回复仍在生成中，请先停止或等待完成");
        }

        BotMemoryConsolidationService.CompactionResult compaction = consolidationService.compactExpiredMessages(user.username());
        BotConversationEntity conv = botStore.getOrCreateConversation(user.username());
        BotStoreService.BotModelSelection savedSel = conv.getModelProviderId() != null && conv.getModelId() != null
                ? new BotStoreService.BotModelSelection(conv.getModelProviderId(), conv.getModelId())
                : null;
        BotLlmService.ResolvedTarget target = botLlm.resolveTarget(body != null ? body.model() : null, savedSel);
        if (target == null) {
            inFlightCancels.remove(user.username(), cancelled);
            throw ApiException.badRequest("尚未配置可用的模型服务，请先在「设置 → 模型」中添加模型，或配置 BOT_API_BASE_URL 与 BOT_MODEL");
        }

        if (body != null && body.model() != null) {
            botStore.setModel(user.username(), new BotStoreService.BotModelSelection(target.provider().id(), target.modelId()));
        }

        BotStoreService.BotMessageDto userMsg = botStore.appendMessage(user.username(), "user", content, null, null, null);
        List<BotStoreService.BotMessageDto> activeMessages = botStore.listMessages(user.username());
        List<BotStoreService.BotMessageDto> workingContext =
                BotLlmService.selectWorkingContextMessages(activeMessages, conv.getCompactedUntilAt());

        SseEmitter emitter = new SseEmitter(0L);
        emitter.onCompletion(() -> cancelled.set(true));
        emitter.onTimeout(() -> cancelled.set(true));
        emitter.onError(ex -> cancelled.set(true));

        streamExecutor.submit(() -> {
            try {
                Map<String, Object> initPayload = new LinkedHashMap<>();
                initPayload.put("userMessage", userMsg);
                initPayload.put("model", new BotStoreService.BotModelSelection(target.provider().id(), target.modelId()));
                initPayload.put("modelLabel", target.label());
                initPayload.put("summary", conv.getSummary());
                initPayload.put("compactedCount", conv.getCompactedCount());
                initPayload.put("lastCompactedAt", conv.getLastCompactedAt());
                initPayload.put("compactedUntilAt", conv.getCompactedUntilAt());
                initPayload.put("compactedNow", compaction.compactedCount());
                initPayload.put("memoryStats", memoryService.getMemoryStats(user.username(), conv.isAutoExtract()));
                sendSse(emitter, "init", initPayload);

                String memoryContext = memoryService.buildMemoryPromptContext(user.username(), content, conv.getSummary());
                String recentTaskContext = BotLlmService.buildRecentTaskContext(activeMessages, conv.getCompactedUntilAt());
                String combinedContext = memoryContext;
                if (!recentTaskContext.isBlank()) {
                    combinedContext = (combinedContext != null && !combinedContext.isBlank())
                            ? combinedContext.trim() + "\n\n" + recentTaskContext
                            : recentTaskContext;
                }
                BotPersonaSupport.BotPersonaConfig persona = botStore.getPersona(conv);
                String systemPrompt = BotLlmService.buildBotSystemPrompt(
                        combinedContext,
                        true,
                        false,
                        null,
                        persona,
                        workingContext.size()
                );
                List<BotLlmService.ToolDefinition> tools = toolService.getToolDefinitions(true);

                String turnId = "bot_turn_" + java.util.UUID.randomUUID();
                List<BotStoreService.BotMessageDto> committedMessages = new java.util.ArrayList<>();
                long[] lastBubbleTs = { Math.max(System.currentTimeMillis(), userMsg.createdAt()) };
                java.util.function.LongSupplier nextBubbleTs = () -> {
                    long cur = System.currentTimeMillis();
                    lastBubbleTs[0] = Math.max(cur, lastBubbleTs[0] + 1);
                    return lastBubbleTs[0];
                };

                BotLlmService.ToolTurnResult result = botLlm.streamTurnWithTools(
                        target,
                        systemPrompt,
                        workingContext,
                        tools,
                        call -> toolService.executeTool(user.username(), call),
                        new BotLlmService.TurnCallbacks() {
                            @Override
                            public void onDelta(String delta) {
                                sendSse(emitter, "delta", Map.of("delta", delta));
                            }

                            @Override
                            public void onReasoning(String delta) {
                                sendSse(emitter, "reasoning", Map.of("delta", delta));
                            }

                            @Override
                            public void onBubbleComplete(String bubbleText, int bubbleIndex) {
                                Map<String, Object> bubbleMeta = new LinkedHashMap<>();
                                bubbleMeta.put("kind", "chat");
                                bubbleMeta.put("turnId", turnId);
                                bubbleMeta.put("bubbleIndex", bubbleIndex);
                                BotStoreService.BotMessageDto savedBubble = botStore.appendMessage(
                                        user.username(),
                                        "assistant",
                                        bubbleText,
                                        null,
                                        target.label(),
                                        bubbleMeta,
                                        nextBubbleTs.getAsLong()
                                );
                                committedMessages.add(savedBubble);
                                sendSse(emitter, "message_commit", Map.of("message", savedBubble));
                            }

                            @Override
                            public void onToolStart(String callId, String name, String label, String activity) {
                                Map<String, Object> payload = new LinkedHashMap<>();
                                payload.put("callId", callId);
                                payload.put("name", name);
                                payload.put("label", label);
                                if (activity != null && !activity.isBlank()) {
                                    payload.put("activity", activity);
                                }
                                sendSse(emitter, "tool_start", payload);
                            }

                            @Override
                            public void onToolEnd(
                                    String callId,
                                    String name,
                                    String label,
                                    boolean ok,
                                    String summary,
                                    BotCodingBridgeService.DispatchedTaskRef dispatchedTask
                            ) {
                                Map<String, Object> payload = new LinkedHashMap<>();
                                payload.put("callId", callId);
                                payload.put("name", name);
                                payload.put("label", label);
                                payload.put("ok", ok);
                                payload.put("summary", summary);
                                if (dispatchedTask != null) {
                                    payload.put("dispatchedTask", dispatchedTask);
                                }
                                sendSse(emitter, "tool_end", payload);
                            }
                        },
                        cancelled,
                        persona.multiBubble()
                );

                List<String> allBubbles = result.bubbles() != null ? result.bubbles() : List.of();
                List<String> remainingBubbles = committedMessages.size() < allBubbles.size()
                        ? allBubbles.subList(committedMessages.size(), allBubbles.size())
                        : List.of();
                boolean hasExtraMeta = !result.tools().isEmpty()
                        || (result.tasks() != null && !result.tasks().isEmpty())
                        || (result.choices() != null && !result.choices().isEmpty());

                BotStoreService.BotMessageDto assistantMsg;
                if (!remainingBubbles.isEmpty()) {
                    String finalText = String.join("\n\n", remainingBubbles).trim();
                    int bubbleIndex = committedMessages.size();
                    boolean includeTurnGroup = !committedMessages.isEmpty();
                    Map<String, Object> msgMeta = buildFinalMeta(turnId, bubbleIndex, includeTurnGroup, result);
                    assistantMsg = botStore.appendMessage(
                            user.username(),
                            "assistant",
                            finalText,
                            result.reasoning().isBlank() ? null : result.reasoning(),
                            target.label(),
                            msgMeta,
                            nextBubbleTs.getAsLong()
                    );
                    committedMessages.add(assistantMsg);
                } else if (!committedMessages.isEmpty()) {
                    BotStoreService.BotMessageDto last = committedMessages.get(committedMessages.size() - 1);
                    if (!result.reasoning().isBlank() || hasExtraMeta) {
                        Map<String, Object> mergedMeta = buildFinalMeta(turnId, committedMessages.size() - 1, true, result);
                        assistantMsg = botStore.updateMessage(
                                last,
                                result.reasoning().isBlank() ? last.reasoning() : result.reasoning(),
                                mergedMeta
                        );
                        committedMessages.set(committedMessages.size() - 1, assistantMsg);
                    } else {
                        assistantMsg = last;
                    }
                } else {
                    String fallbackText = cancelled.get() ? "（已中断生成）" : "（无回复内容）";
                    Map<String, Object> msgMeta = buildFinalMeta(turnId, 0, false, result);
                    assistantMsg = botStore.appendMessage(
                            user.username(),
                            "assistant",
                            fallbackText,
                            result.reasoning().isBlank() ? null : result.reasoning(),
                            target.label(),
                            msgMeta,
                            nextBubbleTs.getAsLong()
                    );
                    committedMessages.add(assistantMsg);
                }

                Map<String, Object> done = new LinkedHashMap<>();
                done.put("assistantMessage", assistantMsg);
                done.put("assistantMessages", committedMessages);
                done.put("memoryUpdated", result.memoryMutated());
                if (result.memoryMutated()) {
                    done.put("memoryStats", memoryService.getMemoryStats(user.username(), conv.isAutoExtract()));
                }
                if (cancelled.get()) {
                    done.put("aborted", true);
                }
                sendSse(emitter, "done", done);

                // 本轮正常结束后异步触发后台记忆提炼（零阻塞响应）
                if (!cancelled.get()) {
                    consolidationService.scheduleAsyncConsolidation(user.username());
                }
            } catch (Exception ex) {
                sendSse(emitter, "error", Map.of("error", ex.getMessage() != null ? ex.getMessage() : "生成回复失败"));
            } finally {
                inFlightCancels.remove(user.username(), cancelled);
                emitter.complete();
            }
        });

        return sseResponse(emitter);
    }

    private boolean acquireInFlightSlot(String username, AtomicBoolean nextCancel, boolean steer) {
        long deadline = System.currentTimeMillis() + (steer ? 1600L : 800L);
        while (true) {
            AtomicBoolean existing = inFlightCancels.putIfAbsent(username, nextCancel);
            if (existing == null) {
                return true;
            }
            if (steer) {
                existing.set(true);
            }
            if (!steer && !existing.get()) {
                return false;
            }
            if (System.currentTimeMillis() >= deadline) {
                if (steer && inFlightCancels.replace(username, existing, nextCancel)) {
                    return true;
                }
                return false;
            }
            try {
                Thread.sleep(40L);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
                return false;
            }
        }
    }

    private static Map<String, Object> buildFinalMeta(
            String turnId,
            int bubbleIndex,
            boolean includeTurnGroup,
            BotLlmService.ToolTurnResult result
    ) {
        boolean hasTools = result.tools() != null && !result.tools().isEmpty();
        boolean hasTasks = result.tasks() != null && !result.tasks().isEmpty();
        boolean hasChoices = result.choices() != null && !result.choices().isEmpty();
        if (!hasTools && !hasTasks && !hasChoices && !includeTurnGroup) {
            return null;
        }
        Map<String, Object> meta = new LinkedHashMap<>();
        meta.put("kind", "chat");
        if (includeTurnGroup) {
            meta.put("turnId", turnId);
            meta.put("bubbleIndex", bubbleIndex);
        }
        if (hasTools) {
            meta.put("tools", result.tools());
        }
        if (hasTasks) {
            meta.put("tasks", result.tasks());
        }
        if (hasChoices) {
            meta.put("choices", result.choices());
        }
        return meta;
    }

    private static ResponseEntity<SseEmitter> sseResponse(SseEmitter emitter) {
        return ResponseEntity.ok()
                .header("Cache-Control", "no-cache, no-transform")
                .header("X-Accel-Buffering", "no")
                .header("Connection", "keep-alive")
                .contentType(MediaType.TEXT_EVENT_STREAM)
                .body(emitter);
    }

    private static void sendSse(SseEmitter emitter, String eventName, Object data) {
        try {
            emitter.send(SseEmitter.event().name(eventName).data(data, MediaType.APPLICATION_JSON));
        } catch (IOException ignored) {
            // client closed
        }
    }

    private static Map<String, Object> memoryResponse(BotConversationEntity entity) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("summary", entity.getSummary());
        map.put("compactedCount", entity.getCompactedCount());
        map.put("lastCompactedAt", entity.getLastCompactedAt());
        map.put("compactedUntilAt", entity.getCompactedUntilAt());
        return map;
    }
}
