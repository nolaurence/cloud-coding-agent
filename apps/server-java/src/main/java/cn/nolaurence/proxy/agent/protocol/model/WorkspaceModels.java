package cn.nolaurence.proxy.agent.protocol.model;

import com.fasterxml.jackson.annotation.JsonInclude;

import java.util.List;
import java.util.Map;

/**
 * 工作区、会话元数据、分享与 Shell 快照协议模型。
 */
public final class WorkspaceModels {

    private WorkspaceModels() {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Project(String id, String name, String path, String ownerId) {
        public Workspace toWorkspace() {
            return new Workspace(id, name);
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Workspace(String id, String name) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ThreadOverviewNote(String id, String text, boolean pinned, String sourceTurnId) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ThreadOverviewAnnotations(String goal, List<ThreadOverviewNote> notes) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ContextBreakdown(int systemTokens, int toolsTokens, int messageTokens) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ContextUsage(int usedTokens, int maxTokens, ContextBreakdown breakdown) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record RuntimeStats(
            String runtime,
            int turns,
            int steps,
            long inputTokens,
            long cacheReadTokens,
            long cacheWriteTokens,
            long outputTokens,
            long llmMs,
            long toolMs,
            long ttftMs,
            int ttftSteps,
            long decodeMs,
            long decodeTokens,
            Integer lastTurn,
            long updatedAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record MessageAttachment(String id, String displayName, String kind, String ownerId) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ThreadConnectorRef(String connectorId, String platform, String conversationId) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public static class ThreadMeta {
        private ThreadOverviewAnnotations overview;
        private String runtime;
        private String id;
        private String projectId;
        private String title;
        private SettingsModels.ModelRef model;
        private String modelProviderId;
        private String agentMode;
        private String permissionMode;
        private String userId;
        private long createdAt;
        private long updatedAt;
        private boolean archived;
        private Long archivedAt;
        private Long pinnedAt;
        private ContextUsage contextUsage;
        private RuntimeStats runtimeStats;
        private String access;
        private Boolean shared;
        private Map<String, List<MessageAttachment>> messageAttachments;
        private Map<String, String> messageAuthors;
        private ThreadConnectorRef connector;

        public ThreadMeta withViewMetadata(String access, Boolean shared) {
            ThreadMeta copy = new ThreadMeta();
            copy.overview = this.overview;
            copy.runtime = this.runtime;
            copy.id = this.id;
            copy.projectId = this.projectId;
            copy.title = this.title;
            copy.model = this.model;
            copy.modelProviderId = this.modelProviderId;
            copy.agentMode = this.agentMode;
            copy.permissionMode = this.permissionMode;
            copy.userId = this.userId;
            copy.createdAt = this.createdAt;
            copy.updatedAt = this.updatedAt;
            copy.archived = this.archived;
            copy.archivedAt = this.archivedAt;
            copy.pinnedAt = this.pinnedAt;
            copy.contextUsage = this.contextUsage;
            copy.runtimeStats = this.runtimeStats;
            copy.access = access;
            copy.shared = shared;
            copy.messageAttachments = this.messageAttachments;
            copy.messageAuthors = this.messageAuthors;
            copy.connector = this.connector;
            return copy;
        }

        public ThreadOverviewAnnotations getOverview() { return overview; }
        public void setOverview(ThreadOverviewAnnotations overview) { this.overview = overview; }
        public String getRuntime() { return runtime; }
        public void setRuntime(String runtime) { this.runtime = runtime; }
        public String getId() { return id; }
        public void setId(String id) { this.id = id; }
        public String getProjectId() { return projectId; }
        public void setProjectId(String projectId) { this.projectId = projectId; }
        public String getTitle() { return title; }
        public void setTitle(String title) { this.title = title; }
        public SettingsModels.ModelRef getModel() { return model; }
        public void setModel(SettingsModels.ModelRef model) { this.model = model; }
        public String getModelProviderId() { return modelProviderId; }
        public void setModelProviderId(String modelProviderId) { this.modelProviderId = modelProviderId; }
        public String getAgentMode() { return agentMode; }
        public void setAgentMode(String agentMode) { this.agentMode = agentMode; }
        public String getPermissionMode() { return permissionMode; }
        public void setPermissionMode(String permissionMode) { this.permissionMode = permissionMode; }
        public String getUserId() { return userId; }
        public void setUserId(String userId) { this.userId = userId; }
        public long getCreatedAt() { return createdAt; }
        public void setCreatedAt(long createdAt) { this.createdAt = createdAt; }
        public long getUpdatedAt() { return updatedAt; }
        public void setUpdatedAt(long updatedAt) { this.updatedAt = updatedAt; }
        public boolean isArchived() { return archived; }
        public void setArchived(boolean archived) { this.archived = archived; }
        public Long getArchivedAt() { return archivedAt; }
        public void setArchivedAt(Long archivedAt) { this.archivedAt = archivedAt; }
        public Long getPinnedAt() { return pinnedAt; }
        public void setPinnedAt(Long pinnedAt) { this.pinnedAt = pinnedAt; }
        public ContextUsage getContextUsage() { return contextUsage; }
        public void setContextUsage(ContextUsage contextUsage) { this.contextUsage = contextUsage; }
        public RuntimeStats getRuntimeStats() { return runtimeStats; }
        public void setRuntimeStats(RuntimeStats runtimeStats) { this.runtimeStats = runtimeStats; }
        public String getAccess() { return access; }
        public void setAccess(String access) { this.access = access; }
        public Boolean getShared() { return shared; }
        public void setShared(Boolean shared) { this.shared = shared; }
        public Map<String, List<MessageAttachment>> getMessageAttachments() { return messageAttachments; }
        public void setMessageAttachments(Map<String, List<MessageAttachment>> messageAttachments) { this.messageAttachments = messageAttachments; }
        public Map<String, String> getMessageAuthors() { return messageAuthors; }
        public void setMessageAuthors(Map<String, String> messageAuthors) { this.messageAuthors = messageAuthors; }
        public ThreadConnectorRef getConnector() { return connector; }
        public void setConnector(ThreadConnectorRef connector) { this.connector = connector; }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ThreadShareRecord(
            String threadId,
            String mode,
            String tokenHash,
            String createdBy,
            long createdAt,
            Map<String, Long> members
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ShellState(
            List<Workspace> projects,
            List<ThreadMeta> threads,
            List<String> runningThreadIds
    ) {
    }
}
