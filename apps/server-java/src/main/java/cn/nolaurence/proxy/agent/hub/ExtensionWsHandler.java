package cn.nolaurence.proxy.agent.hub;

import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService;
import cn.nolaurence.proxy.agent.runtime.plugins.PluginService;
import cn.nolaurence.proxy.agent.runtime.plugins.SkillService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Component;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;

/**
 * M3 扩展能力 WS 指令处理器：MCP 服务器（3）、Skills（3）、插件市场与安装（8），共 14 个指令。
 */
@Component
public class ExtensionWsHandler implements WsCommandHandler {

    private static final Set<String> TYPES = Set.of(
            "mcp.list",
            "mcp.save",
            "mcp.delete",
            "skills.list",
            "skill.save",
            "skill.delete",
            "plugins.marketplaces.list",
            "plugins.marketplace.add",
            "plugins.marketplace.remove",
            "plugins.marketplace.browse",
            "plugins.list",
            "plugins.install",
            "plugins.uninstall",
            "plugins.setEnabled"
    );

    private final AppStoreService store;
    private final SkillService skillService;
    private final PluginService pluginService;
    private final ThreadCoordinatorService coordinator;
    private final ObjectMapper objectMapper;

    public ExtensionWsHandler(
            AppStoreService store,
            SkillService skillService,
            PluginService pluginService,
            ThreadCoordinatorService coordinator,
            ObjectMapper objectMapper
    ) {
        this.store = store;
        this.skillService = skillService;
        this.pluginService = pluginService;
        this.coordinator = coordinator;
        this.objectMapper = objectMapper;
    }

    @Override
    public Set<String> supportedTypes() {
        return TYPES;
    }

    @Override
    public Object handle(WsClientSession conn, String type, JsonNode msg, AgentWebSocketHub hub) throws Exception {
        return switch (type) {
            case "mcp.list" -> AgentWebSocketHub.isAdmin(conn) ? store.getSettings().getMcpServers() : List.of();
            case "mcp.save" -> {
                AgentWebSocketHub.requireAdmin(conn);
                SettingsModels.McpServerConfig server = objectMapper.treeToValue(msg.get("server"), SettingsModels.McpServerConfig.class);
                if (server == null || server.id() == null || server.id().isBlank()) {
                    throw new IllegalArgumentException("MCP 服务器标识不能为空");
                }
                SettingsModels.AppSettings next = store.getSettings().copy();
                List<SettingsModels.McpServerConfig> list = new ArrayList<>(next.getMcpServers());
                list.removeIf(s -> server.id().equals(s.id()));
                list.add(server);
                next.setMcpServers(list);
                store.saveSettings(next);
                hub.broadcastSettings();
                yield server;
            }
            case "mcp.delete" -> {
                AgentWebSocketHub.requireAdmin(conn);
                String idToDelete = msg.path("idToDelete").asText("");
                SettingsModels.AppSettings next = store.getSettings().copy();
                List<SettingsModels.McpServerConfig> list = new ArrayList<>(next.getMcpServers());
                list.removeIf(s -> idToDelete.equals(s.id()));
                next.setMcpServers(list);
                store.saveSettings(next);
                hub.broadcastSettings();
                yield null;
            }
            case "skills.list" -> skillService.listSkills();
            case "skill.save" -> {
                AgentWebSocketHub.requireAdmin(conn);
                SettingsModels.SkillInfo saved = skillService.saveSkill(
                        msg.path("name").asText(""),
                        msg.path("description").asText(""),
                        msg.path("content").asText("")
                );
                hub.broadcastSkills(skillService.listSkills());
                yield saved;
            }
            case "skill.delete" -> {
                AgentWebSocketHub.requireAdmin(conn);
                skillService.deleteSkill(msg.path("name").asText(""));
                hub.broadcastSkills(skillService.listSkills());
                yield null;
            }
            case "plugins.marketplaces.list" -> pluginService.listMarketplaces();
            case "plugins.marketplace.add" -> {
                AgentWebSocketHub.requireAdmin(conn);
                yield pluginService.addMarketplace(msg.path("source").asText(""));
            }
            case "plugins.marketplace.remove" -> {
                AgentWebSocketHub.requireAdmin(conn);
                pluginService.removeMarketplace(msg.path("marketplaceId").asText(""));
                yield null;
            }
            case "plugins.marketplace.browse" -> pluginService.browseMarketplace(msg.path("marketplaceId").asText(""));
            case "plugins.list" -> pluginService.listInstalledPlugins();
            case "plugins.install" -> {
                AgentWebSocketHub.requireAdmin(conn);
                ensureIdle("安装插件");
                String sub = msg.has("subdirectory") && msg.get("subdirectory").isTextual() ? msg.get("subdirectory").asText() : null;
                var result = pluginService.installPlugin(msg.path("source").asText(""), sub);
                hub.broadcastSkills(skillService.listSkills());
                yield result;
            }
            case "plugins.uninstall" -> {
                AgentWebSocketHub.requireAdmin(conn);
                ensureIdle("卸载插件");
                pluginService.uninstallPlugin(msg.path("name").asText(""));
                hub.broadcastSkills(skillService.listSkills());
                yield null;
            }
            case "plugins.setEnabled" -> {
                AgentWebSocketHub.requireAdmin(conn);
                ensureIdle("切换插件");
                pluginService.setPluginEnabled(msg.path("name").asText(""), msg.path("enabled").asBoolean(true));
                hub.broadcastSkills(skillService.listSkills());
                yield null;
            }
            default -> throw new IllegalArgumentException("不支持的指令: " + type);
        };
    }

    private void ensureIdle(String action) {
        if (!coordinator.runningThreadIds().isEmpty()) {
            throw new IllegalStateException("当前仍有任务运行,请停止或等待完成后再" + action);
        }
    }
}
