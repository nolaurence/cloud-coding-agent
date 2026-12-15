package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Mem0 长期记忆服务客户端（同时支持 Mem0 Cloud Platform 与自托管 Mem0 REST API）。
 *
 * <p>零额外 Maven 依赖，基于 JDK 17 {@link HttpClient} 实现，具备短超时与优雅降级语义：
 * 未启用或外部服务暂不可达时不会阻断个人助手对话流。
 */
@Service
public class BotMem0Service {

    private static final Logger log = LoggerFactory.getLogger(BotMem0Service.class);

    public static final String DEFAULT_CLOUD_BASE_URL = "https://api.mem0.ai";
    public static final String DEFAULT_SELF_HOSTED_BASE_URL = "http://127.0.0.1:8888";
    public static final String DEFAULT_AGENT_ID = "cca-personal-bot";
    public static final int DEFAULT_TOP_K = 6;
    public static final String MEM0_ID_PREFIX = "mem0:";

    private static final Duration SEARCH_TIMEOUT = Duration.ofSeconds(6);
    private static final Duration WRITE_TIMEOUT = Duration.ofSeconds(18);
    private static final Duration TEST_TIMEOUT = Duration.ofSeconds(8);

    /** 用户画像缓存 TTL：画像每轮对话都会读取，需避免每轮都全量拉取 Mem0。 */
    private static final long PROFILE_TTL_MS = 60_000L;
    /** 画像拉取失败时的负缓存 TTL，避免 Mem0 暂不可达时每轮对话都重复超时。 */
    private static final long PROFILE_FAILURE_TTL_MS = 15_000L;
    private static final int PROFILE_MAX_STATIC = 8;
    private static final int PROFILE_MAX_DYNAMIC = 6;
    /** 「动态画像」的时间窗口：近 30 天内更新过的事项/项目/事实。 */
    private static final long PROFILE_DYNAMIC_WINDOW_MS = 30L * 24 * 3600 * 1000;
    /** 写入 Mem0 metadata 的过期时间戳键（毫秒），Cloud 与自托管统一以此做客户端过滤。 */
    public static final String META_EXPIRES_AT = "expires_at";

    private final AppStoreService appStore;
    private final ObjectMapper objectMapper;
    private final HttpClient httpClient = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .build();
    private final Map<String, CachedProfile> profileCache = new ConcurrentHashMap<>();

    private record CachedProfile(Mem0Profile profile, long expiresAtMs) {
    }

