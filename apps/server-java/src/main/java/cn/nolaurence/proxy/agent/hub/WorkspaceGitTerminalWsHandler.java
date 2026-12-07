package cn.nolaurence.proxy.agent.hub;

import cn.nolaurence.proxy.agent.git.GitBindingService;
import cn.nolaurence.proxy.agent.git.GitWorkspaceService;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.terminal.TerminalManagerService;
import cn.nolaurence.proxy.agent.workspace.DocumentPreviewService;
import cn.nolaurence.proxy.agent.workspace.WorkspaceFileService;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.stereotype.Component;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;

/**
 * M2 WebSocket 指令处理器：工作区文件（7）、Git 操作与绑定（14）、交互终端（4），共 25 个指令。
 */
@Component
public class WorkspaceGitTerminalWsHandler implements WsCommandHandler {

    private static final Set<String> TYPES = Set.of(
            "files.search",
            "project.files",
            "project.directory.list",
            "project.file.read",
            "project.file.write",
            "project.file.delete",
            "project.document.preview",
            "project.diff",
            "project.git.status",
            "project.git.log",
            "project.git.commitDiff",
            "project.git.fileDiff",
            "project.git.generateCommitMessage",
            "project.git.stage",
            "project.git.unstage",
            "project.git.pull",
            "project.git.push",
            "project.git.commit",
            "git.bindings",
            "git.bind",
            "git.unbind",
            "terminal.open",
            "terminal.write",
            "terminal.resize",
            "terminal.close"
    );

    private final AppStoreService store;
    private final WorkspaceFileService fileService;
    private final DocumentPreviewService documentPreviewService;
    private final GitWorkspaceService gitWorkspaceService;
    private final GitBindingService gitBindingService;
    private final TerminalManagerService terminalManager;

    public WorkspaceGitTerminalWsHandler(
            AppStoreService store,
            WorkspaceFileService fileService,
            DocumentPreviewService documentPreviewService,
            GitWorkspaceService gitWorkspaceService,
            GitBindingService gitBindingService,
            TerminalManagerService terminalManager
    ) {
        this.store = store;
        this.fileService = fileService;
        this.documentPreviewService = documentPreviewService;
        this.gitWorkspaceService = gitWorkspaceService;
        this.gitBindingService = gitBindingService;
        this.terminalManager = terminalManager;
    }

    @Override
    public Set<String> supportedTypes() {
        return TYPES;
    }

