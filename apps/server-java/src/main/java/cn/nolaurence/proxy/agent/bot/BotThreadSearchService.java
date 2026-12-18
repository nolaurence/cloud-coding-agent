package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.ThreadEventStoreService;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.stereotype.Service;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * 对应 apps/server/src/threadSearch.ts：
 * 为个人助手提供跨工作区会话列表、全文检索与分页读取能力（仅限当前用户有权访问的会话）。
 */
@Service
public class BotThreadSearchService {

    private static final int SNIPPET_LENGTH = 240;
    private static final int DEFAULT_SEARCH_LIMIT = 12;
    private static final int MAX_SEARCH_LIMIT = 30;
    private static final int DEFAULT_LIST_LIMIT = 20;
    private static final int MAX_LIST_LIMIT = 50;
    private static final int DEFAULT_READ_LIMIT = 20;
    private static final int MAX_READ_LIMIT = 50;
    private static final int DEFAULT_MAX_CHARS_PER_MESSAGE = 2000;
    private static final int MAX_CHARS_PER_MESSAGE_LIMIT = 8000;
    private static final int MAX_CANDIDATE_THREADS_TO_SCAN = 120;

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ThreadListItem(
            String threadId,
            String projectId,
            String projectName,
            String title,
            String link,
            String runtime,
            boolean archived,
            String access,
            long updatedAt,
            long createdAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ThreadSearchMatch(
            String threadId,
            String projectId,
            String projectName,
            String title,
            String link,
            String source,
            String snippet,
            String messageCreatedAt,
            long updatedAt,
            boolean archived
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ThreadSearchResult(String query, List<ThreadSearchMatch> matches) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ThreadReadableMessage(
            int index,
            String role,
            String content,
            boolean truncated,
            String timestamp
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ThreadReadResult(
            String threadId,
            String projectId,
            String projectName,
            String title,
            String link,
            boolean archived,
            int totalMessages,
            int offset,
            Integer nextOffset,
            List<ThreadReadableMessage> messages
    ) {
    }

    private record AccessibleThread(
            WorkspaceModels.ThreadMeta thread,
            String projectName,
            String access
    ) {
    }

    private record ExtractedMessage(String role, String text, String timestamp) {
    }

    private record ScoredMatch(ThreadSearchMatch match, int score) {
    }

    private final AppStoreService appStore;
    private final ThreadEventStoreService eventStore;

    public BotThreadSearchService(AppStoreService appStore, ThreadEventStoreService eventStore) {
        this.appStore = appStore;
        this.eventStore = eventStore;
    }

    public List<ThreadListItem> listThreads(
            String userId,
            String projectIdOrName,
            boolean includeArchived,
            Integer requestedLimit
    ) {
        int limit = requestedLimit != null
                ? Math.max(1, Math.min(requestedLimit, MAX_LIST_LIMIT))
                : DEFAULT_LIST_LIMIT;
        String filter = projectIdOrName != null ? projectIdOrName.trim() : "";

        return accessibleThreads(userId).stream()
                .filter(at -> includeArchived || !at.thread().isArchived())
                .filter(at -> filter.isEmpty()
                        || filter.equals(at.thread().getProjectId())
                        || filter.equalsIgnoreCase(at.projectName()))
                .limit(limit)
                .map(at -> {
                    WorkspaceModels.ThreadMeta t = at.thread();
                    return new ThreadListItem(
                            t.getId(),
                            t.getProjectId(),
                            at.projectName(),
                            t.getTitle(),
                            threadLink(t.getId()),
                            t.getRuntime(),
                            t.isArchived(),
                            at.access(),
                            t.getUpdatedAt(),
                            t.getCreatedAt()
                    );
                })
                .toList();
    }

    public ThreadSearchResult searchThreads(
            String userId,
            String rawQuery,
            String projectIdOrName,
            boolean includeArchived,
            Integer requestedLimit
    ) {
        String query = rawQuery != null ? rawQuery.trim() : "";
        if (query.isEmpty()) {
            throw new IllegalArgumentException("搜索关键词不能为空");
        }
        int limit = requestedLimit != null
                ? Math.max(1, Math.min(requestedLimit, MAX_SEARCH_LIMIT))
                : DEFAULT_SEARCH_LIMIT;
        String filter = projectIdOrName != null ? projectIdOrName.trim() : "";

        String phrase = query.toLowerCase(Locale.ROOT).replaceAll("\\s+", " ").trim();
        Set<String> tokenSet = new LinkedHashSet<>();
        for (String part : phrase.split(" ")) {
            if (!part.isBlank()) {
                tokenSet.add(part);
            }
        }
        List<String> tokens = List.copyOf(tokenSet);

        List<AccessibleThread> candidates = accessibleThreads(userId).stream()
                .filter(at -> includeArchived || !at.thread().isArchived())
                .filter(at -> filter.isEmpty()
                        || filter.equals(at.thread().getProjectId())
                        || filter.equalsIgnoreCase(at.projectName()))
                .limit(MAX_CANDIDATE_THREADS_TO_SCAN)
                .toList();

        List<ScoredMatch> scored = new ArrayList<>();
        for (AccessibleThread at : candidates) {
            WorkspaceModels.ThreadMeta t = at.thread();
            String titleTarget = (t.getTitle() != null ? t.getTitle() : "") + " " + at.projectName();
            MatchScore titleScore = scoreText(titleTarget, phrase, tokens);

            int bestScore = titleScore.matched() ? titleScore.score() + 20 : 0;
            String bestSource = titleScore.matched() ? "title" : null;
            String bestSnippet = titleScore.matched() ? t.getTitle() : null;
            String bestTimestamp = null;

            List<ExtractedMessage> messages = extractSearchableMessages(eventStore.readEvents(t.getId()));
            for (int i = messages.size() - 1; i >= 0; i--) {
                ExtractedMessage msg = messages.get(i);
                MatchScore msgScore = scoreText(msg.text(), phrase, tokens);
                if (msgScore.matched() && msgScore.score() > bestScore) {
                    bestScore = msgScore.score();
                    bestSource = msg.role();
                    bestSnippet = buildSnippet(msg.text(), msgScore.firstIndex(), SNIPPET_LENGTH);
                    bestTimestamp = msg.timestamp();
                }
            }

            if (bestScore > 0 && bestSource != null) {
                scored.add(new ScoredMatch(
                        new ThreadSearchMatch(
                                t.getId(),
                                t.getProjectId(),
                                at.projectName(),
                                t.getTitle(),
                                threadLink(t.getId()),
                                bestSource,
                                bestSnippet,
                                bestTimestamp,
                                t.getUpdatedAt(),
                                t.isArchived()
                        ),
                        bestScore
                ));
            }
        }

        List<ThreadSearchMatch> matches = scored.stream()
                .sorted(Comparator.comparingInt(ScoredMatch::score).reversed()
                        .thenComparing(Comparator.comparingLong((ScoredMatch s) -> s.match().updatedAt()).reversed()))
                .limit(limit)
                .map(ScoredMatch::match)
                .toList();

        return new ThreadSearchResult(query, matches);
    }

    public ThreadReadResult readThread(
            String userId,
            String threadId,
            Integer requestedOffset,
            Integer requestedLimit,
            Integer requestedMaxChars
    ) {
        String id = threadId != null ? threadId.trim() : "";
        if (id.isEmpty()) {
            throw new IllegalArgumentException("会话 ID 不能为空");
        }
        AccessibleThread target = accessibleThreads(userId).stream()
                .filter(at -> id.equals(at.thread().getId()))
                .findFirst()
                .orElseThrow(() -> new IllegalArgumentException("会话不存在或无权访问"));

        int offset = requestedOffset != null ? Math.max(0, requestedOffset) : 0;
        int limit = requestedLimit != null
                ? Math.max(1, Math.min(requestedLimit, MAX_READ_LIMIT))
                : DEFAULT_READ_LIMIT;
        int maxChars = requestedMaxChars != null
                ? Math.max(200, Math.min(requestedMaxChars, MAX_CHARS_PER_MESSAGE_LIMIT))
                : DEFAULT_MAX_CHARS_PER_MESSAGE;

        List<ExtractedMessage> all = extractSearchableMessages(eventStore.readEvents(id));
        int total = all.size();
        int from = Math.min(offset, total);
        int to = Math.min(from + limit, total);
        List<ThreadReadableMessage> page = new ArrayList<>(Math.max(0, to - from));
        for (int i = from; i < to; i++) {
            ExtractedMessage msg = all.get(i);
            boolean truncated = msg.text().length() > maxChars;
            String content = truncated ? msg.text().substring(0, maxChars) : msg.text();
            page.add(new ThreadReadableMessage(i, msg.role(), content, truncated, msg.timestamp()));
        }
        Integer nextOffset = to < total ? to : null;
        WorkspaceModels.ThreadMeta t = target.thread();
        return new ThreadReadResult(
                t.getId(),
                t.getProjectId(),
                target.projectName(),
                t.getTitle(),
                threadLink(t.getId()),
                t.isArchived(),
                total,
                from,
                nextOffset,
                page
        );
    }

    private List<AccessibleThread> accessibleThreads(String userId) {
        Map<String, WorkspaceModels.Project> projectsById = new LinkedHashMap<>();
        for (WorkspaceModels.Project p : appStore.listProjects()) {
            projectsById.put(p.id(), p);
        }
        List<AccessibleThread> result = new ArrayList<>();
        for (WorkspaceModels.ThreadMeta t : appStore.listThreads()) {
            String access = resolveAccess(userId, t, projectsById.get(t.getProjectId()));
            if (access == null) {
                continue;
            }
            WorkspaceModels.Project proj = projectsById.get(t.getProjectId());
            String projectName = proj != null ? proj.name() : t.getProjectId();
            result.add(new AccessibleThread(t, projectName, access));
        }
        result.sort(Comparator.comparingLong((AccessibleThread a) -> a.thread().getUpdatedAt()).reversed());
        return result;
    }

    private String resolveAccess(String userId, WorkspaceModels.ThreadMeta thread, WorkspaceModels.Project project) {
        if (thread.getUserId() == null || userId.equals(thread.getUserId())) {
            return "owner";
        }
        if (project != null && (project.ownerId() == null || userId.equals(project.ownerId()))) {
            return "owner";
        }
        WorkspaceModels.ThreadShareRecord share = appStore.findShare(thread.getId());
        if (share != null && share.members() != null && share.members().containsKey(userId)) {
            return "collaborate".equals(share.mode()) ? "collaborate" : "readonly";
        }
        return null;
    }

    private static List<ExtractedMessage> extractSearchableMessages(List<JsonNode> events) {
        List<ExtractedMessage> out = new ArrayList<>();
        for (JsonNode ev : events) {
            if (ev == null) {
                continue;
            }
            String type = ev.path("type").asText("");
            JsonNode data = ev.path("data");
            String ts = ev.path("timestamp").asText(null);
            if ("user.message".equals(type)) {
                String source = data.path("source").asText("").trim().toLowerCase(Locale.ROOT);
                String content = data.path("content").asText("").trim();
                if (content.isEmpty()
                        || "jit-instruction".equals(source)
                        || "skill".equals(source)
                        || source.startsWith("skill-")
                        || source.startsWith("skill:")
                        || content.startsWith("<skill-context")) {
                    continue;
                }
                out.add(new ExtractedMessage("user", content, ts));
            } else if ("assistant.message".equals(type)) {
                String content = data.path("content").asText("").trim();
                if (!content.isEmpty()) {
                    out.add(new ExtractedMessage("assistant", content, ts));
                }
            }
        }
        return out;
    }

    private record MatchScore(boolean matched, int score, int firstIndex) {
    }

    private static MatchScore scoreText(String text, String phrase, List<String> tokens) {
        if (text == null || text.isEmpty() || tokens.isEmpty()) {
            return new MatchScore(false, 0, -1);
        }
        String lower = text.toLowerCase(Locale.ROOT);
        int phraseIdx = lower.indexOf(phrase);
        if (phraseIdx != -1) {
            return new MatchScore(true, 100, phraseIdx);
        }
        int earliest = -1;
        for (String token : tokens) {
            int idx = lower.indexOf(token);
            if (idx == -1) {
                return new MatchScore(false, 0, -1);
            }
            if (earliest == -1 || idx < earliest) {
                earliest = idx;
            }
        }
        return new MatchScore(true, 65, earliest);
    }

    private static String buildSnippet(String text, int firstIndex, int maxLength) {
        String compact = text.replaceAll("\\s+", " ").trim();
        if (compact.length() <= maxLength) {
            return compact;
        }
        int approx = Math.max(0, Math.min(firstIndex, compact.length() - 1));
        int half = maxLength / 2;
        int start = Math.max(0, approx - half);
        int end = Math.min(compact.length(), start + maxLength);
        if (end - start < maxLength) {
            start = Math.max(0, end - maxLength);
        }
        String prefix = start > 0 ? "…" : "";
        String suffix = end < compact.length() ? "…" : "";
        return prefix + compact.substring(start, end).trim() + suffix;
    }

    private static String threadLink(String threadId) {
        return "/thread/" + URLEncoder.encode(threadId, StandardCharsets.UTF_8);
    }
}
