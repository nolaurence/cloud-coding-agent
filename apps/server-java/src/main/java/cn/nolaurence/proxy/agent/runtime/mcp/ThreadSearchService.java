package cn.nolaurence.proxy.agent.runtime.mcp;

import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.ThreadEventStoreService;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 对应 apps/server/src/threadSearch.ts，支持 Bot 与 Agent 跨会话历史全文检索。
 */
@Service
public class ThreadSearchService {

    private final AppStoreService store;
    private final ThreadEventStoreService eventStore;

    public ThreadSearchService(AppStoreService store, ThreadEventStoreService eventStore) {
        this.store = store;
        this.eventStore = eventStore;
    }

    public List<Map<String, Object>> search(String username, String query, int limit) {
        String q = query == null ? "" : query.trim().toLowerCase(Locale.ROOT);
        int max = Math.max(1, Math.min(50, limit));
        List<Map<String, Object>> matches = new ArrayList<>();

        List<WorkspaceModels.ThreadMeta> visible = store.listThreads().stream()
                .filter(t -> store.getThreadAccess(username, t) != null)
                .sorted(Comparator.comparingLong(WorkspaceModels.ThreadMeta::getUpdatedAt).reversed())
                .toList();

        for (WorkspaceModels.ThreadMeta thread : visible) {
            if (matches.size() >= max) {
                break;
            }
            boolean titleHit = !q.isEmpty() && thread.getTitle() != null
                    && thread.getTitle().toLowerCase(Locale.ROOT).contains(q);
            String snippet = null;
            for (JsonNode ev : eventStore.readEvents(thread.getId())) {
                JsonNode data = ev.path("data");
                String text = data.path("content").asText("");
                if (text.isEmpty()) {
                    text = data.path("text").asText("");
                }
                if (text.isEmpty()) {
                    continue;
                }
                if (q.isEmpty() || text.toLowerCase(Locale.ROOT).contains(q)) {
                    snippet = text.length() > 240 ? text.substring(0, 240) + "..." : text;
                    break;
                }
            }
            if (titleHit || snippet != null || q.isEmpty()) {
                Map<String, Object> hit = new LinkedHashMap<>();
                hit.put("threadId", thread.getId());
                hit.put("title", thread.getTitle());
                hit.put("projectId", thread.getProjectId());
                hit.put("updatedAt", thread.getUpdatedAt());
                if (snippet != null) {
                    hit.put("snippet", snippet);
                }
                matches.add(hit);
            }
        }
        return matches;
    }
}
