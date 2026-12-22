package cn.nolaurence.proxy.agent.protocol.model;

import com.fasterxml.jackson.annotation.JsonInclude;

import java.util.List;
import java.util.Map;

/**
 * M3/M4 会话消息、工具活动、子代理、权限审批、轨迹分页、分享、插件与可视化引用协议模型。
 */
public final class RuntimeModels {

    private RuntimeModels() {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record HtmlRenderReference(
            String id,
            String title,
            int height,
            List<List<Integer>> heights
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record McpAppReference(
            String id,
            String server,
            String tool,
            String resourceUri,
            Map<String, Object> csp,
            Map<String, Object> permissions,
            Boolean prefersBorder
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record TurnAttachment(String path, String displayName, String imageId, String fileId) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record TurnInput(String text, List<TurnAttachment> attachments) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record QueuedTurnItem(
            String id,
            String text,
            List<TurnAttachment> attachments,
            String authorId,
            long createdAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ChatMessage(
            String id,
            String role,
            String text,
            String authorId,
            List<WorkspaceModels.MessageAttachment> attachments,
            String reasoning,
            Boolean streaming,
            String turnId,
            long createdAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ToolActivity(
            String id,
            String turnId,
            String toolName,
            String status,
            String args,
            String result,
            HtmlRenderReference htmlRender,
            McpAppReference mcpApp,
            long startedAt,
            Long endedAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record SubagentMessage(
            String id,
            String role,
            String text,
            String reasoning,
            long createdAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record SubagentActivity(
            String id,
            String turnId,
            String parentAgentId,
            String toolCallId,
            String agentName,
            String agentDisplayName,
            String agentDescription,
            String taskDescription,
            String prompt,
            String model,
            String status,
            List<SubagentMessage> messages,
            List<ToolActivity> activities,
            long startedAt,
            Long idleSince,
            Long endedAt,
            Long durationMs,
            Long totalTokens,
            Integer totalToolCalls,
            String error,
            Map<String, Object> live
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PermissionRequest(
            String requestId,
            String kind,
            String command,
            String cwd,
            String reason
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ContextCompactionResult(
            int tokensRemoved,
            int messagesRemoved,
            WorkspaceModels.ContextUsage contextUsage
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record RuntimeResources(
            String scope,
            String name,
            Double cpuCores,
            Double cpuLimitCores,
            Double cpuPercent,
            Long memoryUsedBytes,
            Long memoryLimitBytes,
            Double memoryPercent,
            long sampledAt,
            String source,
            String notice
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ThreadShareSummary(boolean active, String mode, Long createdAt, int memberCount) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record CreatedThreadShare(boolean active, String mode, Long createdAt, int memberCount, String token) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ThreadSharePreview(WorkspaceModels.ThreadMeta thread, String mode) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record DshTrajectoryEvent(long seq, long time, String type, Object data) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record DshTrajectoryPage(
            List<DshTrajectoryEvent> events,
            boolean hasMoreBefore,
            boolean hasMoreAfter,
            String revision,
            Boolean unchanged
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PluginAuthor(String name, String email, String url) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PluginSkillInfo(String name, String description, String path, boolean valid, String error) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PluginMcpServerInfo(String id, String transport, String label, boolean valid, String error) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record InstalledPlugin(
            String name,
            String displayName,
            String version,
            String description,
            PluginAuthor author,
            String homepage,
            String repository,
            String license,
            List<String> keywords,
            String source,
            String subdirectory,
            long installedAt,
            boolean enabled,
            String conformance,
            List<PluginSkillInfo> skills,
            List<PluginMcpServerInfo> mcpServers,
            List<String> warnings,
            String error
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PluginMarketplace(
            String id,
            String name,
            String description,
            String source,
            String kind,
            int pluginCount
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record MarketplacePlugin(
            String id,
            String marketplaceId,
            String name,
            String description,
            String source,
            String subdirectory,
            String version,
            String author,
            String homepage,
            String license,
            List<String> tags,
            String category,
            String conformance,
            Boolean installed
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PluginInstallResult(InstalledPlugin plugin, int skillsInstalled, List<String> warnings) {
    }
}
