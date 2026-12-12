package cn.nolaurence.proxy.agent.runtime.dsh;

import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * 对应 apps/server/src/dsh/dshConfig.ts，生成会话专属 $DSH_HOME 与 --patch Cordis 覆盖数组配置。
 */
@Component
public class DshConfigGenerator {

    public static final String ROUTE_ID = "cca-primary";
    private static final String DEEPSEEK_SEARCH_PATH = "/anthropic/v1";
    private static final String OFFICIAL_SEARCH_BASE = "https://api.deepseek.com/anthropic/v1";
    private static final String DSH_SEARCH_API_KEY_ENV = "DEEPSEEK_API_KEY";
    private static final String DSH_SEARCH_BASE_URL_ENV = "DEEPSEEK_SEARCH_BASE_URL";

    private final ObjectMapper objectMapper;

    public DshConfigGenerator(ObjectMapper objectMapper) {
        this.objectMapper = objectMapper;
    }

    public static String sandboxModeFor(String permissionMode) {
        if ("full".equals(permissionMode)) {
            return "danger-full-access";
        }
        return "workspace-write";
    }

    public static String piAiApiFor(String providerType, String wireApi) {
        if ("anthropic".equalsIgnoreCase(providerType)) {
            return "anthropic-messages";
        }
        return "responses".equalsIgnoreCase(wireApi) ? "openai-responses" : "openai-completions";
    }

    public static String piAiReasoningFor(String effort) {
        if (effort == null || effort.isBlank()) {
            return null;
        }
        return "none".equals(effort) ? "off" : effort;
    }

    public static String credentialEnvName(String routeId) {
        return "CCA_DSH_KEY_" + routeId.toUpperCase(Locale.ROOT).replaceAll("[^A-Z0-9]", "_");
    }

    public Map<String, String> buildRuntimeCredentials(SettingsModels.ModelProviderConfig provider) {
        return buildRuntimeCredentials(provider, System.getenv());
    }

    public Map<String, String> buildRuntimeCredentials(
            SettingsModels.ModelProviderConfig provider,
            Map<String, String> envSource
    ) {
        Map<String, String> env = new LinkedHashMap<>();
        if (provider != null && provider.apiKey() != null && !provider.apiKey().isBlank()) {
            env.put(credentialEnvName(ROUTE_ID), provider.apiKey());
            env.put(DSH_SEARCH_API_KEY_ENV, provider.apiKey());
        }
        String searchBase = resolveSearchBaseUrl(provider != null ? provider.baseUrl() : null, envSource);
        if (searchBase != null) {
            env.put(DSH_SEARCH_BASE_URL_ENV, searchBase);
        }
        return env;
    }

