package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.persistence.entity.BotMemoryEntity;
import cn.nolaurence.proxy.agent.persistence.entity.BotMemoryEpisodeEntity;
import cn.nolaurence.proxy.agent.persistence.mapper.BotMemoryEpisodeMapper;
import cn.nolaurence.proxy.agent.persistence.mapper.BotMemoryMapper;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 个人助手四级记忆系统的核心存储、L1 核心画像拼装与混合检索引擎。
 *
 * <p>设计要点（借鉴 Mem0 数据与生命周期语义，零外部向量库依赖）：
 * <ul>
 *   <li>L1 核心常驻记忆：由 pinned + 高权重 profile/preference/task 动态渲染，告别滚雪球摘要衰减。</li>
 *   <li>L2 原子记忆库：按 category / scopeProjectId / tags / importance / expiresAt 独立治理，支持 superseded 版本链。</li>
 *   <li>L3 情节归档：记录 48h 压缩后的时间线主题与摘要，支持目录索引与按需检索。</li>
 *   <li>检索打分：中英文混合分词（英文词元 + CJK 一元/二元）+ 标签加权 + 工作区加权 + 时间衰减 + 重要度与热度。</li>
 * </ul>
 */
@Service
public class BotMemoryService {

    private static final Logger log = LoggerFactory.getLogger(BotMemoryService.class);

    public static final Set<String> VALID_CATEGORIES = Set.of("profile", "preference", "project", "fact", "task");
    public static final Set<String> VALID_SOURCES = Set.of("explicit", "extracted", "compaction", "manual", "mem0");
    public static final Set<String> VALID_STATUSES = Set.of("active", "superseded", "archived");

    private static final int MAX_MEMORY_CONTENT_CHARS = 800;
    private static final int MAX_CORE_PROMPT_CHARS = 1800;
    private static final int MAX_RECALL_ITEMS = 6;
    private static final int MAX_MEM0_PROFILE_CHARS = 1200;
    private static final int MAX_EPISODE_INDEX_ITEMS = 5;
    private static final Pattern LATIN_TOKEN_PATTERN = Pattern.compile("[a-z0-9][a-z0-9_.-]{1,40}");
    private static final DateTimeFormatter SHORT_DATE_FMT =
            DateTimeFormatter.ofPattern("MM-dd").withZone(BotLlmService.resolveAppZone());
    private static final DateTimeFormatter DATE_TIME_FMT =
            DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm").withZone(BotLlmService.resolveAppZone());

