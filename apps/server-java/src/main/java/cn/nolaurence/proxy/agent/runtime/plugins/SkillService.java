package cn.nolaurence.proxy.agent.runtime.plugins;

import cn.nolaurence.proxy.agent.config.CcaProperties;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/**
 * 对应 apps/server/src/skills.ts，管理 $DATA_DIR/skills 与配置目录中的 SKILL.md。
 */
@Service
public class SkillService {

    private static final Pattern SKILL_NAME_PATTERN = Pattern.compile("^[a-z0-9][a-z0-9-]{0,63}$");
    private static final Pattern FRONTMATTER_PATTERN = Pattern.compile("^---\\s*\\R([\\s\\S]*?)\\R---\\s*\\R?([\\s\\S]*)$");

    private final CcaProperties properties;
    private final AppStoreService store;
    private final PluginService pluginService;

    public SkillService(CcaProperties properties, AppStoreService store) {
        this(properties, store, null);
    }

    @Autowired
    public SkillService(CcaProperties properties, AppStoreService store, PluginService pluginService) {
        this.properties = properties;
        this.store = store;
        this.pluginService = pluginService;
    }

    public List<SettingsModels.SkillInfo> listSkills() {
        Set<String> disabled = new HashSet<>(store.getSettings().getDisabledSkills());
        List<SettingsModels.SkillInfo> out = new ArrayList<>();
        Set<String> seen = new HashSet<>();

        scanSkillDir(properties.skillsDir(), "platform", true, null, disabled, seen, out);
        for (String extra : store.getSettings().getSkillDirectories()) {
            if (extra != null && !extra.isBlank()) {
                scanSkillDir(Path.of(extra.trim()), "platform", false, null, disabled, seen, out);
            }
        }
        if (pluginService != null) {
            for (Map.Entry<String, Path> entry : pluginService.enabledPluginSkillDirectories().entrySet()) {
                scanSkillDir(entry.getValue(), "platform", false, entry.getKey(), disabled, seen, out);
            }
        }
        out.sort(Comparator.comparing(SettingsModels.SkillInfo::name));
        return out;
    }

    public SettingsModels.SkillInfo saveSkill(String name, String description, String content) {
        String normalized = name == null ? "" : name.trim().toLowerCase();
        if (!SKILL_NAME_PATTERN.matcher(normalized).matches()) {
            throw new IllegalArgumentException("技能名称需为小写字母、数字和中划线（1-64 字符）");
        }
        String desc = description == null ? "" : description.trim();
        String body = content == null ? "" : content;
        Path dir = properties.skillsDir().resolve(normalized);
        try {
            Files.createDirectories(dir);
            String markdown = "---\nname: " + normalized + "\ndescription: " + desc.replace("\n", " ") + "\n---\n\n" + body;
            Files.writeString(dir.resolve("SKILL.md"), markdown, StandardCharsets.UTF_8);
            boolean disabled = store.getSettings().getDisabledSkills().contains(normalized);
            return new SettingsModels.SkillInfo(normalized, desc, dir.toString(), body, disabled, true, "platform", null);
        } catch (IOException ex) {
            throw new IllegalStateException("保存技能失败: " + ex.getMessage(), ex);
        }
    }

    public void deleteSkill(String name) {
        String normalized = name == null ? "" : name.trim().toLowerCase();
        if (!SKILL_NAME_PATTERN.matcher(normalized).matches()) {
            throw new IllegalArgumentException("技能名称无效");
        }
        Path dir = properties.skillsDir().resolve(normalized).normalize();
        if (!dir.startsWith(properties.skillsDir()) || !Files.exists(dir)) {
            throw new IllegalArgumentException("技能不存在");
        }
        try (Stream<Path> walk = Files.walk(dir)) {
            walk.sorted(Comparator.reverseOrder()).forEach(p -> {
                try {
                    Files.deleteIfExists(p);
                } catch (IOException ignored) {
                    // ignore
                }
            });
        } catch (IOException ex) {
            throw new IllegalStateException("删除技能失败: " + ex.getMessage(), ex);
        }
    }

    private void scanSkillDir(
            Path root,
            String scope,
            boolean builtin,
            String pluginName,
            Set<String> disabled,
            Set<String> seen,
            List<SettingsModels.SkillInfo> out
    ) {
        if (root == null || !Files.isDirectory(root)) {
            return;
        }
        try (DirectoryStream<Path> stream = Files.newDirectoryStream(root)) {
            for (Path sub : stream) {
                if (!Files.isDirectory(sub)) {
                    continue;
                }
                Path skillMd = sub.resolve("SKILL.md");
                if (!Files.isRegularFile(skillMd)) {
                    continue;
                }
                String raw = Files.readString(skillMd, StandardCharsets.UTF_8);
                String name = sub.getFileName().toString();
                String description = "";
                String body = raw;
                Matcher m = FRONTMATTER_PATTERN.matcher(raw);
                if (m.matches()) {
                    String fm = m.group(1);
                    body = m.group(2).stripLeading();
                    for (String line : fm.split("\\R")) {
                        int colon = line.indexOf(':');
                        if (colon > 0) {
                            String key = line.substring(0, colon).trim();
                            String val = line.substring(colon + 1).trim().replaceAll("^[\"']|[\"']$", "");
                            if ("name".equals(key) && !val.isEmpty()) {
                                name = val;
                            } else if ("description".equals(key)) {
                                description = val;
                            }
                        }
                    }
                }
                if (seen.add(name)) {
                    out.add(new SettingsModels.SkillInfo(
                            name, description, sub.toString(), body, disabled.contains(name), builtin, scope, pluginName
                    ));
                }
            }
        } catch (IOException ignored) {
            // ignore unreadable skill directories
        }
    }
}