    @Override
    public Object handle(WsClientSession conn, String type, JsonNode msg, AgentWebSocketHub hub) {
        String username = conn.getUser().username();
        return switch (type) {
            case "files.search" -> {
                WorkspaceModels.Project p = hub.requireOwnedProject(conn, msg.path("projectId").asText(""));
                yield fileService.searchFiles(p.path(), msg.path("query").asText(""));
            }
            case "project.files" -> {
                WorkspaceModels.Project p = hub.requireOwnedProject(conn, msg.path("projectId").asText(""));
                yield fileService.listProjectFiles(p.path());
            }
            case "project.directory.list" -> {
                WorkspaceModels.Project p = hub.requireOwnedProject(conn, msg.path("projectId").asText(""));
                yield fileService.listProjectDirectory(p.path(), textOrNull(msg, "path"));
            }
            case "project.file.read" -> {
                WorkspaceModels.Project p = hub.requireOwnedProject(conn, msg.path("projectId").asText(""));
                yield fileService.readProjectFile(p.path(), msg.path("path").asText(""));
            }
            case "project.file.write" -> {
                WorkspaceModels.Project p = requireOwnedThreadProject(conn, msg, hub);
                yield fileService.writeProjectFile(
                        p.path(),
                        msg.path("path").asText(""),
                        msg.path("content").asText(""),
                        msg.path("expectedVersion").asText("")
                );
            }
            case "project.file.delete" -> {
                WorkspaceModels.Project p = requireOwnedThreadProject(conn, msg, hub);
                fileService.deleteProjectFile(p.path(), msg.path("path").asText(""));
                yield null;
            }
            case "project.document.preview" -> {
                WorkspaceModels.Project p = hub.requireOwnedProject(conn, msg.path("projectId").asText(""));
                yield documentPreviewService.preview(p.path(), msg.path("path").asText(""));
            }
            case "project.diff" -> {
                WorkspaceModels.Project p = hub.requireOwnedProject(conn, msg.path("projectId").asText(""));
                yield gitWorkspaceService.projectDiff(Path.of(p.path()));
            }
            case "project.git.status" -> {
                Path gitRoot = resolveGitRoot(conn, msg, false, hub);
                yield gitWorkspaceService.status(gitRoot);
            }
            case "project.git.log" -> {
                Path gitRoot = resolveGitRoot(conn, msg, false, hub);
                Integer limit = msg.has("limit") && msg.get("limit").isInt() ? msg.get("limit").asInt() : null;
                yield gitWorkspaceService.log(gitRoot, limit, textOrNull(msg, "query"));
            }
            case "project.git.commitDiff" -> {
                Path gitRoot = resolveGitRoot(conn, msg, false, hub);
                yield gitWorkspaceService.commitDiff(gitRoot, msg.path("hash").asText(""));
            }
            case "project.git.fileDiff" -> {
                Path gitRoot = resolveGitRoot(conn, msg, false, hub);
                yield gitWorkspaceService.fileDiff(gitRoot, msg.path("path").asText(""), msg.path("staged").asBoolean(false));
            }
            case "project.git.generateCommitMessage" -> {
                Path gitRoot = resolveGitRoot(conn, msg, true, hub);
                yield gitWorkspaceService.generateHeuristicCommitMessage(
                        gitRoot, textOrNull(msg, "expectedHead"), msg.path("expectedIndexTree").asText("")
                );
            }
            case "project.git.stage" -> {
                Path gitRoot = resolveGitRoot(conn, msg, true, hub);
                yield gitWorkspaceService.stageFiles(
                        gitRoot, readStringList(msg.get("paths")), textOrNull(msg, "expectedHead"), msg.path("expectedIndexTree").asText("")
                );
            }
            case "project.git.unstage" -> {
                Path gitRoot = resolveGitRoot(conn, msg, true, hub);
                yield gitWorkspaceService.unstageFiles(
                        gitRoot, readStringList(msg.get("paths")), textOrNull(msg, "expectedHead"), msg.path("expectedIndexTree").asText("")
                );
            }
            case "project.git.pull" -> {
                Path gitRoot = resolveGitRoot(conn, msg, true, hub);
                yield gitWorkspaceService.pull(gitRoot, username);
            }
            case "project.git.push" -> {
                Path gitRoot = resolveGitRoot(conn, msg, true, hub);
                yield gitWorkspaceService.push(gitRoot, username);
            }
            case "project.git.commit" -> {
                Path gitRoot = resolveGitRoot(conn, msg, true, hub);
                yield gitWorkspaceService.commit(
                        gitRoot,
                        msg.path("message").asText(""),
                        msg.path("stageAll").asBoolean(false),
                        textOrNull(msg, "expectedHead"),
                        textOrNull(msg, "expectedIndexTree")
                );
            }
            case "git.bindings" -> gitBindingService.listBindings(username);
            case "git.bind" -> gitBindingService.bindProvider(username, msg.path("provider").asText(""), msg.path("token").asText(""));
            case "git.unbind" -> {
                gitBindingService.unbindProvider(username, msg.path("provider").asText(""));
                yield null;
            }
            case "terminal.open" -> {
                String threadId = msg.path("threadId").asText("");
                String projectId = textOrNull(msg, "projectId");
                WorkspaceModels.Project project;
                WorkspaceModels.ThreadMeta thread = store.findThread(threadId).orElse(null);
                if (thread != null) {
                    if (!username.equals(thread.getUserId())) {
                        throw new IllegalArgumentException("只有会话所有者可以打开终端");
                    }
                    project = hub.requireOwnedProject(conn, thread.getProjectId());
                } else {
                    if (projectId == null || projectId.isBlank()) {
                        throw new IllegalArgumentException("缺少工作区标识");
                    }
                    project = hub.requireOwnedProject(conn, projectId);
                }
                Integer cols = msg.has("cols") && msg.get("cols").isInt() ? msg.get("cols").asInt() : null;
                Integer rows = msg.has("rows") && msg.get("rows").isInt() ? msg.get("rows").asInt() : null;
                yield terminalManager.open(username, threadId, msg.path("terminalId").asText(""), project.path(), cols, rows);
            }
            case "terminal.write" -> {
                terminalManager.write(username, msg.path("terminalId").asText(""), msg.path("data").asText(""));
                yield null;
            }
            case "terminal.resize" -> {
                terminalManager.resize(username, msg.path("terminalId").asText(""), msg.path("cols").asInt(), msg.path("rows").asInt());
                yield null;
            }
            case "terminal.close" -> {
                terminalManager.close(username, msg.path("terminalId").asText(""));
                yield null;
            }
            default -> throw new IllegalArgumentException("不支持的指令: " + type);
        };
    }

    private WorkspaceModels.Project requireOwnedThreadProject(WsClientSession conn, JsonNode msg, AgentWebSocketHub hub) {
        String threadId = msg.path("threadId").asText("");
        String projectId = msg.path("projectId").asText("");
        WorkspaceModels.ThreadMeta thread = store.findThread(threadId).orElse(null);
        if (thread != null) {
            if (!conn.getUser().username().equals(thread.getUserId())) {
                throw new IllegalArgumentException("只有会话所有者可以执行此操作");
            }
            if (!projectId.equals(thread.getProjectId())) {
                throw new IllegalArgumentException("操作与当前会话工作区不匹配");
            }
        }
        return hub.requireOwnedProject(conn, projectId);
    }

    private Path resolveGitRoot(WsClientSession conn, JsonNode msg, boolean requireThread, AgentWebSocketHub hub) {
        WorkspaceModels.Project project = requireThread
                ? requireOwnedThreadProject(conn, msg, hub)
                : hub.requireOwnedProject(conn, msg.path("projectId").asText(""));
        return fileService.resolveProjectGitRoot(project.path(), textOrNull(msg, "directory"));
    }

    private static String textOrNull(JsonNode node, String field) {
        JsonNode child = node.get(field);
        return child != null && child.isTextual() ? child.asText() : null;
    }

    private static List<String> readStringList(JsonNode node) {
        List<String> out = new ArrayList<>();
        if (node != null && node.isArray()) {
            for (JsonNode item : node) {
                if (item.isTextual()) {
                    out.add(item.asText());
                }
            }
        }
        return out;
    }
}
