package cn.nolaurence.proxy.agent.workspace;

import cn.nolaurence.proxy.agent.config.CcaProperties;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Comparator;
import java.util.UUID;
import java.util.stream.Stream;

/**
 * 对应 apps/server/src/workspaceProjects.ts，管理工作区目录创建与归属校验。
 */
@Service
public class WorkspaceProjectService {

    private static final int MAX_WORKSPACE_NAME_LENGTH = 80;

    private final CcaProperties properties;
    private final AppStoreService store;

    public WorkspaceProjectService(CcaProperties properties, AppStoreService store) {
        this.properties = properties;
        this.store = store;
    }

    public static String normalizeWorkspaceName(String input) {
        String name = input == null ? "" : input.trim();
        if (name.isEmpty()) {
            throw new IllegalArgumentException("请输入工作区名称");
        }
        if (name.codePointCount(0, name.length()) > MAX_WORKSPACE_NAME_LENGTH) {
            throw new IllegalArgumentException("工作区名称不能超过 " + MAX_WORKSPACE_NAME_LENGTH + " 个字符");
        }
        for (int i = 0; i < name.length(); i++) {
            char ch = name.charAt(i);
            if (ch <= 0x1f || ch == 0x7f) {
                throw new IllegalArgumentException("工作区名称不能包含控制字符");
            }
        }
        return name;
    }

    public WorkspaceModels.Project createUserWorkspace(String ownerId, String inputName) {
        String normalizedOwner = ownerId == null ? "" : ownerId.trim();
        if (normalizedOwner.isEmpty()) {
            throw new IllegalArgumentException("工作区所有者无效");
        }
        String name = normalizeWorkspaceName(inputName);
        Path workspaceRoot = properties.workspaceRootPath();
        String id = UUID.randomUUID().toString();
        Path projectPath = null;
        try {
            Files.createDirectories(workspaceRoot);
            Path realRoot = workspaceRoot.toRealPath();
            projectPath = realRoot.resolve(id);
            Files.createDirectory(projectPath);
            String realProjectPath = projectPath.toRealPath().toString();
            WorkspaceModels.Project project = new WorkspaceModels.Project(id, name, realProjectPath, normalizedOwner);
            store.addProject(project);
            return project;
        } catch (RuntimeException ex) {
            cleanupDirectory(projectPath);
            throw ex;
        } catch (IOException ex) {
            cleanupDirectory(projectPath);
            throw new IllegalStateException("创建工作区目录失败: " + ex.getMessage(), ex);
        }
    }

    private static void cleanupDirectory(Path dir) {
        if (dir == null || !Files.exists(dir)) {
            return;
        }
        try (Stream<Path> walk = Files.walk(dir)) {
            walk.sorted(Comparator.reverseOrder()).forEach(path -> {
                try {
                    Files.deleteIfExists(path);
                } catch (IOException ignored) {
                    // ignore cleanup failure
                }
            });
        } catch (IOException ignored) {
            // ignore cleanup failure
        }
    }
}
