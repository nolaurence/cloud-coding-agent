package cn.nolaurence.proxy.agent.runtime.plugins;

import cn.nolaurence.proxy.agent.config.CcaProperties;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;

/**
 * 对应 apps/server/src/agentPlugins.ts + agentPluginCatalog.ts，管理插件市场与已安装插件生命周期。
 */
@Service
public class PluginService {

    private static final List<String> MANIFEST_PATHS = List.of(
            "plugin.json",
            ".codex-plugin/plugin.json",
            ".claude-plugin/plugin.json",
            ".cursor-plugin/plugin.json"
    );

    private final CcaProperties properties;
    private final ObjectMapper objectMapper;

    public static class PluginsState {
        public List<InstalledRecord> installed = new ArrayList<>();
        public List<MarketplaceRecord> marketplaces = new ArrayList<>();
    }

    public static class InstalledRecord {
        public String name;
        public String source;
        public String subdirectory;
        public long installedAt;
        public boolean enabled = true;
    }

    public static class MarketplaceRecord {
        public String id;
        public String name;
        public String description;
        public String source;
        public String kind;
    }

    public PluginService(CcaProperties properties, ObjectMapper objectMapper) {
        this.properties = properties;
        this.objectMapper = objectMapper;
    }

    public synchronized List<RuntimeModels.PluginMarketplace> listMarketplaces() {
        List<RuntimeModels.PluginMarketplace> out = new ArrayList<>();
        List<RuntimeModels.MarketplacePlugin> builtin = scanLocalRepoPlugins();
        out.add(new RuntimeModels.PluginMarketplace("builtin", "内置插件库", "随仓库发布的官方插件", "builtin", "builtin", builtin.size()));
        for (MarketplaceRecord rec : loadState().marketplaces) {
            out.add(new RuntimeModels.PluginMarketplace(rec.id, rec.name, rec.description, rec.source, rec.kind, 0));
        }
        return out;
    }

    public synchronized RuntimeModels.PluginMarketplace addMarketplace(String source) {
        String trimmed = source == null ? "" : source.trim();
        if (trimmed.isEmpty()) {
            throw new IllegalArgumentException("插件市场地址不能为空");
        }
        PluginsState state = loadState();
        String id = "mkt-" + UUID.randomUUID().toString().substring(0, 8);
        MarketplaceRecord rec = new MarketplaceRecord();
        rec.id = id;
        rec.name = trimmed;
        rec.description = "自定义插件市场";
        rec.source = trimmed;
        rec.kind = trimmed.startsWith("http://") || trimmed.startsWith("https://") ? "remote" : "local";
        state.marketplaces.add(rec);
        saveState(state);
        return new RuntimeModels.PluginMarketplace(rec.id, rec.name, rec.description, rec.source, rec.kind, 0);
    }

    public synchronized void removeMarketplace(String marketplaceId) {
        if ("builtin".equals(marketplaceId)) {
            throw new IllegalArgumentException("内置插件市场不可移除");
        }
        PluginsState state = loadState();
        boolean removed = state.marketplaces.removeIf(m -> marketplaceId.equals(m.id));
        if (!removed) {
            throw new IllegalArgumentException("插件市场不存在");
        }
        saveState(state);
    }

    public synchronized List<RuntimeModels.MarketplacePlugin> browseMarketplace(String marketplaceId) {
        if ("builtin".equals(marketplaceId)) {
            return scanLocalRepoPlugins();
        }
        return List.of();
    }

    public synchronized List<RuntimeModels.InstalledPlugin> listInstalledPlugins() {
        List<RuntimeModels.InstalledPlugin> out = new ArrayList<>();
        for (InstalledRecord rec : loadState().installed) {
            out.add(inspectInstalledPlugin(rec));
        }
        out.sort(Comparator.comparing(RuntimeModels.InstalledPlugin::name));
        return out;
    }