    static String resolveSearchBaseUrl(String chatBaseUrl, Map<String, String> envSource) {
        String configured = null;
        if (envSource != null) {
            configured = envSource.get("CCA_DSH_SEARCH_BASE_URL");
            if (configured == null || configured.isBlank()) {
                configured = envSource.get(DSH_SEARCH_BASE_URL_ENV);
            }
        }
        if (configured != null && !configured.isBlank()) {
            String trimmed = configured.trim();
            try {
                URI uri = URI.create(trimmed);
                String scheme = uri.getScheme();
                if (("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme))
                        && (uri.getUserInfo() == null || uri.getUserInfo().isEmpty())) {
                    String normalized = trimmed.replaceAll("/+$", "");
                    if (!normalized.isEmpty()) {
                        return normalized;
                    }
                }
            } catch (IllegalArgumentException ignored) {
                // fall through
            }
        }
        if (chatBaseUrl == null || chatBaseUrl.isBlank()) {
            return null;
        }
        try {
            URI uri = URI.create(chatBaseUrl.trim());
            String host = uri.getHost();
            if (host != null) {
                String lower = host.toLowerCase(Locale.ROOT);
                if ("api.deepseek.com".equals(lower) || lower.endsWith(".deepseek.com")) {
                    return OFFICIAL_SEARCH_BASE;
                }
            }
        } catch (IllegalArgumentException ignored) {
            // ignore
        }
        return null;
    }

    public Path prepareHomeAndPatch(
            Path homeDir,
            String workspaceRoot,
            String permissionMode,
            SettingsModels.ModelProviderConfig provider,
            SettingsModels.ModelRef model,
            List<SettingsModels.McpServerConfig> mcpServers
    ) throws IOException {
        return prepareHomeAndPatch(homeDir, workspaceRoot, permissionMode, provider, model, mcpServers, null);
    }

    public Path prepareHomeAndPatch(
            Path homeDir,
            String workspaceRoot,
            String permissionMode,
            SettingsModels.ModelProviderConfig provider,
            SettingsModels.ModelRef model,
            List<SettingsModels.McpServerConfig> mcpServers,
            String systemInstructions
    ) throws IOException {
        Files.createDirectories(homeDir);
        Files.createDirectories(homeDir.resolve("profiles"));
        Files.createDirectories(homeDir.resolve("skills"));

        String sandboxMode = sandboxModeFor(permissionMode);
        ArrayNode rows = buildPatchRows(workspaceRoot, sandboxMode, provider, model, mcpServers, systemInstructions);

        Path patchFile = homeDir.resolve("cca.patch.json");
        Files.writeString(
                patchFile,
                objectMapper.writerWithDefaultPrettyPrinter().writeValueAsString(rows),
                StandardCharsets.UTF_8
        );
        return patchFile;
    }

    ArrayNode buildPatchRows(
            String workspaceRoot,
            String sandboxMode,
            SettingsModels.ModelProviderConfig provider,
            SettingsModels.ModelRef model,
            List<SettingsModels.McpServerConfig> mcpServers
    ) {
        return buildPatchRows(workspaceRoot, sandboxMode, provider, model, mcpServers, null);
    }

    ArrayNode buildPatchRows(
            String workspaceRoot,
            String sandboxMode,
            SettingsModels.ModelProviderConfig provider,
            SettingsModels.ModelRef model,
            List<SettingsModels.McpServerConfig> mcpServers,
            String systemInstructions
    ) {
        ArrayNode rows = objectMapper.createArrayNode();

        // 1. llm-pi-ai 路由配置
        ObjectNode llmRow = rows.addObject();
        llmRow.put("id", "llm-pi-ai");
        ObjectNode providersObj = llmRow.putObject("config").putObject("providers");
        if (provider != null && model != null && model.modelId() != null && !model.modelId().isBlank()) {
            ObjectNode routeNode = providersObj.putObject(ROUTE_ID);
            if (provider.apiKey() != null && !provider.apiKey().isBlank()) {
                routeNode.put("apiKeyEnv", credentialEnvName(ROUTE_ID));
            }
            routeNode.put("displayName", ROUTE_ID);
            routeNode.put("api", piAiApiFor(provider.type(), provider.wireApi()));
            routeNode.put("baseURL", provider.baseUrl().trim().replaceAll("/+$", ""));
            String reasoning = piAiReasoningFor(model.reasoningEffort());
            if (reasoning != null) {
                routeNode.put("reasoning", reasoning);
            }
            ArrayNode modelsArr = routeNode.putArray("models");
            ObjectNode m = modelsArr.addObject();
            m.put("id", model.modelId());
            Integer contextWindow = resolveContextWindow(provider, model.modelId());
            if (contextWindow != null && contextWindow > 0) {
                m.put("contextWindow", contextWindow);
            }
            if (reasoning != null && !"off".equals(reasoning)) {
                m.putObject("reasoningEfforts").put(reasoning, reasoning);
            }
        }

        // 2. sandbox-policy
        ObjectNode sandboxRow = rows.addObject();
        sandboxRow.put("id", "sandbox-policy");
        ObjectNode sandboxCfg = sandboxRow.putObject("config");
        sandboxCfg.put("mode", sandboxMode);
        sandboxCfg.put("workspaceRoot", workspaceRoot);

        // 3. approval（非交互自动放行）
        ObjectNode approvalRow = rows.addObject();
        approvalRow.put("id", "approval");
        approvalRow.putObject("config").put("policy", "never");

        // 4. permission presets
        ObjectNode permissionRow = rows.addObject();
        permissionRow.put("id", "permission");
        ObjectNode permCfg = permissionRow.putObject("config");
        permCfg.put("defaultPreset", sandboxMode);
        ObjectNode presets = permCfg.putObject("presets");
        presets.putObject("read-only").put("sandbox", "read-only").put("approval", "never");
        presets.putObject("workspace-write").put("sandbox", "workspace-write").put("approval", "never");
        presets.putObject("danger-full-access").put("sandbox", "danger-full-access").put("approval", "never");

        if (systemInstructions != null && !systemInstructions.isBlank()) {
            ObjectNode sysRow = rows.addObject();
            sysRow.put("id", "system-prompt");
            sysRow.putObject("config").put("personaPrefix", systemInstructions);
        }

        // 5. agent-default-model & web-search-deepseek
        if (provider != null && model != null && model.modelId() != null && !model.modelId().isBlank()) {
            ObjectNode defaultModelRow = rows.addObject();
            defaultModelRow.put("id", "agent-default-model");
            ObjectNode defCfg = defaultModelRow.putObject("config");
            defCfg.put("provider", ROUTE_ID);
            defCfg.put("model", model.modelId());

            ObjectNode searchRow = rows.addObject();
            searchRow.put("id", "web-search-deepseek");
            ObjectNode searchCfg = searchRow.putObject("config");
            boolean hasApiKey = provider.apiKey() != null && !provider.apiKey().isBlank();
            searchCfg.put("apiKeyEnv", hasApiKey ? credentialEnvName(ROUTE_ID) : DSH_SEARCH_API_KEY_ENV);
            searchCfg.put("model", "deepseek-v4-flash");
            searchCfg.put("apiVersion", "2023-06-01");
            searchCfg.put("maxTokens", 4096);
            searchCfg.put("maxUses", 5);
            String searchBase = resolveSearchBaseUrl(provider.baseUrl(), System.getenv());
            if (searchBase != null) {
                searchCfg.put("baseURL", searchBase.endsWith(DEEPSEEK_SEARCH_PATH)
                        ? searchBase
                        : searchBase.replaceAll("/+$", ""));
            }
        }

        // 6. Enabled MCP servers via insert
        if (mcpServers != null && !mcpServers.isEmpty()) {
            ArrayNode inserts = objectMapper.createArrayNode();
            Set<String> usedNames = new HashSet<>();
            for (SettingsModels.McpServerConfig server : mcpServers) {
                if (!server.enabled()) {
                    continue;
                }
                String serverName = uniqueMcpServerName(server.name() != null ? server.name() : server.id(), usedNames);
                ObjectNode insertEntry = inserts.addObject();
                insertEntry.put("id", "cca-mcp-" + serverName);
                insertEntry.put("name", "@deepseek-ai/dsh-mcp-client");
                ObjectNode cfg = insertEntry.putObject("config");
                cfg.put("serverName", serverName);
                cfg.put("toolCallTimeoutMs", server.timeout() != null && server.timeout() > 0 ? server.timeout() : 60_000);
                cfg.put("failOnStartupError", false);
                if ("http".equals(server.type())) {
                    cfg.put("transport", "streamable-http");
                    cfg.put("url", server.url() != null ? server.url() : "");
                    ObjectNode headers = cfg.putObject("headers");
                    if (server.headers() != null) {
                        server.headers().forEach(headers::put);
                    }
                } else {
                    cfg.put("transport", "stdio");
                    cfg.put("command", server.command() != null ? server.command() : "");
                    ArrayNode args = cfg.putArray("args");
                    if (server.args() != null) {
                        server.args().forEach(args::add);
                    }
                    ObjectNode envNode = cfg.putObject("env");
                    if (server.env() != null) {
                        server.env().forEach(envNode::put);
                    }
                    cfg.put("cwd", server.cwd() != null && !server.cwd().isBlank() ? server.cwd() : workspaceRoot);
                }
            }
            if (!inserts.isEmpty()) {
                rows.addObject().set("insert", inserts);
            }
        }

        return rows;
    }

    private static Integer resolveContextWindow(SettingsModels.ModelProviderConfig provider, String modelId) {
        if (provider.models() == null) {
            return null;
        }
        for (SettingsModels.ModelEntry entry : provider.models()) {
            if (modelId.equals(entry.id()) && entry.contextWindowTokens() != null && entry.contextWindowTokens() > 0) {
                return entry.contextWindowTokens();
            }
        }
        return null;
    }

    private static String uniqueMcpServerName(String raw, Set<String> used) {
        String sanitized = (raw == null ? "" : raw).replaceAll("[^A-Za-z0-9_-]", "_");
        if (sanitized.length() > 32) {
            sanitized = sanitized.substring(0, 32);
        }
        String base = sanitized.isEmpty() ? "mcp" : sanitized;
        String candidate = base;
        int idx = 2;
        while (!used.add(candidate)) {
            String suffix = "_" + idx++;
            int maxBase = Math.max(1, 32 - suffix.length());
            candidate = (base.length() > maxBase ? base.substring(0, maxBase) : base) + suffix;
        }
        return candidate;
    }

    public static List<String> resolveDshCommand() {
        return resolveDshCommand(Path.of("").toAbsolutePath().normalize());
    }

    public static List<String> resolveDshCommand(Path startDir) {
        String custom = System.getenv("CCA_DSH_PATH");
        if (custom == null || custom.isBlank()) {
            custom = System.getenv("DSH_BIN");
        }
        if (custom != null && !custom.isBlank()) {
            String trimmed = custom.trim();
            if (trimmed.endsWith(".js") || trimmed.endsWith(".mjs") || trimmed.endsWith(".cjs")) {
                return List.of("node", trimmed);
            }
            return List.of(trimmed);
        }
        // 兼容容器 WORKDIR /app 等浅层目录，避免 List.of 传入 null 父目录触发 NPE
        Path base = startDir != null ? startDir.toAbsolutePath().normalize() : null;
        for (int depth = 0; depth < 3 && base != null; depth++, base = base.getParent()) {
            Path bin = base.resolve("node_modules").resolve("@deepseek-ai").resolve("dsh").resolve("lib").resolve("bin.js");
            if (Files.isRegularFile(bin)) {
                return List.of("node", bin.toString());
            }
            Path altBin = base.resolve("node_modules").resolve(".bin").resolve("dsh");
            if (Files.isRegularFile(altBin)) {
                return List.of(altBin.toString());
            }
        }
        return List.of("dsh");
    }
}
