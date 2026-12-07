package cn.nolaurence.proxy.agent.runtime.dsh;

import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

/**
 * 对应 apps/server/src/dsh/dshConfig.ts，生成会话专属 $DSH_HOME 与 --patch JSON 覆盖配置。
 */
@Component
public class DshConfigGenerator {

    public static final String ROUTE_ID = "cca-primary";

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
        if ("anthropic".equals(providerType)) {
            return "anthropic-messages";
        }
        return "responses".equals(wireApi) ? "openai-responses" : "openai-completions";
    }

    public static String piAiReasoningFor(String effort) {
        if (effort == null || effort.isBlank()) {
            return null;
        }
        return "none".equals(effort) ? "off" : effort;
    }

    public Path prepareHomeAndPatch(
            Path homeDir,
            String workspaceRoot,
            String permissionMode,
            SettingsModels.ModelProviderConfig provider,
            SettingsModels.ModelRef model,
            String gatewayBaseUrl,
            String gatewayToken,
            List<SettingsModels.McpServerConfig> mcpServers
    ) throws IOException {
        Files.createDirectories(homeDir);
        Files.createDirectories(homeDir.resolve("skills"));

        ObjectNode patch = objectMapper.createObjectNode();
        ObjectNode plugins = patch.putObject("plugins");

        // Sandbox plugin
        ObjectNode sandbox = plugins.putObject("sandbox");
        sandbox.put("mode", sandboxModeFor(permissionMode));
        sandbox.put("workspaceRoot", workspaceRoot);

        // BYOK LLM route via local gateway
        if (provider != null && model != null) {
            ObjectNode llm = plugins.putObject("llm-pi-ai:" + ROUTE_ID);
            llm.put("provider", ROUTE_ID);
            llm.put("api", piAiApiFor(provider.type(), provider.wireApi()));
            llm.put("baseUrl", gatewayBaseUrl);
            llm.put("apiKey", gatewayToken);
            String reasoning = piAiReasoningFor(model.reasoningEffort());
            if (reasoning != null) {
                llm.put("reasoning", reasoning);
            }
            ArrayNode modelsArr = llm.putArray("models");
            ObjectNode m = modelsArr.addObject();
            m.put("id", model.modelId());
            m.put("name", model.modelId());
        }

        // Enabled MCP servers
        if (mcpServers != null) {
            for (SettingsModels.McpServerConfig server : mcpServers) {
                if (!server.enabled()) {
                    continue;
                }
                ObjectNode row = plugins.putObject("mcp-client:cca-" + server.id());
                row.put("serverName", server.name());
                if ("http".equals(server.type())) {
                    row.put("transport", "streamable-http");
                    row.put("url", server.url());
                } else {
                    row.put("transport", "stdio");
                    row.put("command", server.command());
                    ArrayNode args = row.putArray("args");
                    if (server.args() != null) {
                        server.args().forEach(args::add);
                    }
                    row.put("cwd", server.cwd() != null && !server.cwd().isBlank() ? server.cwd() : workspaceRoot);
                }
            }
        }

        Path patchFile = homeDir.resolve("cca-patch.json");
        Files.writeString(patchFile, objectMapper.writerWithDefaultPrettyPrinter().writeValueAsString(patch), StandardCharsets.UTF_8);
        return patchFile;
    }

    public static List<String> resolveDshCommand() {
        String custom = System.getenv("CCA_DSH_PATH");
        if (custom != null && !custom.isBlank()) {
            return List.of(custom.trim());
        }
        Path cwd = Path.of("").toAbsolutePath().normalize();
        for (Path base : List.of(cwd, cwd.getParent(), cwd.getParent() != null ? cwd.getParent().getParent() : cwd)) {
            if (base == null) {
                continue;
            }
            Path bin = base.resolve("node_modules").resolve("@deepseek-ai").resolve("dsh").resolve("dist").resolve("bin.js");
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