    /**
     * 返回所有已启用插件的有效技能根目录（key 为插件名，value 为含子技能目录的 skills 根目录）。
     */
    public synchronized Map<String, Path> enabledPluginSkillDirectories() {
        Map<String, Path> dirs = new LinkedHashMap<>();
        for (InstalledRecord rec : loadState().installed) {
            if (!rec.enabled || rec.name == null || rec.name.isBlank()) {
                continue;
            }
            Path pluginRoot = properties.pluginsDir().resolve(rec.name).normalize();
            if (!pluginRoot.startsWith(properties.pluginsDir().normalize()) || !Files.isDirectory(pluginRoot)) {
                continue;
            }
            Path skillsDir = resolvePluginSkillsDir(pluginRoot);
            if (skillsDir != null && Files.isDirectory(skillsDir)) {
                dirs.put(rec.name, skillsDir);
            }
        }
        return dirs;
    }

    public synchronized RuntimeModels.PluginInstallResult installPlugin(String source, String subdirectory) {
        String trimmed = source == null ? "" : source.trim();
        if (trimmed.isEmpty()) {
            throw new IllegalArgumentException("插件来源不能为空");
        }
        Path sourceDir = resolveSourceDirectory(trimmed, subdirectory);
        String name = derivePluginName(sourceDir);
        Path destDir = properties.pluginsDir().resolve(name);
        try {
            deleteRecursively(destDir);
            copyDirectory(sourceDir, destDir);
        } catch (IOException ex) {
            throw new IllegalStateException("安装插件失败: " + ex.getMessage(), ex);
        }

        PluginsState state = loadState();
        state.installed.removeIf(r -> name.equals(r.name));
        InstalledRecord rec = new InstalledRecord();
        rec.name = name;
        rec.source = trimmed;
        rec.subdirectory = subdirectory;
        rec.installedAt = System.currentTimeMillis();
        rec.enabled = true;
        state.installed.add(rec);
        saveState(state);

        RuntimeModels.InstalledPlugin inspected = inspectInstalledPlugin(rec);
        return new RuntimeModels.PluginInstallResult(inspected, inspected.skills().size(), inspected.warnings());
    }

    public synchronized void uninstallPlugin(String name) {
        PluginsState state = loadState();
        boolean removed = state.installed.removeIf(r -> name.equals(r.name));
        if (!removed) {
            throw new IllegalArgumentException("插件未安装: " + name);
        }
        saveState(state);
        try {
            deleteRecursively(properties.pluginsDir().resolve(name));
        } catch (IOException ignored) {
            // ignore
        }
    }

    public synchronized void setPluginEnabled(String name, boolean enabled) {
        PluginsState state = loadState();
        InstalledRecord target = state.installed.stream()
                .filter(r -> name.equals(r.name))
                .findFirst()
                .orElseThrow(() -> new IllegalArgumentException("插件未安装: " + name));
        target.enabled = enabled;
        saveState(state);
    }

    private List<RuntimeModels.MarketplacePlugin> scanLocalRepoPlugins() {
        List<RuntimeModels.MarketplacePlugin> out = new ArrayList<>();
        Path localPlugins = resolveLocalPluginsDir();
        if (localPlugins == null || !Files.isDirectory(localPlugins)) {
            return out;
        }
        Map<String, Boolean> installedNames = new LinkedHashMap<>();
        for (InstalledRecord rec : loadState().installed) {
            installedNames.put(rec.name, Boolean.TRUE);
        }
        try (DirectoryStream<Path> stream = Files.newDirectoryStream(localPlugins)) {
            for (Path dir : stream) {
                if (!Files.isDirectory(dir)) {
                    continue;
                }
                Path manifest = findManifest(dir);
                if (manifest == null) {
                    continue;
                }
                JsonNode json = objectMapper.readTree(Files.readString(manifest, StandardCharsets.UTF_8));
                String name = json.path("name").asText(dir.getFileName().toString());
                out.add(new RuntimeModels.MarketplacePlugin(
                        name,
                        "builtin",
                        name,
                        json.path("description").asText(""),
                        "builtin:" + dir.getFileName(),
                        null,
                        textOrNull(json, "version"),
                        json.path("author").isTextual() ? json.path("author").asText() : textOrNull(json.path("author"), "name"),
                        textOrNull(json, "homepage"),
                        textOrNull(json, "license"),
                        List.of(),
                        "tools",
                        json.has("$schema") ? "agent-plugins-1.0.0" : "compat",
                        installedNames.containsKey(name)
                ));
            }
        } catch (IOException ignored) {
            // ignore
        }
        return out;
    }