    private final BotMemoryMapper memoryMapper;
    private final BotMemoryEpisodeMapper episodeMapper;
    private final BotStoreService botStore;
    private final AppStoreService appStore;
    private final BotMem0Service mem0Service;
    private final ObjectMapper objectMapper;
    private final ExecutorService mem0MirrorExecutor = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "bot-mem0-mirror");
        t.setDaemon(true);
        return t;
    });

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record BotMemoryDto(
            String id,
            String userId,
            String category,
            String scopeProjectId,
            String scopeProjectName,
            String content,
            List<String> tags,
            String source,
            int importance,
            boolean pinned,
            String status,
            String supersededBy,
            Long expiresAt,
            long accessCount,
            Long lastAccessedAt,
            long createdAt,
            long updatedAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record BotMemoryEpisodeDto(
            String id,
            String userId,
            long periodStart,
            long periodEnd,
            String title,
            String summary,
            int messageCount,
            List<String> relatedProjectIds,
            List<String> relatedThreadIds,
            long createdAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record BotMemoryStatsDto(
            int activeCount,
            int pinnedCount,
            int episodeCount,
            boolean autoExtract,
            BotMem0Service.Mem0StatusDto mem0
    ) {
    }

    public record MemoriesWithMem0(
            List<BotMemoryDto> memories,
            BotMem0Service.Mem0StatusDto mem0Status
    ) {
    }

    public record CreateMemoryInput(
            String content,
            String category,
            String scopeProjectId,
            List<String> tags,
            String source,
            Integer importance,
            Boolean pinned,
            Long expiresAt
    ) {
    }

    public record UpdateMemoryInput(
            String content,
            String category,
            String scopeProjectId,
            boolean clearScopeProject,
            List<String> tags,
            Integer importance,
            Boolean pinned,
            String status,
            Long expiresAt,
            boolean clearExpiresAt
    ) {
    }

    public record CreateEpisodeInput(
            long periodStart,
            long periodEnd,
            String title,
            String summary,
            int messageCount,
            List<String> relatedProjectIds,
            List<String> relatedThreadIds
    ) {
    }

    public record ScoredMemory(BotMemoryDto memory, double score) {
    }

    public BotMemoryService(
            BotMemoryMapper memoryMapper,
            BotMemoryEpisodeMapper episodeMapper,
            BotStoreService botStore,
            AppStoreService appStore,
            BotMem0Service mem0Service,
            ObjectMapper objectMapper
    ) {
        this.memoryMapper = memoryMapper;
        this.episodeMapper = episodeMapper;
        this.botStore = botStore;
        this.appStore = appStore;
        this.mem0Service = mem0Service;
        this.objectMapper = objectMapper;
    }

    @PreDestroy
    void shutdown() {
        mem0MirrorExecutor.shutdownNow();
    }

    public List<BotMemoryDto> listMemories(
            String userId,
            String category,
            String status,
            String projectId,
            String query,
            boolean includeExpired
    ) {
        long now = System.currentTimeMillis();
        String normStatus = normalizeOptionalStatus(status);
        List<BotMemoryEntity> raw = normStatus != null
                ? memoryMapper.selectByUserIdAndStatus(userId, normStatus)
                : memoryMapper.selectByUserId(userId);
        Map<String, String> projectNames = loadProjectNames();

        String normCat = normalizeOptionalCategory(category);
        String normProject = projectId != null && !projectId.isBlank() ? projectId.trim() : null;

        List<BotMemoryDto> filtered = new ArrayList<>();
        for (BotMemoryEntity e : raw) {
            if (!includeExpired && isExpired(e, now)) {
                continue;
            }
            if (normCat != null && !normCat.equals(e.getCategory())) {
                continue;
            }
            if (normProject != null && !normProject.equals(e.getScopeProjectId())) {
                continue;
            }
            filtered.add(toMemoryDto(e, projectNames));
        }

        if (query != null && !query.isBlank()) {
            return rankMemories(filtered, query, normProject, now, filtered.size()).stream()
                    .map(ScoredMemory::memory)
                    .toList();
        }
        return filtered;
    }

    /**
     * 列出用户记忆并合并 Mem0 语义记忆库中的远端条目（自动去重已镜像的本地条目）。
     */
    public MemoriesWithMem0 listMemoriesWithMem0(
            String userId,
            String category,
            String status,
            String projectId,
            String query,
            boolean includeExpired
    ) {
        List<BotMemoryDto> local = listMemories(userId, category, status, projectId, query, includeExpired);
        if (!mem0Service.isActive()) {
            return new MemoriesWithMem0(local, mem0Service.getStatus(null, null));
        }

        String normStatus = normalizeOptionalStatus(status);
        if (normStatus != null && !"active".equals(normStatus)) {
            return new MemoriesWithMem0(local, mem0Service.getStatus(null, null));
        }

        String normCat = normalizeOptionalCategory(category);
        String normProject = projectId != null && !projectId.isBlank() ? projectId.trim() : null;
        Map<String, String> projectNames = loadProjectNames();

        Set<String> localIds = new HashSet<>();
        Set<String> localDedup = new HashSet<>();
        for (BotMemoryDto m : listMemories(userId, null, "active", null, null, false)) {
            localIds.add(m.id());
            localDedup.add(normalizeForDedup(m.content()));
        }

        try {
            List<BotMem0Service.Mem0Record> remote = (query != null && !query.isBlank())
                    ? mem0Service.searchMemories(userId, query, 20)
                    : mem0Service.listMemories(userId);
            List<BotMemoryDto> merged = new ArrayList<>(local);
            int remoteVisibleCount = 0;
            for (BotMem0Service.Mem0Record rec : remote) {
                if (rec.localId() != null && localIds.contains(rec.localId())) {
                    continue;
                }
                if (localDedup.contains(normalizeForDedup(rec.memory()))) {
                    continue;
                }
                remoteVisibleCount++;
                if (normCat != null && !normCat.equals(rec.category())) {
                    continue;
                }
                if (normProject != null && !normProject.equals(rec.scopeProjectId())) {
                    continue;
                }
                merged.add(toMem0MemoryDto(userId, rec, projectNames));
            }
            return new MemoriesWithMem0(merged, mem0Service.getStatus(remoteVisibleCount, null));
        } catch (Exception ex) {
            log.warn("[cca-mem0] listMemoriesWithMem0 degraded to local for {}: {}", userId, ex.getMessage());
            String err = ex.getMessage() != null ? ex.getMessage() : "无法连接 Mem0 服务";
            return new MemoriesWithMem0(local, mem0Service.getStatus(null, err));
        }
    }

    public BotMemoryDto getMemory(String userId, String memoryId) {
        if (memoryId == null || memoryId.isBlank()) {
            return null;
        }
        BotMemoryEntity e = memoryMapper.selectById(memoryId.trim());
        if (e == null || !userId.equals(e.getUserId())) {
            return null;
        }
        return toMemoryDto(e, loadProjectNames());
    }

    public BotMemoryDto createMemory(String userId, CreateMemoryInput input) {
        if (input == null || input.content() == null || input.content().isBlank()) {
            throw new IllegalArgumentException("记忆内容不能为空");
        }
        String content = sanitizeContent(input.content());
        String category = normalizeCategory(input.category());
        String source = normalizeSource(input.source());
        String scopeProjectId = normalizeProjectScope(userId, input.scopeProjectId());
        List<String> tags = normalizeTags(input.tags());
        int importance = clampImportance(input.importance());
        boolean pinned = Boolean.TRUE.equals(input.pinned());
        long now = System.currentTimeMillis();

        BotMemoryEntity entity = new BotMemoryEntity();
        entity.setId("bot_mem_" + UUID.randomUUID());
        entity.setUserId(userId);
        entity.setCategory(category);
        entity.setScopeProjectId(scopeProjectId);
        entity.setContent(content);
        entity.setTags(writeJsonList(tags));
        entity.setSource(source);
        entity.setImportance(importance);
        entity.setPinned(pinned);
        entity.setStatus("active");
        entity.setSupersededBy(null);
        entity.setExpiresAt(input.expiresAt());
        entity.setAccessCount(0);
        entity.setLastAccessedAt(null);
        entity.setCreatedAt(now);
        entity.setUpdatedAt(now);

        memoryMapper.upsert(entity);
        if (mem0Service.isActive() && ("explicit".equals(source) || "manual".equals(source))) {
            Map<String, Object> meta = buildMem0Metadata(entity.getId(), category, scopeProjectId, tags);
            mem0MirrorExecutor.submit(() -> {
                try {
                    mem0Service.addDirectMemory(userId, content, meta, entity.getExpiresAt());
                } catch (Exception ex) {
                    log.debug("[cca-mem0] async mirror skipped for {}: {}", entity.getId(), ex.getMessage());
                }
            });
        }
        publishMemoryUpdated(userId);
        return toMemoryDto(entity, loadProjectNames());
    }

    public BotMemoryDto updateMemory(String userId, String memoryId, UpdateMemoryInput input) {
        if (BotMem0Service.isMem0Id(memoryId)) {
            if (input == null || input.content() == null || input.content().isBlank()) {
                throw new IllegalArgumentException("Mem0 记忆仅支持修改内容，且内容不能为空");
            }
            String content = sanitizeContent(input.content());
            String category = normalizeCategory(input.category());
            String scopeProjectId = input.clearScopeProject()
                    ? null
                    : normalizeProjectScope(userId, input.scopeProjectId());
            List<String> tags = normalizeTags(input.tags());
            Map<String, Object> meta = buildMem0Metadata(null, category, scopeProjectId, tags);
            if (!mem0Service.updateMemory(memoryId, content, meta)) {
                throw new IllegalArgumentException("Mem0 记忆条目更新失败或不存在");
            }
            publishMemoryUpdated(userId);
            long now = System.currentTimeMillis();
            Map<String, String> projectNames = loadProjectNames();
            return new BotMemoryDto(
                    memoryId.trim(),
                    userId,
                    category,
                    scopeProjectId,
                    scopeProjectId != null ? projectNames.get(scopeProjectId) : null,
                    content,
                    tags,
                    "mem0",
                    3,
                    false,
                    "active",
                    null,
                    null,
                    0,
                    null,
                    now,
                    now
            );
        }
        BotMemoryEntity existing = requireOwnedMemory(userId, memoryId);
        if (input == null) {
            return toMemoryDto(existing, loadProjectNames());
        }
        if (input.content() != null) {
            if (input.content().isBlank()) {
                throw new IllegalArgumentException("记忆内容不能为空");
            }
            existing.setContent(sanitizeContent(input.content()));
        }
        if (input.category() != null && !input.category().isBlank()) {
            existing.setCategory(normalizeCategory(input.category()));
        }
        if (input.clearScopeProject()) {
            existing.setScopeProjectId(null);
        } else if (input.scopeProjectId() != null) {
            existing.setScopeProjectId(normalizeProjectScope(userId, input.scopeProjectId()));
        }
        if (input.tags() != null) {
            existing.setTags(writeJsonList(normalizeTags(input.tags())));
        }
        if (input.importance() != null) {
            existing.setImportance(clampImportance(input.importance()));
        }
        if (input.pinned() != null) {
            existing.setPinned(input.pinned());
        }
        if (input.status() != null && !input.status().isBlank()) {
            String nextStatus = normalizeOptionalStatus(input.status());
            if (nextStatus == null) {
                throw new IllegalArgumentException("无效的记忆状态: " + input.status());
            }
            existing.setStatus(nextStatus);
        }
        if (input.clearExpiresAt()) {
            existing.setExpiresAt(null);
        } else if (input.expiresAt() != null) {
            existing.setExpiresAt(input.expiresAt());
        }
        existing.setUpdatedAt(System.currentTimeMillis());
        memoryMapper.upsert(existing);
        publishMemoryUpdated(userId);
        return toMemoryDto(existing, loadProjectNames());
    }

    /**
     * 版本覆盖式更新（Mem0 风格冲突消解）：创建新版本 active 记忆，同时将旧记忆标记为 superseded。
     */
    public BotMemoryDto supersedeMemory(String userId, String oldMemoryId, CreateMemoryInput nextInput) {
        if (BotMem0Service.isMem0Id(oldMemoryId)) {
            return updateMemory(userId, oldMemoryId, new UpdateMemoryInput(
                    nextInput.content(),
                    nextInput.category(),
                    nextInput.scopeProjectId(),
                    false,
                    nextInput.tags(),
                    nextInput.importance(),
                    nextInput.pinned(),
                    null,
                    nextInput.expiresAt(),
                    false
            ));
        }
        BotMemoryEntity existing = requireOwnedMemory(userId, oldMemoryId);
        String nextCategory = (nextInput.category() != null && !nextInput.category().isBlank())
                ? normalizeCategory(nextInput.category())
                : existing.getCategory();
        String nextProject = nextInput.scopeProjectId() != null
                ? normalizeProjectScope(userId, nextInput.scopeProjectId())
                : existing.getScopeProjectId();
        List<String> nextTags = (nextInput.tags() != null && !nextInput.tags().isEmpty())
                ? normalizeTags(nextInput.tags())
                : parseJsonList(existing.getTags());
        int nextImportance = nextInput.importance() != null
                ? clampImportance(nextInput.importance())
                : existing.getImportance();
        boolean nextPinned = nextInput.pinned() != null ? nextInput.pinned() : existing.isPinned();
        Long nextExpiresAt = nextInput.expiresAt() != null ? nextInput.expiresAt() : existing.getExpiresAt();

        long now = System.currentTimeMillis();
        BotMemoryEntity created = new BotMemoryEntity();
        created.setId("bot_mem_" + UUID.randomUUID());
        created.setUserId(userId);
        created.setCategory(nextCategory);
        created.setScopeProjectId(nextProject);
        created.setContent(sanitizeContent(nextInput.content()));
        created.setTags(writeJsonList(nextTags));
        created.setSource(normalizeSource(nextInput.source()));
        created.setImportance(nextImportance);
        created.setPinned(nextPinned);
        created.setStatus("active");
        created.setSupersededBy(null);
        created.setExpiresAt(nextExpiresAt);
        created.setAccessCount(0);
        created.setLastAccessedAt(null);
        created.setCreatedAt(now);
        created.setUpdatedAt(now);
        memoryMapper.upsert(created);

        existing.setStatus("superseded");
        existing.setSupersededBy(created.getId());
        existing.setPinned(false);
        existing.setUpdatedAt(now);
        memoryMapper.upsert(existing);

        publishMemoryUpdated(userId);
        return toMemoryDto(created, loadProjectNames());
    }

    public boolean archiveMemory(String userId, String memoryId) {
        return archiveMemory(userId, memoryId, null);
    }

    /**
     * 归档 / 遗忘一条记忆，可附带遗忘原因（Mem0 记忆会把原因写入审计日志）。
     */
    public boolean archiveMemory(String userId, String memoryId, String reason) {
        if (BotMem0Service.isMem0Id(memoryId)) {
            boolean ok = mem0Service.deleteMemory(memoryId, reason);
            if (ok) {
                publishMemoryUpdated(userId);
            }
            return ok;
        }
        BotMemoryEntity existing = memoryMapper.selectById(memoryId);
        if (existing == null || !userId.equals(existing.getUserId())) {
            return false;
        }
        existing.setStatus("archived");
        existing.setPinned(false);
        existing.setUpdatedAt(System.currentTimeMillis());
        memoryMapper.upsert(existing);
        publishMemoryUpdated(userId);
        return true;
    }

    public boolean deleteMemory(String userId, String memoryId, boolean hardDelete) {
        if (BotMem0Service.isMem0Id(memoryId)) {
            boolean ok = mem0Service.deleteMemory(memoryId);
            if (ok) {
                publishMemoryUpdated(userId);
            }
            return ok;
        }
        BotMemoryEntity existing = memoryMapper.selectById(memoryId);
        if (existing == null || !userId.equals(existing.getUserId())) {
            return false;
        }
        if (hardDelete) {
            memoryMapper.deleteById(memoryId);
        } else {
            existing.setStatus("archived");
            existing.setPinned(false);
            existing.setUpdatedAt(System.currentTimeMillis());
            memoryMapper.upsert(existing);
        }
        publishMemoryUpdated(userId);
        return true;
    }

    /**
     * 恢复被软归档（archived）或被替代（superseded）的记忆条目（对应 DS-Bot 记忆整理可撤销语义）。
     */
    public BotMemoryDto restoreMemory(String userId, String memoryId) {
        if (BotMem0Service.isMem0Id(memoryId)) {
            throw new IllegalArgumentException("远端 Mem0 记忆不支持撤销恢复");
        }
        BotMemoryEntity existing = memoryMapper.selectById(memoryId);
        if (existing == null || !userId.equals(existing.getUserId())) {
            throw new IllegalArgumentException("记忆条目不存在");
        }
        existing.setStatus("active");
        existing.setSupersededBy(null);
        existing.setUpdatedAt(System.currentTimeMillis());
        memoryMapper.upsert(existing);
        publishMemoryUpdated(userId);
        return toMemoryDto(existing, loadProjectNames());
    }

    /**
     * 列出当前用户可恢复的软归档 / 已替代记忆条目（按更新时间倒序）。
     */
    public List<BotMemoryDto> listArchivedMemories(String userId, int limit) {
        int cap = Math.max(1, Math.min(limit, 100));
        Map<String, String> projectNames = loadProjectNames();
        List<BotMemoryEntity> archived = new ArrayList<>();
        archived.addAll(memoryMapper.selectByUserIdAndStatus(userId, "archived"));
        archived.addAll(memoryMapper.selectByUserIdAndStatus(userId, "superseded"));
        archived.sort(Comparator.comparingLong(BotMemoryEntity::getUpdatedAt).reversed());
        return archived.stream()
                .limit(cap)
                .map(e -> toMemoryDto(e, projectNames))
                .toList();
    }

    public List<BotMemoryEpisodeDto> listEpisodes(String userId) {
        return episodeMapper.selectByUserId(userId).stream()
                .map(this::toEpisodeDto)
                .toList();
    }

    public BotMemoryEpisodeDto createEpisode(String userId, CreateEpisodeInput input) {
        long now = System.currentTimeMillis();
        String title = input.title() != null && !input.title().isBlank()
                ? input.title().trim()
                : "历史对话归档 (" + SHORT_DATE_FMT.format(Instant.ofEpochMilli(input.periodStart())) + ")";
        if (title.length() > 190) {
            title = title.substring(0, 190);
        }
        BotMemoryEpisodeEntity entity = new BotMemoryEpisodeEntity();
        entity.setId("bot_ep_" + UUID.randomUUID());
        entity.setUserId(userId);
        entity.setPeriodStart(input.periodStart());
        entity.setPeriodEnd(input.periodEnd());
        entity.setTitle(title);
        entity.setSummary(input.summary() != null ? input.summary().trim() : "");
        entity.setMessageCount(Math.max(0, input.messageCount()));
        entity.setRelatedProjectIds(writeJsonList(normalizeTags(input.relatedProjectIds())));
        entity.setRelatedThreadIds(writeJsonList(normalizeTags(input.relatedThreadIds())));
        entity.setCreatedAt(now);
        episodeMapper.upsert(entity);
        publishMemoryUpdated(userId);
        return toEpisodeDto(entity);
    }

    public boolean deleteEpisode(String userId, String episodeId) {
        BotMemoryEpisodeEntity existing = episodeMapper.selectById(episodeId);
        if (existing == null || !userId.equals(existing.getUserId())) {
            return false;
        }
        episodeMapper.deleteById(episodeId);
        publishMemoryUpdated(userId);
        return true;
    }

    public void clearAllMemory(String userId) {
        memoryMapper.deleteByUserId(userId);
        episodeMapper.deleteByUserId(userId);
        if (mem0Service.isActive()) {
            mem0Service.deleteAllUserMemories(userId);
        }
        publishMemoryUpdated(userId);
    }

    public BotMemoryStatsDto getMemoryStats(String userId, boolean autoExtract) {
        return getMemoryStats(userId, autoExtract, mem0Service.getStatus(null, null));
    }

    public BotMemoryStatsDto getMemoryStats(
            String userId,
            boolean autoExtract,
            BotMem0Service.Mem0StatusDto mem0Status
    ) {
        long now = System.currentTimeMillis();
        List<BotMemoryEntity> active = memoryMapper.selectByUserIdAndStatus(userId, "active");
        int activeCount = 0;
        int pinnedCount = 0;
        for (BotMemoryEntity e : active) {
            if (isExpired(e, now)) {
                continue;
            }
            activeCount++;
            if (e.isPinned()) {
                pinnedCount++;
            }
        }
        int episodeCount = episodeMapper.selectByUserId(userId).size();
        return new BotMemoryStatsDto(activeCount, pinnedCount, episodeCount, autoExtract, mem0Status);
    }

    /**
     * 混合检索 L2 原子记忆（支持中文/英文分词 + 标签 + 工作区加权 + 时间衰减 + 重要度与热度）。
     */
    public List<ScoredMemory> searchMemories(
            String userId,
            String query,
            String category,
            String projectId,
            int limit,
            boolean recordAccess
    ) {
        long now = System.currentTimeMillis();
        int maxResults = Math.max(1, Math.min(limit <= 0 ? 8 : limit, 30));
        List<BotMemoryDto> candidates = listMemories(userId, category, "active", projectId, null, false);
        List<ScoredMemory> ranked = candidates.isEmpty()
                ? new ArrayList<>()
                : new ArrayList<>(rankMemories(candidates, query, projectId, now, maxResults));
        if (recordAccess && !ranked.isEmpty()) {
            List<String> hitIds = ranked.stream().map(s -> s.memory().id()).toList();
            try {
                memoryMapper.incrementAccessCount(userId, hitIds, now);
            } catch (Exception ignored) {
                // non-critical telemetry
            }
        }

        // 合并 Mem0 语义向量召回结果（按本地 ID 与内容去重）
        if (mem0Service.isActive() && query != null && !query.isBlank()) {
            String normCat = normalizeOptionalCategory(category);
            String normProject = projectId != null && !projectId.isBlank() ? projectId.trim() : null;
            Set<String> seenIds = new HashSet<>();
            Set<String> seenDedup = new HashSet<>();
            for (ScoredMemory s : ranked) {
                seenIds.add(s.memory().id());
                seenDedup.add(normalizeForDedup(s.memory().content()));
            }
            Map<String, String> projectNames = loadProjectNames();
            List<BotMem0Service.Mem0Record> remote = mem0Service.searchMemories(userId, query, maxResults);
            for (BotMem0Service.Mem0Record rec : remote) {
                if (rec.localId() != null && seenIds.contains(rec.localId())) {
                    continue;
                }
                if (seenDedup.contains(normalizeForDedup(rec.memory()))) {
                    continue;
                }
                if (normCat != null && !normCat.equals(rec.category())) {
                    continue;
                }
                if (normProject != null && !normProject.equals(rec.scopeProjectId())) {
                    continue;
                }
                BotMemoryDto dto = toMem0MemoryDto(userId, rec, projectNames);
                double score = rec.score() != null ? rec.score() : 0.8;
                ranked.add(new ScoredMemory(dto, score));
                seenDedup.add(normalizeForDedup(rec.memory()));
                if (ranked.size() >= maxResults) {
                    break;
                }
            }
        }
        return ranked;
    }

    /**
     * 检索 L3 情节归档日志。
     */
    public List<BotMemoryEpisodeDto> searchEpisodes(String userId, String query, int limit) {
        int maxResults = Math.max(1, Math.min(limit <= 0 ? 5 : limit, 20));
        List<BotMemoryEpisodeDto> all = listEpisodes(userId);
        if (all.isEmpty()) {
            return List.of();
        }
        if (query == null || query.isBlank()) {
            return all.subList(0, Math.min(maxResults, all.size()));
        }
        QueryTokens qTokens = tokenize(query);
        record ScoredEp(BotMemoryEpisodeDto ep, double score) {}
        List<ScoredEp> scored = new ArrayList<>();
        for (BotMemoryEpisodeDto ep : all) {
            double titleScore = lexicalScore(qTokens, ep.title()) * 1.8;
            double bodyScore = lexicalScore(qTokens, ep.summary());
            double total = titleScore + bodyScore;
            if (total > 0.0) {
                scored.add(new ScoredEp(ep, total));
            }
        }
        scored.sort(Comparator.comparingDouble(ScoredEp::score).reversed()
                .thenComparing(s -> s.ep().periodEnd(), Comparator.reverseOrder()));
        return scored.stream().limit(maxResults).map(ScoredEp::ep).toList();
    }

    /**
     * 拼装注入 System Prompt 的多级记忆上下文（L1 核心常驻 + L2 本轮自动召回 + L3 归档目录 + 旧版兼容摘要）。
     */
    public String buildMemoryPromptContext(String userId, String currentUserQuery, String legacySummary) {
        long now = System.currentTimeMillis();
        List<BotMemoryDto> active = listMemories(userId, null, "active", null, null, false);
        List<BotMemoryEpisodeDto> episodes = listEpisodes(userId);

        StringBuilder out = new StringBuilder();
        Set<String> includedIds = new HashSet<>();

        // 1. L1 核心画像与规则（pinned + 高权重 profile/preference/task）
        List<BotMemoryDto> coreCandidates = new ArrayList<>(active);
        coreCandidates.sort(Comparator
                .comparing(BotMemoryDto::pinned).reversed()
                .thenComparingInt(m -> categoryPriority(m.category()))
                .thenComparingInt(BotMemoryDto::importance).reversed()
                .thenComparingLong(BotMemoryDto::updatedAt).reversed());

        List<BotMemoryDto> profileAndPref = new ArrayList<>();
        List<BotMemoryDto> activeTasks = new ArrayList<>();
        List<BotMemoryDto> pinnedProjectsAndFacts = new ArrayList<>();

        int charUsed = 0;
        int overflowCount = 0;
        for (BotMemoryDto m : coreCandidates) {
            boolean coreEligible = m.pinned()
                    || "profile".equals(m.category())
                    || "preference".equals(m.category())
                    || "task".equals(m.category())
                    || (m.importance() >= 4 && ("project".equals(m.category()) || "fact".equals(m.category())));
            if (!coreEligible) {
                continue;
            }
            String line = formatMemoryLine(m);
            if (!m.pinned() && charUsed + line.length() + 2 > MAX_CORE_PROMPT_CHARS && !includedIds.isEmpty()) {
                overflowCount++;
                continue;
            }
            charUsed += line.length() + 2;
            includedIds.add(m.id());
            if ("profile".equals(m.category()) || "preference".equals(m.category())) {
                profileAndPref.add(m);
            } else if ("task".equals(m.category())) {
                activeTasks.add(m);
            } else {
                pinnedProjectsAndFacts.add(m);
            }
        }

        if (!profileAndPref.isEmpty() || !activeTasks.isEmpty() || !pinnedProjectsAndFacts.isEmpty()) {
            out.append("【L1 核心长期记忆（常驻）】\n");
            if (!profileAndPref.isEmpty()) {
                out.append("用户画像与偏好：\n");
                for (BotMemoryDto m : profileAndPref) {
                    out.append(formatMemoryLine(m)).append("\n");
                }
            }
            if (!activeTasks.isEmpty()) {
                out.append("进行中的事项：\n");
                for (BotMemoryDto m : activeTasks) {
                    out.append(formatMemoryLine(m)).append("\n");
                }
            }
            if (!pinnedProjectsAndFacts.isEmpty()) {
                out.append("核心项目与事实：\n");
                for (BotMemoryDto m : pinnedProjectsAndFacts) {
                    out.append(formatMemoryLine(m)).append("\n");
                }
            }
            if (overflowCount > 0) {
                out.append("（另有 ").append(overflowCount).append(" 条较早记忆未常驻，需要时可通过 memory_search 检索）\n");
            }
        }

        Set<String> includedDedup = new HashSet<>();
        for (BotMemoryDto m : profileAndPref) {
            includedDedup.add(normalizeForDedup(m.content()));
        }
        for (BotMemoryDto m : activeTasks) {
            includedDedup.add(normalizeForDedup(m.content()));
        }
        for (BotMemoryDto m : pinnedProjectsAndFacts) {
            includedDedup.add(normalizeForDedup(m.content()));
        }

        // 2. L2 本轮自动召回（按当前用户输入匹配非 L1 条目）
        if (currentUserQuery != null && !currentUserQuery.isBlank() && !active.isEmpty()) {
            List<BotMemoryDto> nonCore = active.stream()
                    .filter(m -> !includedIds.contains(m.id()))
                    .toList();
            if (!nonCore.isEmpty()) {
                List<ScoredMemory> recalled = rankMemories(nonCore, currentUserQuery, null, now, MAX_RECALL_ITEMS);
                if (!recalled.isEmpty()) {
                    if (!out.isEmpty()) {
                        out.append("\n");
                    }
                    out.append("【L2 本轮相关记忆召回】\n");
                    List<String> accessedIds = new ArrayList<>();
                    for (ScoredMemory s : recalled) {
                        out.append(formatMemoryLine(s.memory())).append("\n");
                        accessedIds.add(s.memory().id());
                        includedIds.add(s.memory().id());
                        includedDedup.add(normalizeForDedup(s.memory().content()));
                    }
                    try {
                        memoryMapper.incrementAccessCount(userId, accessedIds, now);
                    } catch (Exception ignored) {
                        // ignore
                    }
                }
            }
        }

        // 2.4 Mem0 用户画像（常驻，不依赖本轮输入；静态画像 + 动态画像，与本地 L1/L2 自动去重）
        appendMem0Profile(out, userId, includedIds, includedDedup);

        // 2.5 Mem0 语义记忆召回（与本地 L1/L2 自动去重）
        if (mem0Service.isActive() && currentUserQuery != null && !currentUserQuery.isBlank()) {
            List<BotMem0Service.Mem0Record> mem0Hits = mem0Service.searchMemories(userId, currentUserQuery, 0);
            if (!mem0Hits.isEmpty()) {
                Map<String, String> projectNames = loadProjectNames();
                List<BotMemoryDto> uniqueMem0 = new ArrayList<>();
                for (BotMem0Service.Mem0Record rec : mem0Hits) {
                    if (rec.localId() != null && includedIds.contains(rec.localId())) {
                        continue;
                    }
                    String dedupKey = normalizeForDedup(rec.memory());
                    if (includedDedup.contains(dedupKey)) {
                        continue;
                    }
                    includedDedup.add(dedupKey);
                    uniqueMem0.add(toMem0MemoryDto(userId, rec, projectNames));
                }
                if (!uniqueMem0.isEmpty()) {
                    if (!out.isEmpty()) {
                        out.append("\n");
                    }
                    out.append("【Mem0 语义记忆召回】\n");
                    for (BotMemoryDto dto : uniqueMem0) {
                        out.append(formatMemoryLine(dto)).append("\n");
                    }
                }
            }
        }

        // 3. L3 近期历史归档索引（目录式提示，按需通过 memory_search 细查）
        if (!episodes.isEmpty()) {
            if (!out.isEmpty()) {
                out.append("\n");
            }
            out.append("【L3 近期历史对话归档索引（可用 memory_search 检索详情）】\n");
            int limit = Math.min(MAX_EPISODE_INDEX_ITEMS, episodes.size());
            for (int i = 0; i < limit; i++) {
                BotMemoryEpisodeDto ep = episodes.get(i);
                out.append("- [")
                        .append(SHORT_DATE_FMT.format(Instant.ofEpochMilli(ep.periodStart())))
                        .append("~")
                        .append(SHORT_DATE_FMT.format(Instant.ofEpochMilli(ep.periodEnd())))
                        .append("] ")
                        .append(ep.title())
                        .append("（").append(ep.messageCount()).append(" 条对话）\n");
            }
        }

        // 4. 兼容旧版单坨 summary（仅在仍有历史残留时附带）
        if (legacySummary != null && !legacySummary.isBlank()) {
            if (!out.isEmpty()) {
                out.append("\n");
            }
            out.append("【早期历史记忆摘要】\n").append(legacySummary.trim()).append("\n");
        }

        return out.toString().trim();
    }

    /**
     * 为 Coding Agent 工作区任务提取相关的项目记忆与偏好片段（用于跨工作区联动）。
     */
    public String buildProjectMemorySnippet(String userId, String projectId, int limit) {
        if (userId == null || userId.isBlank() || projectId == null || projectId.isBlank()) {
            return "";
        }
        List<BotMemoryDto> scoped = listMemories(userId, null, "active", projectId, null, false);
        List<BotMemoryDto> prefs = listMemories(userId, "preference", "active", null, null, false);
        List<BotMemoryDto> combined = new ArrayList<>(scoped);
        for (BotMemoryDto p : prefs) {
            if (p.pinned() || p.importance() >= 4) {
                combined.add(p);
            }
        }
        if (combined.isEmpty()) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        int count = 0;
        for (BotMemoryDto m : combined) {
            if (count >= Math.max(1, limit)) {
                break;
            }
            sb.append("- [").append(categoryLabel(m.category())).append("] ").append(m.content()).append("\n");
            count++;
        }
        return sb.toString().trim();
    }

    /**
     * 追加 Mem0 用户画像段落。画像记忆每轮常驻注入，并登记进去重集合，避免后续 query 召回重复输出。
     */
    private void appendMem0Profile(
            StringBuilder out,
            String userId,
            Set<String> includedIds,
            Set<String> includedDedup
    ) {
        if (!mem0Service.isActive()) {
            return;
        }
        BotMem0Service.Mem0Profile profile = mem0Service.getUserProfile(userId);
        if (profile.isEmpty()) {
            return;
        }
        Map<String, String> projectNames = loadProjectNames();
        StringBuilder section = new StringBuilder();
        int[] budget = {MAX_MEM0_PROFILE_CHARS};
        appendProfileGroup(section, "长期画像与偏好：", profile.staticFacts(), userId, projectNames, includedIds, includedDedup, budget);
        appendProfileGroup(section, "近期动态：", profile.dynamicFacts(), userId, projectNames, includedIds, includedDedup, budget);
        if (section.isEmpty()) {
            return;
        }
        if (!out.isEmpty()) {
            out.append("\n");
        }
        out.append("【Mem0 用户画像（常驻）】\n").append(section);
    }

    private void appendProfileGroup(
            StringBuilder section,
            String title,
            List<BotMem0Service.Mem0Record> records,
            String userId,
            Map<String, String> projectNames,
            Set<String> includedIds,
            Set<String> includedDedup,
            int[] budget
    ) {
        StringBuilder group = new StringBuilder();
        for (BotMem0Service.Mem0Record rec : records) {
            if (rec.localId() != null && includedIds.contains(rec.localId())) {
                continue;
            }
            String dedupKey = normalizeForDedup(rec.memory());
            if (includedDedup.contains(dedupKey)) {
                continue;
            }
            String line = formatMemoryLine(toMem0MemoryDto(userId, rec, projectNames));
            if (budget[0] - line.length() - 1 < 0 && !group.isEmpty()) {
                break;
            }
            budget[0] -= line.length() + 1;
            includedDedup.add(dedupKey);
            group.append(line).append("\n");
        }
        if (!group.isEmpty()) {
            section.append(title).append("\n").append(group);
        }
    }

    /**
     * 格式化单条记忆（含简短 ID 以便模型调用 memory_update / memory_forget 时精准引用）。
     */
    public static String formatMemoryLine(BotMemoryDto m) {
        StringBuilder sb = new StringBuilder("- [");
        sb.append(m.id());
        sb.append(" | ").append(categoryLabel(m.category()));
        if (m.scopeProjectName() != null && !m.scopeProjectName().isBlank()) {
            sb.append(" · ").append(m.scopeProjectName());
        }
        if (m.pinned()) {
            sb.append(" · 置顶");
        }
        sb.append("] ").append(m.content());
        if (m.expiresAt() != null) {
            sb.append("（有效期至 ").append(DATE_TIME_FMT.format(Instant.ofEpochMilli(m.expiresAt()))).append("）");
        }
        return sb.toString();
    }

    public static String categoryLabel(String category) {
        return switch (category == null ? "" : category) {
            case "profile" -> "画像";
            case "preference" -> "偏好";
            case "project" -> "项目";
            case "task" -> "事项";
            default -> "事实";
        };
    }

    public void publishMemoryUpdated(String userId) {
        botStore.publishLive(userId, Map.of("type", "memory_updated", "updatedAt", System.currentTimeMillis()));
    }

    // --- Internal ranking & helpers ---

    private List<ScoredMemory> rankMemories(
            List<BotMemoryDto> candidates,
            String query,
            String boostProjectId,
            long now,
            int limit
    ) {
        boolean hasQuery = query != null && !query.isBlank();
        QueryTokens qTokens = hasQuery ? tokenize(query) : QueryTokens.EMPTY;
        String lowerQuery = hasQuery ? query.trim().toLowerCase(Locale.ROOT) : "";

        List<ScoredMemory> scored = new ArrayList<>();
        for (BotMemoryDto m : candidates) {
            double relevance;
            if (!hasQuery) {
                relevance = 1.0;
            } else {
                double contentScore = lexicalScore(qTokens, m.content());
                double tagScore = 0.0;
                if (m.tags() != null && !m.tags().isEmpty()) {
                    tagScore = lexicalScore(qTokens, String.join(" ", m.tags())) * 1.6;
                }
                double projectScore = (m.scopeProjectName() != null && !m.scopeProjectName().isBlank())
                        ? lexicalScore(qTokens, m.scopeProjectName()) * 1.5
                        : 0.0;
                double exactBonus = (lowerQuery.length() >= 2
                        && m.content().toLowerCase(Locale.ROOT).contains(lowerQuery)) ? 1.5 : 0.0;
                relevance = contentScore + tagScore + projectScore + exactBonus;
                if (relevance <= 0.0) {
                    continue;
                }
            }

            double ageDays = Math.max(0.0, (now - m.updatedAt()) / (24.0 * 3600.0 * 1000.0));
            double recency = 0.65 + 0.35 * Math.exp(-ageDays / 45.0);
            double importanceWeight = 0.75 + 0.12 * clampImportance(m.importance());
            double pinBoost = m.pinned() ? 1.15 : 1.0;
            double scopeBoost = (boostProjectId != null && boostProjectId.equals(m.scopeProjectId())) ? 1.35 : 1.0;
            double accessWarmth = 1.0 + 0.05 * Math.log1p(Math.max(0, m.accessCount()));

            double finalScore = relevance * recency * importanceWeight * pinBoost * scopeBoost * accessWarmth;
            scored.add(new ScoredMemory(m, finalScore));
        }

        scored.sort(Comparator.comparingDouble(ScoredMemory::score).reversed()
                .thenComparing(s -> s.memory().updatedAt(), Comparator.reverseOrder()));
        return scored.size() > limit ? scored.subList(0, limit) : scored;
    }

    private record QueryTokens(Set<String> strongTokens, Set<String> weakCjkUnigrams) {
        static final QueryTokens EMPTY = new QueryTokens(Set.of(), Set.of());
    }

    static QueryTokens tokenize(String text) {
        if (text == null || text.isBlank()) {
            return QueryTokens.EMPTY;
        }
        String lower = text.toLowerCase(Locale.ROOT);
        Set<String> strong = new LinkedHashSet<>();
        Matcher matcher = LATIN_TOKEN_PATTERN.matcher(lower);
        while (matcher.find()) {
            strong.add(matcher.group());
        }

        Set<String> unigrams = new LinkedHashSet<>();
        StringBuilder cjkRun = new StringBuilder();
        for (int i = 0; i < lower.length(); i++) {
            char c = lower.charAt(i);
            if (isCjk(c)) {
                unigrams.add(String.valueOf(c));
                cjkRun.append(c);
            } else {
                flushCjkBigrams(cjkRun, strong);
            }
        }
        flushCjkBigrams(cjkRun, strong);
        return new QueryTokens(strong, unigrams);
    }

    private static void flushCjkBigrams(StringBuilder run, Set<String> out) {
        if (run.length() >= 2) {
            for (int i = 0; i < run.length() - 1; i++) {
                out.add(run.substring(i, i + 2));
            }
        }
        run.setLength(0);
    }

    private static boolean isCjk(char c) {
        Character.UnicodeBlock block = Character.UnicodeBlock.of(c);
        return block == Character.UnicodeBlock.CJK_UNIFIED_IDEOGRAPHS
                || block == Character.UnicodeBlock.CJK_UNIFIED_IDEOGRAPHS_EXTENSION_A
                || block == Character.UnicodeBlock.CJK_COMPATIBILITY_IDEOGRAPHS;
    }

    private static double lexicalScore(QueryTokens queryTokens, String docText) {
        if (docText == null || docText.isBlank()) {
            return 0.0;
        }
        String lowerDoc = docText.toLowerCase(Locale.ROOT);
        double score = 0.0;
        int strongMatches = 0;
        for (String tok : queryTokens.strongTokens()) {
            if (lowerDoc.contains(tok)) {
                strongMatches++;
                score += tok.length() >= 3 ? 1.4 : 1.0;
            }
        }
        int uniMatches = 0;
        for (String uni : queryTokens.weakCjkUnigrams()) {
            if (lowerDoc.contains(uni)) {
                uniMatches++;
            }
        }
        if (uniMatches > 0) {
            double uniCoverage = (double) uniMatches / Math.max(1, queryTokens.weakCjkUnigrams().size());
            // 避免单字偶然命中造成误召回：需要至少 2 个汉字命中或覆盖率 >= 0.6，或已有强词元命中
            if (strongMatches > 0 || uniMatches >= 2 || uniCoverage >= 0.6) {
                score += uniCoverage * 1.2 + Math.min(uniMatches, 6) * 0.15;
            }
        }
        return score;
    }

    private static int categoryPriority(String category) {
        return switch (category == null ? "" : category) {
            case "profile" -> 0;
            case "preference" -> 1;
            case "task" -> 2;
            case "project" -> 3;
            default -> 4;
        };
    }

    private static boolean isExpired(BotMemoryEntity e, long now) {
        return e.getExpiresAt() != null && e.getExpiresAt() <= now;
    }

    private BotMemoryEntity requireOwnedMemory(String userId, String memoryId) {
        if (memoryId == null || memoryId.isBlank()) {
            throw new IllegalArgumentException("记忆 ID 不能为空");
        }
        BotMemoryEntity existing = memoryMapper.selectById(memoryId.trim());
        if (existing == null || !userId.equals(existing.getUserId())) {
            throw new IllegalArgumentException("记忆条目不存在");
        }
        return existing;
    }

    private Map<String, String> loadProjectNames() {
        Map<String, String> map = new HashMap<>();
        for (WorkspaceModels.Project p : appStore.listProjects()) {
            map.put(p.id(), p.name());
        }
        return map;
    }

    private String normalizeProjectScope(String userId, String projectId) {
        if (projectId == null || projectId.isBlank()) {
            return null;
        }
        String trimmed = projectId.trim();
        for (WorkspaceModels.Project p : appStore.listProjects()) {
            if (trimmed.equals(p.id()) && (p.ownerId() == null || p.ownerId().equals(userId))) {
                return p.id();
            }
        }
        // 也允许按工作区名称模糊匹配一次，方便模型传名称时容错
        for (WorkspaceModels.Project p : appStore.listProjects()) {
            if (trimmed.equalsIgnoreCase(p.name()) && (p.ownerId() == null || p.ownerId().equals(userId))) {
                return p.id();
            }
        }
        return null;
    }

    private static String sanitizeContent(String raw) {
        String clean = raw == null ? "" : raw.trim().replaceAll("\\s+", " ");
        if (clean.length() > MAX_MEMORY_CONTENT_CHARS) {
            return clean.substring(0, MAX_MEMORY_CONTENT_CHARS);
        }
        return clean;
    }

    public static String normalizeCategory(String category) {
        String norm = normalizeOptionalCategory(category);
        return norm != null ? norm : "fact";
    }

    public static String normalizeOptionalCategory(String category) {
        if (category == null || category.isBlank()) {
            return null;
        }
        String lower = category.trim().toLowerCase(Locale.ROOT);
        return VALID_CATEGORIES.contains(lower) ? lower : null;
    }

    public static String normalizeSource(String source) {
        if (source == null || source.isBlank()) {
            return "manual";
        }
        String lower = source.trim().toLowerCase(Locale.ROOT);
        return VALID_SOURCES.contains(lower) ? lower : "manual";
    }

    public static String normalizeOptionalStatus(String status) {
        if (status == null || status.isBlank()) {
            return null;
        }
        String lower = status.trim().toLowerCase(Locale.ROOT);
        return VALID_STATUSES.contains(lower) ? lower : null;
    }

    private static int clampImportance(Integer value) {
        if (value == null) {
            return 3;
        }
        return Math.max(1, Math.min(5, value));
    }

    private static List<String> normalizeTags(List<String> raw) {
        if (raw == null || raw.isEmpty()) {
            return List.of();
        }
        LinkedHashSet<String> set = new LinkedHashSet<>();
        for (String t : raw) {
            if (t == null) {
                continue;
            }
            String clean = t.trim();
            if (!clean.isEmpty()) {
                set.add(clean.length() > 40 ? clean.substring(0, 40) : clean);
            }
            if (set.size() >= 10) {
                break;
            }
        }
        return List.copyOf(set);
    }

    private String writeJsonList(List<String> items) {
        if (items == null || items.isEmpty()) {
            return null;
        }
        try {
            return objectMapper.writeValueAsString(items);
        } catch (Exception ex) {
            return null;
        }
    }

    private List<String> parseJsonList(String raw) {
        if (raw == null || raw.isBlank()) {
            return List.of();
        }
        try {
            List<String> parsed = objectMapper.readValue(raw, new TypeReference<List<String>>() {});
            return parsed != null ? parsed : List.of();
        } catch (Exception ex) {
            return List.of();
        }
    }

    private BotMemoryDto toMemoryDto(BotMemoryEntity e, Map<String, String> projectNames) {
        String projectName = e.getScopeProjectId() != null ? projectNames.get(e.getScopeProjectId()) : null;
        return new BotMemoryDto(
                e.getId(),
                e.getUserId(),
                e.getCategory(),
                e.getScopeProjectId(),
                projectName,
                e.getContent(),
                parseJsonList(e.getTags()),
                e.getSource(),
                e.getImportance(),
                e.isPinned(),
                e.getStatus(),
                e.getSupersededBy(),
                e.getExpiresAt(),
                e.getAccessCount(),
                e.getLastAccessedAt(),
                e.getCreatedAt(),
                e.getUpdatedAt()
        );
    }

    private BotMemoryEpisodeDto toEpisodeDto(BotMemoryEpisodeEntity e) {
        return new BotMemoryEpisodeDto(
                e.getId(),
                e.getUserId(),
                e.getPeriodStart(),
                e.getPeriodEnd(),
                e.getTitle(),
                e.getSummary(),
                e.getMessageCount(),
                parseJsonList(e.getRelatedProjectIds()),
                parseJsonList(e.getRelatedThreadIds()),
                e.getCreatedAt()
        );
    }

    private BotMemoryDto toMem0MemoryDto(
            String userId,
            BotMem0Service.Mem0Record rec,
            Map<String, String> projectNames
    ) {
        String projectName = rec.scopeProjectId() != null ? projectNames.get(rec.scopeProjectId()) : null;
        return new BotMemoryDto(
                BotMem0Service.toPrefixedId(rec.id()),
                userId,
                normalizeCategory(rec.category()),
                rec.scopeProjectId(),
                projectName,
                rec.memory(),
                rec.tags() != null ? rec.tags() : List.of(),
                "mem0",
                3,
                false,
                "active",
                null,
                rec.expiresAt(),
                0,
                null,
                rec.createdAt(),
                rec.updatedAt()
        );
    }

    private static Map<String, Object> buildMem0Metadata(
            String localId,
            String category,
            String scopeProjectId,
            List<String> tags
    ) {
        Map<String, Object> meta = new LinkedHashMap<>();
        if (localId != null && !localId.isBlank()) {
            meta.put("local_id", localId);
        }
        if (category != null && !category.isBlank()) {
            meta.put("category", category);
        }
        if (scopeProjectId != null && !scopeProjectId.isBlank()) {
            meta.put("scope_project_id", scopeProjectId);
        }
        if (tags != null && !tags.isEmpty()) {
            meta.put("tags", tags);
        }
        return meta;
    }

    private static String normalizeForDedup(String text) {
        if (text == null) {
            return "";
        }
        return text.trim().toLowerCase(Locale.ROOT).replaceAll("[\\s\\p{Punct}，。！？、；：（）【】《》\"'“”‘’]+", "");
    }
}