    public record EffectiveConfig(
            boolean enabled,
            String mode,
            String baseUrl,
            String apiKey,
            String orgId,
            String projectId,
            String agentId,
            int topK,
            boolean fromEnv,
            Boolean rerank,
            Boolean keywordSearch,
            Double scoreThreshold,
            boolean profileEnabled
    ) {
        public boolean isCloud() {
            return !"self_hosted".equalsIgnoreCase(mode);
        }

        public boolean isConfigured() {
            if (isCloud()) {
                return baseUrl != null && !baseUrl.isBlank() && apiKey != null && !apiKey.isBlank();
            }
            return baseUrl != null && !baseUrl.isBlank();
        }

        public boolean isActive() {
            return enabled && isConfigured();
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Mem0StatusDto(
            boolean enabled,
            String mode,
            boolean configured,
            boolean fromEnv,
            Integer memoryCount,
            String error
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Mem0Record(
            String id,
            String memory,
            Double score,
            String category,
            List<String> tags,
            String scopeProjectId,
            String localId,
            Map<String, Object> metadata,
            long createdAt,
            long updatedAt
    ) {
        /** 记忆的过期时间（毫秒），未设置过期则为 null。 */
        public Long expiresAt() {
            return expiresAtOf(metadata);
        }
    }

    /**
     * Mem0 用户画像（对标 Supermemory 的 static / dynamic profile）：
     * 静态画像为长期稳定的身份与偏好，动态画像为近期的项目 / 事项 / 事实。
     */
    public record Mem0Profile(List<Mem0Record> staticFacts, List<Mem0Record> dynamicFacts) {
        public static final Mem0Profile EMPTY = new Mem0Profile(List.of(), List.of());

        public boolean isEmpty() {
            return staticFacts.isEmpty() && dynamicFacts.isEmpty();
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Mem0AddResult(
            boolean ok,
            int addedCount,
            int updatedCount,
            int deletedCount,
            List<String> ids,
            String error
    ) {
        public static Mem0AddResult failure(String error) {
            return new Mem0AddResult(false, 0, 0, 0, List.of(), error);
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Mem0TestResult(
            boolean ok,
            String mode,
            String baseUrl,
            long latencyMs,
            Integer memoryCount,
            String message
    ) {
    }

    public BotMem0Service(AppStoreService appStore, ObjectMapper objectMapper) {
        this.appStore = appStore;
        this.objectMapper = objectMapper;
    }

    public static boolean isMem0Id(String id) {
        return id != null && id.startsWith(MEM0_ID_PREFIX) && id.length() > MEM0_ID_PREFIX.length();
    }

    public static String toPrefixedId(String remoteId) {
        if (remoteId == null || remoteId.isBlank()) {
            return null;
        }
        String trimmed = remoteId.trim();
        return trimmed.startsWith(MEM0_ID_PREFIX) ? trimmed : MEM0_ID_PREFIX + trimmed;
    }

    public static String stripPrefix(String id) {
        if (!isMem0Id(id)) {
            return id;
        }
        return id.substring(MEM0_ID_PREFIX.length()).trim();
    }

    public EffectiveConfig resolveConfig() {
        return resolveConfig(null);
    }

    public EffectiveConfig resolveConfig(SettingsModels.Mem0Config override) {
        SettingsModels.Mem0Config saved = appStore.getSettings() != null ? appStore.getSettings().getMem0() : null;
        SettingsModels.Mem0Config source = override != null ? override : saved;
        if (source != null) {
            String mode = normalizeMode(source.mode(), source.baseUrl());
            String baseUrl = normalizeBaseUrl(source.baseUrl(), mode);
            String apiKey = trimToNull(source.apiKey());
            if (apiKey == null && override != null && saved != null) {
                apiKey = trimToNull(saved.apiKey());
            }
            if (apiKey == null) {
                apiKey = trimToNull(System.getenv("MEM0_API_KEY"));
            }
            String orgId = trimToNull(source.orgId());
            String projectId = trimToNull(source.projectId());
            String agentId = source.agentId() != null ? source.agentId().trim() : DEFAULT_AGENT_ID;
            int topK = clampTopK(source.topK());
            return new EffectiveConfig(
                    source.enabled(), mode, baseUrl, apiKey, orgId, projectId, agentId, topK, false,
                    source.rerank(),
                    source.keywordSearch(),
                    clampThreshold(source.scoreThreshold()),
                    source.profileEnabled() == null || source.profileEnabled()
            );
        }

        // 环境变量回退（适合容器化无 UI 预配置）
        String envApiKey = trimToNull(System.getenv("MEM0_API_KEY"));
        String envBaseUrl = trimToNull(System.getenv("MEM0_BASE_URL"));
        String envModeRaw = trimToNull(System.getenv("MEM0_MODE"));
        String envEnabledRaw = trimToNull(System.getenv("MEM0_ENABLED"));
        boolean envEnabled;
        if (envEnabledRaw != null) {
            envEnabled = "1".equals(envEnabledRaw) || "true".equalsIgnoreCase(envEnabledRaw);
        } else {
            envEnabled = envApiKey != null || envBaseUrl != null;
        }
        String mode = normalizeMode(envModeRaw, envBaseUrl);
        String baseUrl = normalizeBaseUrl(envBaseUrl, mode);
        String orgId = trimToNull(System.getenv("MEM0_ORG_ID"));
        String projectId = trimToNull(System.getenv("MEM0_PROJECT_ID"));
        String envAgent = System.getenv("MEM0_AGENT_ID");
        String agentId = envAgent != null ? envAgent.trim() : DEFAULT_AGENT_ID;
        int topK = clampTopK(parseIntOrNull(System.getenv("MEM0_TOP_K")));
        Boolean envRerank = parseBooleanOrNull(System.getenv("MEM0_RERANK"));
        Boolean envKeyword = parseBooleanOrNull(System.getenv("MEM0_KEYWORD_SEARCH"));
        Double envThreshold = clampThreshold(parseDoubleOrNull(System.getenv("MEM0_SCORE_THRESHOLD")));
        Boolean envProfile = parseBooleanOrNull(System.getenv("MEM0_PROFILE_ENABLED"));
        return new EffectiveConfig(
                envEnabled, mode, baseUrl, envApiKey, orgId, projectId, agentId, topK, envEnabled,
                envRerank, envKeyword, envThreshold, envProfile == null || envProfile
        );
    }

    public boolean isActive() {
        return resolveConfig().isActive();
    }

    public Mem0StatusDto getStatus(Integer memoryCount, String error) {
        EffectiveConfig cfg = resolveConfig();
        return new Mem0StatusDto(cfg.enabled(), cfg.mode(), cfg.isConfigured(), cfg.fromEnv(), memoryCount, error);
    }

    /**
     * 校验 Mem0 连通性与鉴权配置（供设置页「测试连接」调用）。
     */
    public Mem0TestResult testConnection(String probeUserId, SettingsModels.Mem0Config override) {
        EffectiveConfig cfg = resolveConfig(override);
        if (!cfg.isConfigured()) {
            String hint = cfg.isCloud()
                    ? "请填写 Mem0 Cloud API Key"
                    : "请填写自托管 Mem0 服务地址（如 http://127.0.0.1:8888）";
            return new Mem0TestResult(false, cfg.mode(), cfg.baseUrl(), 0L, null, hint);
        }
        long start = System.currentTimeMillis();
        try {
            List<Mem0Record> list = listMemoriesWithConfig(cfg, probeUserId, TEST_TIMEOUT);
            long latency = Math.max(0L, System.currentTimeMillis() - start);
            return new Mem0TestResult(
                    true,
                    cfg.mode(),
                    cfg.baseUrl(),
                    latency,
                    list.size(),
                    "连接成功（当前用户已有 " + list.size() + " 条 Mem0 记忆，" + latency + "ms）"
            );
        } catch (Exception ex) {
            long latency = Math.max(0L, System.currentTimeMillis() - start);
            String msg = ex.getMessage() != null && !ex.getMessage().isBlank()
                    ? ex.getMessage()
                    : ex.getClass().getSimpleName();
            return new Mem0TestResult(false, cfg.mode(), cfg.baseUrl(), latency, null, "连接失败：" + msg);
        }
    }

    /**
     * 语义检索用户记忆（支持 Cloud v2/v1 与自托管 /search）。
     */
    public List<Mem0Record> searchMemories(String userId, String query, int limit) {
        EffectiveConfig cfg = resolveConfig();
        if (!cfg.isActive() || userId == null || userId.isBlank() || query == null || query.isBlank()) {
            return List.of();
        }
        int effectiveLimit = limit > 0 ? Math.min(limit, 20) : cfg.topK();
        try {
            List<Mem0Record> hits = cfg.isCloud()
                    ? searchCloud(cfg, userId.trim(), query.trim(), effectiveLimit)
                    : searchSelfHosted(cfg, userId.trim(), query.trim(), effectiveLimit);
            return applyScoreThreshold(hits, cfg.scoreThreshold());
        } catch (Exception ex) {
            log.warn("[cca-mem0] search failed for user {}: {}", userId, ex.getMessage());
            return List.of();
        }
    }

    /**
     * 列出用户在 Mem0 中的全部记忆。
     */
    public List<Mem0Record> listMemories(String userId) throws Exception {
        EffectiveConfig cfg = resolveConfig();
        if (!cfg.isActive() || userId == null || userId.isBlank()) {
            return List.of();
        }
        return listMemoriesWithConfig(cfg, userId.trim(), SEARCH_TIMEOUT);
    }

    /**
     * 将对话轮次提交给 Mem0 做自动提炼与冲突消解（infer=true）。
     */
    public Mem0AddResult addConversationMessages(
            String userId,
            List<Map<String, String>> messages,
            Map<String, Object> metadata
    ) {
        EffectiveConfig cfg = resolveConfig();
        if (!cfg.isActive()) {
            return Mem0AddResult.failure("Mem0 未启用或未完成配置");
        }
        if (userId == null || userId.isBlank() || messages == null || messages.isEmpty()) {
            return new Mem0AddResult(true, 0, 0, 0, List.of(), null);
        }
        return addInternal(cfg, userId.trim(), messages, metadata, true);
    }

    /**
     * 直接镜像一条明确记忆到 Mem0（infer=false，保留原文与元数据，便于向量召回命中）。
     */
    public Mem0AddResult addDirectMemory(
            String userId,
            String content,
            Map<String, Object> metadata
    ) {
        return addDirectMemory(userId, content, metadata, null);
    }

    /**
     * 直接镜像一条明确记忆到 Mem0，并可附带过期时间（对标 Supermemory 的 forgetAfter）。
     *
     * <p>Cloud 模式同时下发原生 {@code expiration_date}；所有模式都会把 {@code expires_at}（毫秒）写入 metadata，
     * 召回 / 列表阶段在客户端过滤已过期条目，因此自托管 Mem0 同样生效。
     */
    public Mem0AddResult addDirectMemory(
            String userId,
            String content,
            Map<String, Object> metadata,
            Long expiresAt
    ) {
        EffectiveConfig cfg = resolveConfig();
        if (!cfg.isActive() || userId == null || userId.isBlank() || content == null || content.isBlank()) {
            return Mem0AddResult.failure("Mem0 未启用");
        }
        List<Map<String, String>> messages = List.of(Map.of("role", "user", "content", content.trim()));
        Map<String, Object> meta = metadata != null ? new LinkedHashMap<>(metadata) : new LinkedHashMap<>();
        if (expiresAt != null) {
            meta.put(META_EXPIRES_AT, expiresAt);
        }
        return addInternal(cfg, userId.trim(), messages, meta, false, expiresAt);
    }

    /**
     * 获取用户画像（静态 + 动态），带短 TTL 缓存；未启用 / 画像开关关闭 / Mem0 不可达时返回空画像。
     *
     * <p>与按 query 召回不同，画像不依赖当前输入，每轮对话常驻注入，让助手"始终认识"用户。
     */
    public Mem0Profile getUserProfile(String userId) {
        EffectiveConfig cfg = resolveConfig();
        if (!cfg.isActive() || !cfg.profileEnabled() || userId == null || userId.isBlank()) {
            return Mem0Profile.EMPTY;
        }
        String key = userId.trim();
        long now = System.currentTimeMillis();
        CachedProfile cached = profileCache.get(key);
        if (cached != null && cached.expiresAtMs() > now) {
            return cached.profile();
        }
        try {
            Mem0Profile profile = buildProfile(listMemoriesWithConfig(cfg, key, SEARCH_TIMEOUT), now);
            profileCache.put(key, new CachedProfile(profile, now + PROFILE_TTL_MS));
            return profile;
        } catch (Exception ex) {
            log.warn("[cca-mem0] profile fetch failed for user {}: {}", userId, ex.getMessage());
            profileCache.put(key, new CachedProfile(Mem0Profile.EMPTY, now + PROFILE_FAILURE_TTL_MS));
            return Mem0Profile.EMPTY;
        }
    }

    /**
     * 将记忆列表归并为画像：profile / preference 归入静态画像；
     * 其余记忆中 task / project 或近 30 天内更新过的归入动态画像。
     */
    static Mem0Profile buildProfile(List<Mem0Record> records, long now) {
        List<Mem0Record> staticFacts = new ArrayList<>();
        List<Mem0Record> dynamicFacts = new ArrayList<>();
        List<Mem0Record> sorted = new ArrayList<>(records);
        sorted.sort((a, b) -> Long.compare(b.updatedAt(), a.updatedAt()));
        for (Mem0Record rec : sorted) {
            String category = rec.category() != null ? rec.category() : "fact";
            if ("profile".equals(category) || "preference".equals(category)) {
                if (staticFacts.size() < PROFILE_MAX_STATIC) {
                    staticFacts.add(rec);
                }
                continue;
            }
            boolean recent = now - rec.updatedAt() <= PROFILE_DYNAMIC_WINDOW_MS;
            boolean activeKind = "task".equals(category) || "project".equals(category);
            if ((activeKind || recent) && dynamicFacts.size() < PROFILE_MAX_DYNAMIC) {
                dynamicFacts.add(rec);
            }
        }
        return new Mem0Profile(List.copyOf(staticFacts), List.copyOf(dynamicFacts));
    }

    /**
     * 更新单条 Mem0 记忆内容。
     */
    public boolean updateMemory(String remoteId, String newContent, Map<String, Object> metadata) {
        EffectiveConfig cfg = resolveConfig();
        if (!cfg.isActive() || remoteId == null || remoteId.isBlank() || newContent == null || newContent.isBlank()) {
            return false;
        }
        String cleanId = stripPrefix(remoteId);
        try {
            String url = cfg.isCloud()
                    ? cfg.baseUrl() + "/v1/memories/" + encodePath(cleanId) + "/"
                    : cfg.baseUrl() + "/memories/" + encodePath(cleanId);
            Map<String, Object> body = new LinkedHashMap<>();
            if (cfg.isCloud()) {
                body.put("text", newContent.trim());
                if (metadata != null && !metadata.isEmpty()) {
                    body.put("metadata", metadata);
                }
            } else {
                body.put("data", newContent.trim());
                if (metadata != null && !metadata.isEmpty()) {
                    body.put("metadata", metadata);
                }
            }
            HttpResponse<String> resp = sendJson(cfg, "PUT", url, body, WRITE_TIMEOUT);
            if (resp.statusCode() >= 200 && resp.statusCode() < 300) {
                profileCache.clear();
                return true;
            }
            log.warn("[cca-mem0] update {} returned {}: {}", cleanId, resp.statusCode(), snippet(resp.body()));
            return false;
        } catch (Exception ex) {
            log.warn("[cca-mem0] update {} failed: {}", cleanId, ex.getMessage());
            return false;
        }
    }

    /**
     * 删除单条 Mem0 记忆。
     */
    public boolean deleteMemory(String remoteId) {
        return deleteMemory(remoteId, null);
    }

    /**
     * 删除单条 Mem0 记忆，并把遗忘原因写入审计日志（Mem0 无原生软删除，原因仅用于追溯）。
     */
    public boolean deleteMemory(String remoteId, String reason) {
        EffectiveConfig cfg = resolveConfig();
        if (!cfg.isActive() || remoteId == null || remoteId.isBlank()) {
            return false;
        }
        String cleanId = stripPrefix(remoteId);
        try {
            String url = cfg.isCloud()
                    ? cfg.baseUrl() + "/v1/memories/" + encodePath(cleanId) + "/"
                    : cfg.baseUrl() + "/memories/" + encodePath(cleanId);
            HttpResponse<String> resp = sendNoBody(cfg, "DELETE", url, WRITE_TIMEOUT);
            if (resp.statusCode() >= 200 && resp.statusCode() < 300 || resp.statusCode() == 404) {
                profileCache.clear();
                log.info("[cca-mem0] forgot memory {} (reason: {})", cleanId,
                        reason != null && !reason.isBlank() ? snippet(reason) : "未说明");
                return true;
            }
            log.warn("[cca-mem0] delete {} returned {}: {}", cleanId, resp.statusCode(), snippet(resp.body()));
            return false;
        } catch (Exception ex) {
            log.warn("[cca-mem0] delete {} failed: {}", cleanId, ex.getMessage());
            return false;
        }
    }

    /**
     * 清空指定用户在 Mem0 中的所有记忆。
     */
    public boolean deleteAllUserMemories(String userId) {
        EffectiveConfig cfg = resolveConfig();
        if (!cfg.isActive() || userId == null || userId.isBlank()) {
            return false;
        }
        try {
            String query = buildUserScopeQuery(cfg, userId.trim());
            String url = cfg.isCloud()
                    ? cfg.baseUrl() + "/v1/memories/?" + query
                    : cfg.baseUrl() + "/memories?" + query;
            HttpResponse<String> resp = sendNoBody(cfg, "DELETE", url, WRITE_TIMEOUT);
            if (resp.statusCode() >= 200 && resp.statusCode() < 300 || resp.statusCode() == 404) {
                profileCache.clear();
                return true;
            }
            log.warn("[cca-mem0] deleteAll for {} returned {}: {}", userId, resp.statusCode(), snippet(resp.body()));
            return false;
        } catch (Exception ex) {
            log.warn("[cca-mem0] deleteAll for {} failed: {}", userId, ex.getMessage());
            return false;
        }
    }

    // --- Internal HTTP implementations ---

    private List<Mem0Record> listMemoriesWithConfig(EffectiveConfig cfg, String userId, Duration timeout) throws Exception {
        String query = buildUserScopeQuery(cfg, userId);
        String url = cfg.isCloud()
                ? cfg.baseUrl() + "/v1/memories/?" + query
                : cfg.baseUrl() + "/memories?" + query;
        HttpResponse<String> resp = sendNoBody(cfg, "GET", url, timeout);
        if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
            throw new IllegalStateException("HTTP " + resp.statusCode() + ": " + snippet(resp.body()));
        }
        return parseRecords(resp.body());
    }

    private List<Mem0Record> searchCloud(EffectiveConfig cfg, String userId, String query, int topK) throws Exception {
        Map<String, Object> v2Body = new LinkedHashMap<>();
        v2Body.put("query", query);
        v2Body.put("top_k", topK);
        List<Map<String, Object>> andFilters = new ArrayList<>();
        andFilters.add(Map.of("user_id", userId));
        if (cfg.agentId() != null && !cfg.agentId().isBlank()) {
            andFilters.add(Map.of("agent_id", cfg.agentId()));
        }
        v2Body.put("filters", Map.of("AND", andFilters));
        putRetrievalTuning(v2Body, cfg);
        if (cfg.orgId() != null) {
            v2Body.put("org_id", cfg.orgId());
        }
        if (cfg.projectId() != null) {
            v2Body.put("project_id", cfg.projectId());
        }

        HttpResponse<String> resp = sendJson(cfg, "POST", cfg.baseUrl() + "/v2/memories/search/", v2Body, SEARCH_TIMEOUT);
        if (resp.statusCode() == 404 || resp.statusCode() == 405) {
            Map<String, Object> v1Body = new LinkedHashMap<>();
            v1Body.put("query", query);
            v1Body.put("user_id", userId);
            v1Body.put("top_k", topK);
            putRetrievalTuning(v1Body, cfg);
            if (cfg.agentId() != null && !cfg.agentId().isBlank()) {
                v1Body.put("agent_id", cfg.agentId());
            }
            if (cfg.orgId() != null) {
                v1Body.put("org_id", cfg.orgId());
            }
            if (cfg.projectId() != null) {
                v1Body.put("project_id", cfg.projectId());
            }
            resp = sendJson(cfg, "POST", cfg.baseUrl() + "/v1/memories/search/", v1Body, SEARCH_TIMEOUT);
        }
        if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
            throw new IllegalStateException("HTTP " + resp.statusCode() + ": " + snippet(resp.body()));
        }
        return parseRecords(resp.body());
    }

    private List<Mem0Record> searchSelfHosted(EffectiveConfig cfg, String userId, String query, int topK) throws Exception {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("query", query);
        body.put("user_id", userId);
        if (cfg.agentId() != null && !cfg.agentId().isBlank()) {
            body.put("agent_id", cfg.agentId());
        }
        body.put("limit", topK);

        HttpResponse<String> resp = sendJson(cfg, "POST", cfg.baseUrl() + "/search", body, SEARCH_TIMEOUT);
        if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
            throw new IllegalStateException("HTTP " + resp.statusCode() + ": " + snippet(resp.body()));
        }
        return parseRecords(resp.body());
    }

    private Mem0AddResult addInternal(
            EffectiveConfig cfg,
            String userId,
            List<Map<String, String>> messages,
            Map<String, Object> metadata,
            boolean infer
    ) {
        return addInternal(cfg, userId, messages, metadata, infer, null);
    }

    private Mem0AddResult addInternal(
            EffectiveConfig cfg,
            String userId,
            List<Map<String, String>> messages,
            Map<String, Object> metadata,
            boolean infer,
            Long expiresAt
    ) {
        try {
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("messages", messages);
            body.put("user_id", userId);
            if (cfg.agentId() != null && !cfg.agentId().isBlank()) {
                body.put("agent_id", cfg.agentId());
            }
            if (metadata != null && !metadata.isEmpty()) {
                body.put("metadata", metadata);
            }
            body.put("infer", infer);
            if (cfg.isCloud() && expiresAt != null) {
                body.put("expiration_date", DateTimeFormatter.ISO_LOCAL_DATE.format(
                        Instant.ofEpochMilli(expiresAt).atOffset(ZoneOffset.UTC)));
            }
            if (cfg.isCloud()) {
                if (cfg.orgId() != null) {
                    body.put("org_id", cfg.orgId());
                }
                if (cfg.projectId() != null) {
                    body.put("project_id", cfg.projectId());
                }
            }
            String url = cfg.isCloud()
                    ? cfg.baseUrl() + "/v1/memories/"
                    : cfg.baseUrl() + "/memories";
            HttpResponse<String> resp = sendJson(cfg, "POST", url, body, WRITE_TIMEOUT);
            if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
                return Mem0AddResult.failure("HTTP " + resp.statusCode() + ": " + snippet(resp.body()));
            }
            profileCache.clear();
            return parseAddResult(resp.body());
        } catch (Exception ex) {
            log.warn("[cca-mem0] add failed for user {}: {}", userId, ex.getMessage());
            return Mem0AddResult.failure(ex.getMessage() != null ? ex.getMessage() : "Mem0 写入失败");
        }
    }

    private HttpResponse<String> sendJson(
            EffectiveConfig cfg,
            String method,
            String url,
            Object payload,
            Duration timeout
    ) throws Exception {
        String json = objectMapper.writeValueAsString(payload);
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(url))
                .timeout(timeout)
                .header("Content-Type", "application/json")
                .header("Accept", "application/json")
                .method(method, HttpRequest.BodyPublishers.ofString(json, StandardCharsets.UTF_8));
        applyAuthHeaders(builder, cfg);
        return httpClient.send(builder.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
    }

    private HttpResponse<String> sendNoBody(
            EffectiveConfig cfg,
            String method,
            String url,
            Duration timeout
    ) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(url))
                .timeout(timeout)
                .header("Accept", "application/json")
                .method(method, HttpRequest.BodyPublishers.noBody());
        applyAuthHeaders(builder, cfg);
        return httpClient.send(builder.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
    }

    private static void applyAuthHeaders(HttpRequest.Builder builder, EffectiveConfig cfg) {
        if (cfg.apiKey() == null || cfg.apiKey().isBlank()) {
            return;
        }
        builder.header("Authorization", "Token " + cfg.apiKey());
        if (!cfg.isCloud()) {
            builder.header("X-API-Key", cfg.apiKey());
        }
    }

    private static String buildUserScopeQuery(EffectiveConfig cfg, String userId) {
        StringBuilder sb = new StringBuilder();
        sb.append("user_id=").append(URLEncoder.encode(userId, StandardCharsets.UTF_8));
        if (cfg.agentId() != null && !cfg.agentId().isBlank()) {
            sb.append("&agent_id=").append(URLEncoder.encode(cfg.agentId(), StandardCharsets.UTF_8));
        }
        if (cfg.isCloud()) {
            if (cfg.orgId() != null) {
                sb.append("&org_id=").append(URLEncoder.encode(cfg.orgId(), StandardCharsets.UTF_8));
            }
            if (cfg.projectId() != null) {
                sb.append("&project_id=").append(URLEncoder.encode(cfg.projectId(), StandardCharsets.UTF_8));
            }
        }
        return sb.toString();
    }

    /** 召回增强：把重排序 / 关键词混合检索 / 相似度阈值下发给 Mem0（Cloud v1、v2 搜索均支持）。 */
    private static void putRetrievalTuning(Map<String, Object> body, EffectiveConfig cfg) {
        if (cfg.rerank() != null) {
            body.put("rerank", cfg.rerank());
        }
        if (cfg.keywordSearch() != null) {
            body.put("keyword_search", cfg.keywordSearch());
        }
        if (cfg.scoreThreshold() != null) {
            body.put("threshold", cfg.scoreThreshold());
        }
    }

    /** 客户端侧相似度阈值过滤：自托管 Mem0 不支持服务端 threshold，Cloud 也再兜底一次。 */
    private static List<Mem0Record> applyScoreThreshold(List<Mem0Record> records, Double threshold) {
        if (threshold == null || threshold <= 0 || records.isEmpty()) {
            return records;
        }
        List<Mem0Record> kept = new ArrayList<>(records.size());
        for (Mem0Record rec : records) {
            if (rec.score() == null || rec.score() >= threshold) {
                kept.add(rec);
            }
        }
        return kept;
    }

    /** 读取 metadata.expires_at（毫秒数或 ISO 时间串），无法解析则视为不过期。 */
    static Long expiresAtOf(Map<String, Object> metadata) {
        if (metadata == null) {
            return null;
        }
        Object raw = metadata.get(META_EXPIRES_AT);
        if (raw instanceof Number n) {
            return n.longValue();
        }
        if (raw instanceof String str && !str.isBlank()) {
            long parsed = parseTimestamp(str, Long.MIN_VALUE);
            return parsed == Long.MIN_VALUE ? null : parsed;
        }
        return null;
    }

    // --- Response parsers ---

    private List<Mem0Record> parseRecords(String rawBody) {
        if (rawBody == null || rawBody.isBlank()) {
            return List.of();
        }
        try {
            JsonNode root = objectMapper.readTree(rawBody);
            JsonNode arr = extractArrayNode(root);
            if (arr == null || !arr.isArray()) {
                return List.of();
            }
            List<Mem0Record> out = new ArrayList<>();
            long now = System.currentTimeMillis();
            for (JsonNode item : arr) {
                if (!item.isObject()) {
                    continue;
                }
                String id = firstText(item, "id", "memory_id");
                String memory = firstText(item, "memory", "text", "data");
                if (memory == null || memory.isBlank()) {
                    continue;
                }
                Double score = item.has("score") && item.get("score").isNumber()
                        ? item.get("score").asDouble()
                        : null;

                Map<String, Object> metadata = new LinkedHashMap<>();
                JsonNode metaNode = item.path("metadata");
                if (metaNode.isObject()) {
                    metaNode.fields().forEachRemaining(e -> metadata.put(e.getKey(), jsonToSimpleObject(e.getValue())));
                }

                String category = null;
                if (metadata.get("category") instanceof String s && !s.isBlank()) {
                    category = BotMemoryService.normalizeOptionalCategory(s);
                }
                if (category == null && item.path("categories").isArray() && !item.path("categories").isEmpty()) {
                    String mapped = mapMem0Category(item.path("categories").get(0).asText(""));
                    if (mapped != null) {
                        category = mapped;
                    }
                }
                if (category == null) {
                    category = "fact";
                }

                List<String> tags = new ArrayList<>();
                if (metadata.get("tags") instanceof List<?> rawTags) {
                    for (Object t : rawTags) {
                        if (t != null && !String.valueOf(t).isBlank()) {
                            tags.add(String.valueOf(t).trim());
                        }
                    }
                } else if (item.path("categories").isArray()) {
                    for (JsonNode c : item.path("categories")) {
                        if (c.isTextual() && !c.asText().isBlank()) {
                            tags.add(c.asText().trim());
                        }
                    }
                }

                String scopeProjectId = metadata.get("scope_project_id") instanceof String sp && !sp.isBlank()
                        ? sp.trim()
                        : null;
                String localId = metadata.get("local_id") instanceof String lid && !lid.isBlank()
                        ? lid.trim()
                        : null;

                long createdAt = parseTimestamp(firstText(item, "created_at", "createdAt"), now);
                long updatedAt = parseTimestamp(firstText(item, "updated_at", "updatedAt"), createdAt);

                Long expiresAt = expiresAtOf(metadata);
                if (expiresAt != null && expiresAt <= now) {
                    continue;
                }

                out.add(new Mem0Record(
                        id != null && !id.isBlank() ? id.trim() : "unknown",
                        memory.trim(),
                        score,
                        category,
                        Collections.unmodifiableList(tags),
                        scopeProjectId,
                        localId,
                        metadata,
                        createdAt,
                        updatedAt
                ));
            }
            return out;
        } catch (Exception ex) {
            log.debug("[cca-mem0] failed to parse response: {}", ex.getMessage());
            return List.of();
        }
    }

    private Mem0AddResult parseAddResult(String rawBody) {
        if (rawBody == null || rawBody.isBlank()) {
            return new Mem0AddResult(true, 0, 0, 0, List.of(), null);
        }
        try {
            JsonNode root = objectMapper.readTree(rawBody);
            JsonNode arr = extractArrayNode(root);
            if (arr == null || !arr.isArray()) {
                // 异步事件模式，如 {"event_id": "...", "status": "PENDING"}
                String eventId = firstText(root, "event_id", "id");
                return new Mem0AddResult(true, 1, 0, 0, eventId != null ? List.of(eventId) : List.of(), null);
            }
            int added = 0;
            int updated = 0;
            int deleted = 0;
            List<String> ids = new ArrayList<>();
            for (JsonNode item : arr) {
                if (!item.isObject()) {
                    continue;
                }
                String id = firstText(item, "id", "memory_id");
                if (id != null && !id.isBlank()) {
                    ids.add(id.trim());
                }
                String event = firstText(item, "event", "status");
                String upper = event != null ? event.toUpperCase(Locale.ROOT) : "ADD";
                if ("UPDATE".equals(upper)) {
                    updated++;
                } else if ("DELETE".equals(upper)) {
                    deleted++;
                } else if (!"NONE".equals(upper) && !"NOOP".equals(upper)) {
                    added++;
                }
            }
            return new Mem0AddResult(true, added, updated, deleted, ids, null);
        } catch (Exception ex) {
            return new Mem0AddResult(true, 0, 0, 0, List.of(), null);
        }
    }

    private static JsonNode extractArrayNode(JsonNode root) {
        if (root == null) {
            return null;
        }
        if (root.isArray()) {
            return root;
        }
        if (root.has("results") && root.get("results").isArray()) {
            return root.get("results");
        }
        if (root.has("memories") && root.get("memories").isArray()) {
            return root.get("memories");
        }
        if (root.has("data") && root.get("data").isArray()) {
            return root.get("data");
        }
        return null;
    }

    private static String mapMem0Category(String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        String lower = raw.trim().toLowerCase(Locale.ROOT);
        if (lower.contains("pref") || lower.contains("style") || lower.contains("habit")) {
            return "preference";
        }
        if (lower.contains("profile") || lower.contains("personal") || lower.contains("bio") || lower.contains("identity")) {
            return "profile";
        }
        if (lower.contains("project") || lower.contains("work") || lower.contains("code") || lower.contains("tech")) {
            return "project";
        }
        if (lower.contains("task") || lower.contains("todo") || lower.contains("plan") || lower.contains("goal")) {
            return "task";
        }
        return "fact";
    }

    private static Object jsonToSimpleObject(JsonNode node) {
        if (node == null || node.isNull()) {
            return null;
        }
        if (node.isTextual()) {
            return node.asText();
        }
        if (node.isBoolean()) {
            return node.asBoolean();
        }
        if (node.isNumber()) {
            return node.numberValue();
        }
        if (node.isArray()) {
            List<Object> list = new ArrayList<>();
            for (JsonNode child : node) {
                list.add(jsonToSimpleObject(child));
            }
            return list;
        }
        if (node.isObject()) {
            Map<String, Object> map = new LinkedHashMap<>();
            node.fields().forEachRemaining(e -> map.put(e.getKey(), jsonToSimpleObject(e.getValue())));
            return map;
        }
        return node.asText();
    }

    private static long parseTimestamp(String raw, long fallback) {
        if (raw == null || raw.isBlank()) {
            return fallback;
        }
        String s = raw.trim();
        try {
            return Instant.parse(s).toEpochMilli();
        } catch (Exception ignored) {
        }
        try {
            return OffsetDateTime.parse(s).toInstant().toEpochMilli();
        } catch (Exception ignored) {
        }
        try {
            return LocalDateTime.parse(s).toInstant(ZoneOffset.UTC).toEpochMilli();
        } catch (Exception ignored) {
        }
        try {
            return Long.parseLong(s);
        } catch (Exception ignored) {
            return fallback;
        }
    }

    private static String normalizeMode(String rawMode, String baseUrl) {
        if (rawMode != null && !rawMode.isBlank()) {
            return "self_hosted".equalsIgnoreCase(rawMode.trim()) ? "self_hosted" : "cloud";
        }
        if (baseUrl != null && !baseUrl.isBlank() && !baseUrl.toLowerCase(Locale.ROOT).contains("api.mem0.ai")) {
            return "self_hosted";
        }
        return "cloud";
    }

    private static String normalizeBaseUrl(String rawBaseUrl, String mode) {
        String trimmed = trimToNull(rawBaseUrl);
        if (trimmed == null) {
            return "self_hosted".equals(mode) ? DEFAULT_SELF_HOSTED_BASE_URL : DEFAULT_CLOUD_BASE_URL;
        }
        return trimmed.replaceAll("/+$", "");
    }

    private static int clampTopK(Integer value) {
        if (value == null) {
            return DEFAULT_TOP_K;
        }
        return Math.max(1, Math.min(20, value));
    }

    private static Integer parseIntOrNull(String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        try {
            return Integer.parseInt(raw.trim());
        } catch (NumberFormatException ex) {
            return null;
        }
    }

    private static Boolean parseBooleanOrNull(String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        String v = raw.trim();
        if ("1".equals(v) || "true".equalsIgnoreCase(v)) {
            return Boolean.TRUE;
        }
        if ("0".equals(v) || "false".equalsIgnoreCase(v)) {
            return Boolean.FALSE;
        }
        return null;
    }

    private static Double parseDoubleOrNull(String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        try {
            return Double.parseDouble(raw.trim());
        } catch (NumberFormatException ex) {
            return null;
        }
    }

    private static Double clampThreshold(Double value) {
        if (value == null || value.isNaN()) {
            return null;
        }
        return Math.max(0.0, Math.min(1.0, value));
    }

    private static String firstText(JsonNode node, String... keys) {
        for (String key : keys) {
            if (node.has(key) && node.get(key).isTextual()) {
                String v = node.get(key).asText().trim();
                if (!v.isEmpty()) {
                    return v;
                }
            }
        }
        return null;
    }

    private static String trimToNull(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static String encodePath(String segment) {
        return URLEncoder.encode(segment, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private static String snippet(String raw) {
        if (raw == null || raw.isBlank()) {
            return "";
        }
        String compact = raw.replaceAll("\\s+", " ").trim();
        return compact.length() > 200 ? compact.substring(0, 200) + "…" : compact;
    }
}