    private RuntimeModels.InstalledPlugin inspectInstalledPlugin(InstalledRecord rec) {
        Path dir = properties.pluginsDir().resolve(rec.name);
        String displayName = rec.name;
        String version = null;
        String description = null;
        String conformance = "compat";
        List<RuntimeModels.PluginSkillInfo> skills = new ArrayList<>();
        List<RuntimeModels.PluginMcpServerInfo> mcpServers = new ArrayList<>();
        List<String> warnings = new ArrayList<>();
        String error = null;

        if (!Files.isDirectory(dir)) {
            error = "插件目录缺失";
        } else {
            Path manifest = findManifest(dir);
            if (manifest != null) {
                try {
                    JsonNode json = objectMapper.readTree(Files.readString(manifest, StandardCharsets.UTF_8));
                    displayName = json.path("name").asText(rec.name);
                    version = textOrNull(json, "version");
                    description = textOrNull(json, "description");
                    if (json.has("$schema")) {
                        conformance = "agent-plugins-1.0.0";
                    }
                } catch (Exception ex) {
                    warnings.add("解析 plugin.json 失败: " + ex.getMessage());
                }
            }
            Path skillsDir = resolvePluginSkillsDir(dir);
            if (skillsDir != null && Files.isDirectory(skillsDir)) {
                try (DirectoryStream<Path> stream = Files.newDirectoryStream(skillsDir)) {
                    for (Path sub : stream) {
                        Path skillMd = sub.resolve("SKILL.md");
                        if (Files.isDirectory(sub) && Files.isRegularFile(skillMd)) {
                            String skillName = sub.getFileName().toString();
                            String skillDesc = "";
                            try {
                                String raw = Files.readString(skillMd, StandardCharsets.UTF_8);
                                String[] lines = raw.split("\\R");
                                if (lines.length > 0 && "---".equals(lines[0].trim())) {
                                    for (int i = 1; i < lines.length; i++) {
                                        String line = lines[i];
                                        if ("---".equals(line.trim())) break;
                                        int colon = line.indexOf(':');
                                        if (colon > 0) {
                                            String key = line.substring(0, colon).trim();
                                            String val = line.substring(colon + 1).trim().replaceAll("^[\"']|[\"']$", "");
                                            if ("name".equals(key) && !val.isEmpty()) skillName = val;
                                            else if ("description".equals(key)) skillDesc = val;
                                        }
                                    }
                                }
                            } catch (IOException ignored) {
                                // ignore unreadable SKILL.md metadata
                            }
                            Path relPath = dir.toAbsolutePath().normalize().relativize(sub.toAbsolutePath().normalize());
                            skills.add(new RuntimeModels.PluginSkillInfo(
                                    skillName, skillDesc, relPath.toString().replace('\\', '/'), true, null
                            ));
                        }
                    }
                } catch (IOException ignored) {
                    // ignore
                }
            }
        }

        return new RuntimeModels.InstalledPlugin(
                rec.name, displayName, version, description, null, null, null, null,
                List.of(), rec.source, rec.subdirectory, rec.installedAt, rec.enabled,
                conformance, skills, mcpServers, warnings, error
        );
    }

    private Path resolveSourceDirectory(String source, String subdirectory) {
        Path base;
        if (source.startsWith("builtin:")) {
            String id = source.substring("builtin:".length());
            Path localPlugins = resolveLocalPluginsDir();
            if (localPlugins == null) {
                throw new IllegalArgumentException("未找到内置插件目录");
            }
            base = localPlugins.resolve(id);
        } else if (source.startsWith("http://") || source.startsWith("https://") || source.endsWith(".git")) {
            try {
                Path tmp = Files.createTempDirectory("cca-plugin-clone-");
                Process p = new ProcessBuilder("git", "clone", "--depth", "1", source, tmp.toString()).start();
                if (!p.waitFor(60, TimeUnit.SECONDS) || p.exitValue() != 0) {
                    throw new IllegalStateException("克隆插件仓库失败");
                }
                base = tmp;
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("克隆插件中断");
            } catch (IOException ex) {
                throw new IllegalStateException("克隆插件失败: " + ex.getMessage());
            }
        } else {
            base = Path.of(source).toAbsolutePath().normalize();
        }
        if (subdirectory != null && !subdirectory.isBlank()) {
            base = base.resolve(subdirectory).normalize();
        }
        if (!Files.isDirectory(base)) {
            throw new IllegalArgumentException("插件目录不存在: " + source);
        }
        return base;
    }

