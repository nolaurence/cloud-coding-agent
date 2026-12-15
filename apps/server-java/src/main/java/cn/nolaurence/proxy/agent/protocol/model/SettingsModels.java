package cn.nolaurence.proxy.agent.protocol.model;

import com.fasterxml.jackson.annotation.JsonInclude;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * 系统设置、模型服务、MCP、连接器与技能信息协议模型。
 */
public final class SettingsModels {

    private SettingsModels() {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ModelEntry(
            String id,
            String name,
            Integer contextWindowTokens,
            Boolean reasoningEffort,
            List<String> supportedReasoningEfforts,
            String defaultReasoningEffort
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ModelProviderConfig(
            String id,
            String name,
            String type,
            String baseUrl,
            String apiKey,
            String wireApi,
            String azureApiVersion,
            List<ModelEntry> models
    ) {
        public ModelProviderConfig withoutApiKey() {
            return new ModelProviderConfig(id, name, type, baseUrl, null, wireApi, azureApiVersion, models);
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ProviderModelDiscoveryConfig(
            String type,
            String baseUrl,
            String apiKey,
            String azureApiVersion
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ModelRef(
            String providerId,
            String modelId,
            String reasoningEffort
    ) {
        public ModelRef withoutReasoningEffort() {
            return new ModelRef(providerId, modelId, null);
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ModelOption(
            ModelRef ref,
            String label,
            List<String> supportedReasoningEfforts,
            String defaultReasoningEffort
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record McpServerConfig(
            String id,
            String name,
            boolean enabled,
            String type,
            String command,
            List<String> args,
            Map<String, String> env,
            String cwd,
            String url,
            Map<String, String> headers,
            List<String> tools,
            Integer timeout
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ConnectorConfig(
            String id,
            String name,
            String platform,
            boolean enabled,
            Boolean preRelease,
            String appId,
            String appSecret,
            String projectId,
            ModelRef model,
            List<String> allowedUserIds,
            String ownerId
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ConnectorStatus(
            String id,
            String state,
            String message,
            long updatedAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record SkillInfo(
            String name,
            String description,
            String directory,
            String content,
            boolean disabled,
            boolean builtin,
            String scope,
            String plugin
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Mem0Config(
            boolean enabled,
            String mode,
            String baseUrl,
            String apiKey,
            String orgId,
            String projectId,
            String agentId,
            Integer topK,
            /** 召回阶段是否启用 Mem0 重排序（Cloud 专属，null 表示不指定）。 */
            Boolean rerank,
            /** 召回阶段是否叠加关键词检索形成混合检索（Cloud 专属，null 表示不指定）。 */
            Boolean keywordSearch,
            /** 召回相似度阈值（0~1），低于该分数的记忆将被过滤；null 表示不过滤。 */
            Double scoreThreshold,
            /** 是否每轮常驻注入 Mem0 用户画像（静态 + 动态），null 视为开启。 */
            Boolean profileEnabled
    ) {
        public Mem0Config(
                boolean enabled,
                String mode,
                String baseUrl,
                String apiKey,
                String orgId,
                String projectId,
                String agentId,
                Integer topK
        ) {
            this(enabled, mode, baseUrl, apiKey, orgId, projectId, agentId, topK, null, null, null, null);
        }

        public Mem0Config withoutApiKey() {
            return new Mem0Config(enabled, mode, baseUrl, null, orgId, projectId, agentId, topK,
                    rerank, keywordSearch, scoreThreshold, profileEnabled);
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public static class AppSettings {
        private List<ModelProviderConfig> providers = new ArrayList<>();
        private ModelRef defaultModel;
        private Boolean imageGenerationEnabled = Boolean.TRUE;
        private Mem0Config mem0;
        private List<ConnectorConfig> connectors = new ArrayList<>();
        private List<McpServerConfig> mcpServers = new ArrayList<>();
        private List<String> skillDirectories = new ArrayList<>();
        private List<String> disabledSkills = new ArrayList<>();

        public static AppSettings defaultSettings() {
            return new AppSettings();
        }

        public AppSettings copy() {
            AppSettings copy = new AppSettings();
            copy.setProviders(providers != null ? new ArrayList<>(providers) : new ArrayList<>());
            copy.setDefaultModel(defaultModel);
            copy.setImageGenerationEnabled(imageGenerationEnabled != null ? imageGenerationEnabled : Boolean.TRUE);
            copy.setMem0(mem0);
            copy.setConnectors(connectors != null ? new ArrayList<>(connectors) : new ArrayList<>());
            copy.setMcpServers(mcpServers != null ? new ArrayList<>(mcpServers) : new ArrayList<>());
            copy.setSkillDirectories(skillDirectories != null ? new ArrayList<>(skillDirectories) : new ArrayList<>());
            copy.setDisabledSkills(disabledSkills != null ? new ArrayList<>(disabledSkills) : new ArrayList<>());
            return copy;
        }

        public List<ModelProviderConfig> getProviders() {
            return providers;
        }

        public void setProviders(List<ModelProviderConfig> providers) {
            this.providers = providers != null ? new ArrayList<>(providers) : new ArrayList<>();
        }

        public ModelRef getDefaultModel() {
            return defaultModel;
        }

        public void setDefaultModel(ModelRef defaultModel) {
            this.defaultModel = defaultModel;
        }

        public Boolean getImageGenerationEnabled() {
            return imageGenerationEnabled;
        }

        public void setImageGenerationEnabled(Boolean imageGenerationEnabled) {
            this.imageGenerationEnabled = imageGenerationEnabled;
        }

        public Mem0Config getMem0() {
            return mem0;
        }

        public void setMem0(Mem0Config mem0) {
            this.mem0 = mem0;
        }

        public List<ConnectorConfig> getConnectors() {
            return connectors;
        }

        public void setConnectors(List<ConnectorConfig> connectors) {
            this.connectors = connectors != null ? new ArrayList<>(connectors) : new ArrayList<>();
        }

        public List<McpServerConfig> getMcpServers() {
            return mcpServers;
        }

        public void setMcpServers(List<McpServerConfig> mcpServers) {
            this.mcpServers = mcpServers != null ? new ArrayList<>(mcpServers) : new ArrayList<>();
        }

        public List<String> getSkillDirectories() {
            return skillDirectories;
        }

        public void setSkillDirectories(List<String> skillDirectories) {
            this.skillDirectories = skillDirectories != null ? new ArrayList<>(skillDirectories) : new ArrayList<>();
        }

        public List<String> getDisabledSkills() {
            return disabledSkills;
        }

        public void setDisabledSkills(List<String> disabledSkills) {
            this.disabledSkills = disabledSkills != null ? new ArrayList<>(disabledSkills) : new ArrayList<>();
        }
    }
}