    private Path findManifest(Path pluginRoot) {
        for (String rel : MANIFEST_PATHS) {
            Path candidate = pluginRoot.resolve(rel);
            if (Files.isRegularFile(candidate)) {
                return candidate;
            }
        }
        return null;
    }

    private Path resolvePluginSkillsDir(Path pluginRoot) {
        Path normalizedRoot = pluginRoot.toAbsolutePath().normalize();
        Path manifest = findManifest(normalizedRoot);
        if (manifest != null) {
            try {
                JsonNode json = objectMapper.readTree(Files.readString(manifest, StandardCharsets.UTF_8));
                if (!json.has("$schema") && json.has("skills") && json.get("skills").isTextual()) {
                    String customSkills = json.get("skills").asText("").trim();
                    if (!customSkills.isEmpty()) {
                        Path candidate = normalizedRoot.resolve(customSkills).normalize();
                        if (candidate.startsWith(normalizedRoot)) {
                            return candidate;
                        }
                        return null;
                    }
                }
            } catch (Exception ignored) {
                // fallback to default skills directory
            }
        }
        Path defaultDir = normalizedRoot.resolve("skills").normalize();
        return defaultDir.startsWith(normalizedRoot) ? defaultDir : null;
    }

    private String derivePluginName(Path dir) {
        Path manifest = findManifest(dir);
        if (manifest != null) {
            try {
                JsonNode json = objectMapper.readTree(Files.readString(manifest, StandardCharsets.UTF_8));
                String name = json.path("name").asText("").trim().toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9-]+", "-");
                if (!name.isEmpty()) {
                    return name;
                }
            } catch (Exception ignored) {
                // fallback to dir name
            }
        }
        return dir.getFileName().toString().toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9-]+", "-");
    }

    private Path resolveLocalPluginsDir() {
        String custom = System.getenv("CCA_LOCAL_PLUGINS_DIR");
        if (custom != null && !custom.isBlank()) {
            return Path.of(custom.trim()).toAbsolutePath().normalize();
        }
        Path base = Path.of("").toAbsolutePath().normalize();
        for (int depth = 0; depth < 3 && base != null; depth++, base = base.getParent()) {
            if (Files.isDirectory(base.resolve("plugins"))) {
                return base.resolve("plugins");
            }
        }
        return null;
    }

    private Path stateFile() {
        return properties.dataDirPath().resolve("agent-plugins.json");
    }

    private PluginsState loadState() {
        Path file = stateFile();
        if (!Files.isRegularFile(file)) {
            return new PluginsState();
        }
        try {
            return objectMapper.readValue(Files.readString(file, StandardCharsets.UTF_8), PluginsState.class);
        } catch (Exception ignored) {
            return new PluginsState();
        }
    }

    private void saveState(PluginsState state) {
        Path file = stateFile();
        Path tmp = file.resolveSibling(file.getFileName() + ".tmp");
        try {
            Files.writeString(tmp, objectMapper.writerWithDefaultPrettyPrinter().writeValueAsString(state), StandardCharsets.UTF_8);
            Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException ex) {
            throw new IllegalStateException("保存插件状态失败: " + ex.getMessage(), ex);
        }
    }

    private static void copyDirectory(Path src, Path dest) throws IOException {
        try (Stream<Path> walk = Files.walk(src)) {
            for (Path p : walk.toList()) {
                Path target = dest.resolve(src.relativize(p));
                if (Files.isDirectory(p)) {
                    Files.createDirectories(target);
                } else if (Files.isRegularFile(p)) {
                    Files.createDirectories(target.getParent());
                    Files.copy(p, target, StandardCopyOption.REPLACE_EXISTING);
                }
            }
        }
    }

    private static void deleteRecursively(Path dir) throws IOException {
        if (!Files.exists(dir)) {
            return;
        }
        try (Stream<Path> walk = Files.walk(dir)) {
            for (Path p : walk.sorted(Comparator.reverseOrder()).toList()) {
                Files.deleteIfExists(p);
            }
        }
    }

    private static String textOrNull(JsonNode node, String field) {
        if (node == null || !node.isObject()) {
            return null;
        }
        JsonNode c = node.get(field);
        return c != null && c.isTextual() && !c.asText().isBlank() ? c.asText() : null;
    }
}
