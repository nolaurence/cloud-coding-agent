package cn.nolaurence.proxy.agent.git;

import cn.nolaurence.proxy.agent.protocol.model.FileGitModels;
import cn.nolaurence.proxy.agent.workspace.WorkspaceFileService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/**
 * 对应 apps/server/src/gitOperations.ts，封装带平台绑定 PAT 认证的 Git 操作与会话专属本地 cca_git MCP Server。
 * 凭据仅在服务端短生命周期 git 子进程中通过 GIT_CONFIG_* 环境变量注入，不向 Agent Shell 暴露明文令牌。
 */
@Service
public class AuthenticatedGitService {

    private static final Logger log = LoggerFactory.getLogger(AuthenticatedGitService.class);

    public static final String CCA_GIT_MCP_SERVER_NAME = "cca_git";
    public static final String AUTHENTICATED_GIT_TOOL_NAME = "authenticated_git";

    public static final String AUTHENTICATED_GIT_SYSTEM_INSTRUCTIONS =
            "GitHub 或 Gitee 的 clone、fetch、pull、push 需要远程认证时，必须使用 authenticated_git 工具（由平台自动使用当前用户已绑定的 GitHub/Gitee PAT，支持 HTTPS 与 SSH 远程地址）。"
                    + "需要提交并推送时，也可直接使用 authenticated_git 的 commit / push；工作区还不是 Git 仓库时使用 init（需 repository）或 clone；会话里已有 .bundle 时使用 import_bundle。"
                    + "不要向用户索取、读取或输出访问令牌。";

    public static final String BUNDLE_IMPORT_HINT =
            "若该 bundle 来自沙箱 git init（无关历史），请改用 authenticated_git 的 commit 提交当前工作区文件后再 push，不要让用户在宿主终端导入 bundle。";

    private static final long GIT_TIMEOUT_SECONDS = 120L;
    private static final int MAX_GIT_OUTPUT_BYTES = 2 * 1024 * 1024;
    private static final int MAX_COMMIT_MESSAGE_LENGTH = 2000;
    private static final int MAX_MCP_REQUEST_BYTES = 1 * 1024 * 1024;
    private static final Set<String> SUPPORTED_MCP_PROTOCOLS = Set.of("2025-11-25", "2025-06-18", "2025-03-26");
    private static final Set<String> SUPPORTED_ACTIONS = Set.of(
            "clone", "fetch", "pull", "push", "commit", "init", "import_bundle"
    );
    private static final Set<String> BLOCKED_GIT_ENV_KEYS = Set.of(
            "GIT_ASKPASS",
            "SSH_ASKPASS",
            "GIT_CURL_VERBOSE",
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_COMMON_DIR",
            "GIT_INDEX_FILE",
            "GIT_OBJECT_DIRECTORY",
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            "GIT_EXTERNAL_DIFF",
            "GIT_DIFF_OPTS"
    );
    private static final Pattern REMOTE_NAME_PATTERN = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$");
    private static final Pattern REPOSITORY_PATH_PATTERN = Pattern.compile("^[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+$");
    private static final Pattern GIT_REF_PATTERN = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9._/-]{0,511}$");
    private static final Pattern SCP_REMOTE_PATTERN = Pattern.compile("^git@(github\\.com|gitee\\.com):(.+)$", Pattern.CASE_INSENSITIVE);
    private static final Pattern GIT_CONFIG_ENV_PATTERN = Pattern.compile("^GIT_CONFIG_(?:COUNT|KEY_\\d+|VALUE_\\d+)$");
    private static final SecureRandom RANDOM = new SecureRandom();

    private final GitBindingService bindingService;
    private final WorkspaceFileService workspaceFileService;
    private final ObjectMapper objectMapper;

    public record NormalizedGitRemote(String provider, String url, String authScope) {
    }

    public record AuthenticatedGitArgs(
            String action,
            String remote,
            String repository,
            String provider,
            String destination,
            String directory,
            String branch,
            String strategy,
            Boolean prune,
            Boolean setUpstream,
            Boolean forceWithLease,
            String message,
            String bundle,
            Boolean stageAll
    ) {
    }

    public record GitRunResult(int exitCode, String stdout, String stderr) {
    }

    @FunctionalInterface
    public interface GitRunner {
        GitRunResult run(List<String> args, Path cwd, Map<String, String> extraEnv);
    }

    @FunctionalInterface
    public interface CredentialLookup {
        GitBindingService.GitCredential get(String ownerId, String provider);
    }

    public interface McpServerHandle extends AutoCloseable {
        String url();

        String token();

        @Override
        void close();
    }

    public AuthenticatedGitService(
            GitBindingService bindingService,
            WorkspaceFileService workspaceFileService,
            ObjectMapper objectMapper
    ) {
        this.bindingService = bindingService;
        this.workspaceFileService = workspaceFileService;
        this.objectMapper = objectMapper;
    }

    public static NormalizedGitRemote normalizeGitRemote(String input, String shorthandProvider) {
        String value = input == null ? "" : input.trim();
        if (value.isEmpty() || value.length() > 2048 || value.indexOf('\0') >= 0) {
            throw new IllegalArgumentException("仓库地址无效");
        }

        String withoutGitSuffix = stripGitSuffix(value);
        if (REPOSITORY_PATH_PATTERN.matcher(withoutGitSuffix).matches()) {
            if (!"github".equals(shorthandProvider) && !"gitee".equals(shorthandProvider)) {
                throw new IllegalArgumentException("简写仓库地址需要指定 GitHub 或 Gitee");
            }
            String repoPath = validateRepositoryPath(value);
            String host = "github".equals(shorthandProvider) ? "github.com" : "gitee.com";
            return new NormalizedGitRemote(
                    shorthandProvider,
                    "https://" + host + "/" + repoPath,
                    "https://" + host + "/"
            );
        }

        Matcher scp = SCP_REMOTE_PATTERN.matcher(value);
        if (scp.matches()) {
            String host = scp.group(1).toLowerCase(Locale.ROOT);
            String provider = providerForHost(host);
            String repoPath = validateRepositoryPath(scp.group(2));
            return new NormalizedGitRemote(
                    provider,
                    "https://" + host + "/" + repoPath,
                    "https://" + host + "/"
            );
        }

        URI parsed;
        try {
            parsed = URI.create(value);
        } catch (IllegalArgumentException ex) {
            throw new IllegalArgumentException("仓库地址无效");
        }
        String scheme = parsed.getScheme() == null ? "" : parsed.getScheme().toLowerCase(Locale.ROOT);
        String host = parsed.getHost() == null ? "" : parsed.getHost().toLowerCase(Locale.ROOT);
        String provider = providerForHost(host);
        if (provider == null) {
            throw new IllegalArgumentException("仅支持 github.com 和 gitee.com 仓库");
        }
        if (!"https".equals(scheme) && !"ssh".equals(scheme)) {
            throw new IllegalArgumentException("仓库地址仅支持 HTTPS 或 SSH");
        }
        if (parsed.getPort() != -1 || parsed.getRawQuery() != null || parsed.getRawFragment() != null) {
            throw new IllegalArgumentException("仓库地址无效");
        }
        String rawUserInfo = parsed.getRawUserInfo();
        if (rawUserInfo != null && !rawUserInfo.isEmpty()) {
            if (rawUserInfo.contains(":")) {
                throw new IllegalArgumentException("仓库地址无效");
            }
            if ("ssh".equals(scheme)) {
                if (!"git".equals(rawUserInfo)) {
                    throw new IllegalArgumentException("SSH 仓库地址用户名无效");
                }
            } else {
                throw new IllegalArgumentException("仓库地址不能包含凭据");
            }
        }
        String normalizedHost = "github".equals(provider) ? "github.com" : "gitee.com";
        String repoPath = validateRepositoryPath(parsed.getPath());
        return new NormalizedGitRemote(
                provider,
                "https://" + normalizedHost + "/" + repoPath,
                "https://" + normalizedHost + "/"
        );
    }

    public static Map<String, String> buildAuthenticatedGitEnv(
            NormalizedGitRemote remote,
            GitBindingService.GitCredential credential
    ) {
        String basic = Base64.getEncoder().encodeToString(
                (credential.username() + ":" + credential.token()).getBytes(StandardCharsets.UTF_8)
        );
        Map<String, String> env = new LinkedHashMap<>();
        env.put("GIT_CONFIG_COUNT", "4");
        // 先清空同一作用域可能残留的 extraHeader（如宿主机 ~/.gitconfig 里的旧凭据），再注入当前平台绑定 PAT
        env.put("GIT_CONFIG_KEY_0", "http." + remote.authScope() + ".extraHeader");
        env.put("GIT_CONFIG_VALUE_0", "");
        env.put("GIT_CONFIG_KEY_1", "http." + remote.authScope() + ".extraHeader");
        env.put("GIT_CONFIG_VALUE_1", "Authorization: Basic " + basic);
        env.put("GIT_CONFIG_KEY_2", "credential.helper");
        env.put("GIT_CONFIG_VALUE_2", "");
        env.put("GIT_CONFIG_KEY_3", "core.askPass");
        env.put("GIT_CONFIG_VALUE_3", "");
        return env;
    }

    public static boolean isGitWorkTree(Path dir) {
        Path dotGit = dir.resolve(".git");
        return Files.exists(dotGit, LinkOption.NOFOLLOW_LINKS)
                && (Files.isDirectory(dotGit, LinkOption.NOFOLLOW_LINKS) || Files.isRegularFile(dotGit, LinkOption.NOFOLLOW_LINKS));
    }

    public static List<Path> listNestedGitWorkTrees(Path projectRoot) {
        List<Path> nested = new ArrayList<>();
        try (Stream<Path> entries = Files.list(projectRoot)) {
            entries.sorted().forEach(entry -> {
                if (!Files.isSymbolicLink(entry) && Files.isDirectory(entry, LinkOption.NOFOLLOW_LINKS) && isGitWorkTree(entry)) {
                    nested.add(entry);
                }
            });
        } catch (IOException ignored) {
            // ignore
        }
        return nested;
    }

    public Path resolveGitWorkTree(Path projectRoot, String directory) {
        Path realRoot;
        try {
            realRoot = projectRoot.toRealPath();
        } catch (IOException ex) {
            throw new IllegalArgumentException("工作区目录不可访问: " + projectRoot);
        }
        if (directory != null && !directory.trim().isEmpty()) {
            Path target = workspaceFileService.resolveProjectGitRoot(realRoot.toString(), directory.trim());
            if (!isGitWorkTree(target)) {
                throw new IllegalArgumentException("目录 " + directory.trim() + " 不是 Git 仓库");
            }
            return target;
        }
        if (isGitWorkTree(realRoot)) {
            return realRoot;
        }
        List<Path> nested = listNestedGitWorkTrees(realRoot);
        if (nested.size() == 1) {
            return nested.get(0);
        }
        if (nested.size() > 1) {
            String names = nested.stream().map(p -> p.getFileName().toString()).reduce((a, b) -> a + "、" + b).orElse("");
            throw new IllegalArgumentException("工作区内有多个 Git 仓库（" + names + "），请指定 directory");
        }
        throw new IllegalArgumentException("当前工作区不是 Git 仓库: " + realRoot);
    }

    public String runAuthenticatedGit(String ownerId, Path cwd, AuthenticatedGitArgs args) {
        return runAuthenticatedGit(
                ownerId,
                cwd,
                args,
                this::execGit,
                (o, p) -> bindingService == null ? null : bindingService.getCredential(o, p)
        );
    }

    public String runAuthenticatedGit(
            String ownerId,
            Path cwd,
            AuthenticatedGitArgs args,
            GitRunner runner,
            CredentialLookup credentialLookup
    ) {
        String action = args != null && args.action() != null ? args.action().trim() : "";
        if (!SUPPORTED_ACTIONS.contains(action)) {
            throw new IllegalArgumentException("不支持的 Git 操作");
        }

        if ("commit".equals(action)) {
            Path workTree = resolveGitWorkTree(cwd, args.directory());
            FileGitModels.GitCommitResult committed = commitChanges(
                    workTree,
                    args.message(),
                    args.stageAll() == null || args.stageAll(),
                    runner
            );
            return committed.summary() != null && !committed.summary().isBlank()
                    ? committed.summary()
                    : "已创建提交 " + committed.hash();
        }
        if ("init".equals(action)) {
            return initGitRepository(cwd, args, runner);
        }
        if ("import_bundle".equals(action)) {
            return importGitBundle(cwd, args, runner);
        }

        String branch = validateBranch(args.branch());
        NormalizedGitRemote remote;
        List<String> command;
        List<String> localCommand = null;
        Path commandCwd = cwd;
        Path localCwd = cwd;

        if ("clone".equals(action)) {
            if (args.repository() == null || args.repository().isBlank()) {
                throw new IllegalArgumentException("克隆仓库时必须提供仓库地址");
            }
            remote = normalizeGitRemote(args.repository(), args.provider());
            Path destination = resolveCloneDestination(cwd, args.destination(), remote.url());
            command = new ArrayList<>();
            command.add("clone");
            command.add("--no-checkout");
            if (branch != null) {
                command.add("--branch");
                command.add(branch);
            }
            command.add(remote.url());
            command.add(destination.toString());

            localCommand = List.of("checkout", "--force", branch != null ? branch : "HEAD");
            commandCwd = cwd;
            localCwd = destination;
        } else {
            commandCwd = resolveGitWorkTree(cwd, args.directory());
            localCwd = commandCwd;
            String remoteName = validateRemoteName(args.remote());
            List<String> getUrlArgs = new ArrayList<>();
            getUrlArgs.add("remote");
            getUrlArgs.add("get-url");
            if ("push".equals(action)) {
                getUrlArgs.add("--push");
            }
            getUrlArgs.add(remoteName);
            GitRunResult remoteResult = runner.run(getUrlArgs, commandCwd, null);
            if (remoteResult.exitCode() != 0) {
                throw new IllegalStateException("无法读取远程仓库 " + remoteName + ": " + firstError(remoteResult));
            }
            String remoteUrl = remoteResult.stdout().trim();
            if (remoteUrl.isEmpty()) {
                throw new IllegalStateException("远程仓库 " + remoteName + " 没有可用地址");
            }
            remote = normalizeGitRemote(remoteUrl, null);

            List<String> overrides = List.of("-c", "url." + remote.url() + ".insteadOf=" + remoteUrl);
            if ("push".equals(action)) {
                boolean setUpstream = Boolean.TRUE.equals(args.setUpstream());
                String effectiveBranch = branch;
                if (setUpstream && effectiveBranch == null) {
                    throw new IllegalArgumentException("设置上游分支时必须提供分支名称");
                }
                if (effectiveBranch == null) {
                    // 未指定分支且当前分支还没有 upstream 追踪时，自动补齐 --set-upstream 避免推送新分支直接报错
                    GitRunResult upstreamRes = runner.run(
                            List.of("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"),
                            commandCwd,
                            null
                    );
                    if (upstreamRes.exitCode() != 0) {
                        GitRunResult currentBranchRes = runner.run(List.of("branch", "--show-current"), commandCwd, null);
                        String currentBranch = currentBranchRes.exitCode() == 0 ? currentBranchRes.stdout().trim() : "";
                        if (!currentBranch.isEmpty()) {
                            effectiveBranch = currentBranch;
                            setUpstream = true;
                        }
                    }
                }
                command = new ArrayList<>(overrides);
                command.add("push");
                if (Boolean.TRUE.equals(args.forceWithLease())) {
                    command.add("--force-with-lease");
                }
                if (setUpstream) {
                    command.add("--set-upstream");
                }
                command.add("--no-verify");
                command.add(remoteName);
                if (effectiveBranch != null) {
                    command.add(effectiveBranch);
                }
            } else if ("pull".equals(action)) {
                String strategy = args.strategy() == null || args.strategy().isBlank() ? "ff-only" : args.strategy().trim();
                if (!"ff-only".equals(strategy) && !"rebase".equals(strategy) && !"merge".equals(strategy)) {
                    throw new IllegalArgumentException("不支持的 pull 策略");
                }
                command = new ArrayList<>(overrides);
                command.add("fetch");
                command.add(remoteName);
                if (branch != null) {
                    command.add(branch);
                }
                localCommand = switch (strategy) {
                    case "rebase" -> List.of("rebase", "FETCH_HEAD");
                    case "merge" -> List.of("merge", "--no-edit", "FETCH_HEAD");
                    default -> List.of("merge", "--ff-only", "FETCH_HEAD");
                };
            } else {
                command = new ArrayList<>(overrides);
                command.add("fetch");
                if (Boolean.TRUE.equals(args.prune())) {
                    command.add("--prune");
                }
                command.add(remoteName);
                if (branch != null) {
                    command.add(branch);
                }
            }
        }

        if (ownerId == null || ownerId.isBlank()) {
            throw new IllegalStateException("会话没有关联用户，无法使用已绑定的代码托管账号");
        }
        GitBindingService.GitCredential credential = credentialLookup.get(ownerId, remote.provider());
        if (credential == null) {
            String label = "github".equals(remote.provider()) ? "GitHub" : "Gitee";
            throw new IllegalStateException("尚未绑定 " + label + " 账号，请先在“设置 > 通用”中完成绑定");
        }

        Map<String, String> authEnv = buildAuthenticatedGitEnv(remote, credential);
        String encodedCredential = Base64.getEncoder().encodeToString(
                (credential.username() + ":" + credential.token()).getBytes(StandardCharsets.UTF_8)
        );
        List<String> secrets = List.of(credential.token(), encodedCredential);

        GitRunResult authResult = runner.run(command, commandCwd, authEnv);
        if (authResult.exitCode() != 0) {
            throw new IllegalStateException("git " + action + " 失败: " + redact(firstError(authResult), secrets));
        }
        if (localCommand == null) {
            return redact(formatOutput(action, authResult.stdout(), authResult.stderr()), secrets);
        }

        Map<String, String> localEnv = Map.of("GIT_LFS_SKIP_SMUDGE", "1");
        GitRunResult localResult = runner.run(localCommand, localCwd, localEnv);
        if (localResult.exitCode() != 0) {
            throw new IllegalStateException("git " + action + " 失败: " + redact(firstError(localResult), secrets));
        }
        String stdout = joinNonBlank(authResult.stdout(), localResult.stdout());
        String stderr = joinNonBlank(authResult.stderr(), localResult.stderr());
        return redact(formatOutput(action, stdout, stderr), secrets);
    }

    private FileGitModels.GitCommitResult commitChanges(
            Path workTree,
            String message,
            boolean stageAll,
            GitRunner runner
    ) {
        String normalized = message == null ? "" : message.trim();
        if (normalized.isEmpty()) {
            throw new IllegalArgumentException("请输入提交说明");
        }
        if (normalized.indexOf('\0') >= 0) {
            throw new IllegalArgumentException("提交说明包含无效字符");
        }
        if (normalized.length() > MAX_COMMIT_MESSAGE_LENGTH) {
            throw new IllegalArgumentException("提交说明不能超过 " + MAX_COMMIT_MESSAGE_LENGTH + " 个字符");
        }
        if (stageAll) {
            GitRunResult addOut = runner.run(List.of("add", "--all", "--"), workTree, null);
            if (addOut.exitCode() != 0) {
                throw new IllegalStateException("Git 提交失败: " + firstError(addOut));
            }
        }
        GitRunResult staged = runner.run(List.of("diff", "--cached", "--name-only", "-z"), workTree, null);
        if (staged.exitCode() != 0) {
            throw new IllegalStateException("Git 提交失败: " + firstError(staged));
        }
        if (staged.stdout().isEmpty()) {
            throw new IllegalStateException("没有可提交的更改");
        }

        List<String> commitArgs = new ArrayList<>();
        commitArgs.add("-c");
        commitArgs.add("core.hooksPath=" + nullDevicePath());
        if (runner.run(List.of("config", "user.name"), workTree, null).stdout().isBlank()) {
            commitArgs.add("-c");
            commitArgs.add("user.name=Cloud Coding Agent");
        }
        if (runner.run(List.of("config", "user.email"), workTree, null).stdout().isBlank()) {
            commitArgs.add("-c");
            commitArgs.add("user.email=agent@local");
        }
        commitArgs.add("commit");
        commitArgs.add("-m");
        commitArgs.add(normalized);

        GitRunResult commitOut = runner.run(commitArgs, workTree, null);
        if (commitOut.exitCode() != 0) {
            throw new IllegalStateException("Git 提交失败: " + firstError(commitOut));
        }
        GitRunResult revOut = runner.run(List.of("rev-parse", "--short", "HEAD"), workTree, null);
        String hash = revOut.exitCode() == 0 ? revOut.stdout().trim() : "";
        String summary = commitOut.stdout().trim().isEmpty() ? ("已创建提交 " + hash) : commitOut.stdout().trim();
        return new FileGitModels.GitCommitResult(hash, summary);
    }

    private String initGitRepository(Path cwd, AuthenticatedGitArgs args, GitRunner runner) {
        if (args.repository() == null || args.repository().isBlank()) {
            throw new IllegalArgumentException("初始化仓库时必须提供仓库地址，以便后续 push");
        }
        NormalizedGitRemote remote = normalizeGitRemote(args.repository(), args.provider());
        Path realRoot;
        try {
            realRoot = cwd.toRealPath();
        } catch (IOException ex) {
            throw new IllegalArgumentException("工作区目录不可访问");
        }
        String branch = validateBranch(args.branch());
        if (branch == null) {
            branch = "main";
        }
        Path target;
        if (args.directory() != null && !args.directory().trim().isEmpty()) {
            target = workspaceFileService.resolveProjectGitRoot(realRoot.toString(), args.directory().trim());
            if (isGitWorkTree(target)) {
                throw new IllegalArgumentException("目录 " + args.directory().trim() + " 已经是 Git 仓库");
            }
        } else if (isGitWorkTree(realRoot)) {
            throw new IllegalArgumentException("当前工作区已经是 Git 仓库");
        } else {
            List<Path> nested = listNestedGitWorkTrees(realRoot);
            if (nested.size() == 1) {
                throw new IllegalArgumentException(
                        "工作区已有 Git 仓库（" + nested.get(0).getFileName() + "），请对该目录 commit/push，或指定 directory"
                );
            }
            if (nested.size() > 1) {
                String names = nested.stream().map(p -> p.getFileName().toString()).reduce((a, b) -> a + "、" + b).orElse("");
                throw new IllegalArgumentException("工作区内有多个 Git 仓库（" + names + "），请指定 directory");
            }
            target = realRoot;
        }
        GitRunResult initOut = runner.run(List.of("init", "-b", branch), target, null);
        if (initOut.exitCode() != 0) {
            throw new IllegalStateException("git init 失败: " + firstError(initOut));
        }
        GitRunResult remoteOut = runner.run(List.of("remote", "add", "origin", remote.url()), target, null);
        if (remoteOut.exitCode() != 0) {
            throw new IllegalStateException("设置远程 origin 失败: " + firstError(remoteOut));
        }
        return "已在 " + target + " 初始化 Git 仓库，远程 origin 为 " + remote.url();
    }

    private String importGitBundle(Path cwd, AuthenticatedGitArgs args, GitRunner runner) {
        Path workTree = resolveGitWorkTree(cwd, args.directory());
        Path bundle = resolveWorkspaceFile(cwd, args.bundle(), "Git bundle");
        String requested = validateBranch(args.branch());

        GitRunResult listed = runner.run(List.of("bundle", "list-heads", bundle.toString()), workTree, null);
        if (listed.exitCode() != 0) {
            throw new IllegalStateException("无法读取 Git bundle: " + firstError(listed));
        }
        List<String> heads = new ArrayList<>();
        for (String line : listed.stdout().split("\\R")) {
            String trimmed = line.trim();
            if (trimmed.isEmpty()) {
                continue;
            }
            String[] parts = trimmed.split("\\s+");
            if (parts.length >= 2 && !parts[1].isBlank()) {
                heads.add(parts[1]);
            }
        }
        String ref = selectBundleRef(heads, requested);

        GitRunResult fetchOut = runner.run(
                List.of("fetch", bundle.toString(), ref),
                workTree,
                Map.of("GIT_LFS_SKIP_SMUDGE", "1")
        );
        if (fetchOut.exitCode() != 0) {
            throw new IllegalStateException("无法从 Git bundle 导入 " + ref + "。" + BUNDLE_IMPORT_HINT + ": " + firstError(fetchOut));
        }

        GitRunResult headCheck = runner.run(List.of("rev-parse", "--verify", "--quiet", "HEAD"), workTree, null);
        boolean hasHead = headCheck.exitCode() == 0 && !headCheck.stdout().trim().isEmpty();
        if (!hasHead) {
            String checkoutBranch = (requested != null && !requested.contains("/")) ? requested : "main";
            GitRunResult checkoutOut = runner.run(
                    List.of("-c", "core.hooksPath=" + nullDevicePath(), "checkout", "-B", checkoutBranch, "FETCH_HEAD"),
                    workTree,
                    null
            );
            if (checkoutOut.exitCode() != 0) {
                throw new IllegalStateException("无法检出 bundle 提交: " + firstError(checkoutOut));
            }
            return formatOutput("import_bundle", checkoutOut.stdout(), checkoutOut.stderr());
        }

        String strategy = args.strategy() == null || args.strategy().isBlank() ? "ff-only" : args.strategy().trim();
        if (!"ff-only".equals(strategy) && !"rebase".equals(strategy) && !"merge".equals(strategy)) {
            throw new IllegalArgumentException("不支持的 pull 策略");
        }
        List<String> mergeCmd = switch (strategy) {
            case "rebase" -> List.of("rebase", "FETCH_HEAD");
            case "merge" -> List.of("-c", "core.hooksPath=" + nullDevicePath(), "merge", "--no-edit", "FETCH_HEAD");
            default -> List.of("-c", "core.hooksPath=" + nullDevicePath(), "merge", "--ff-only", "FETCH_HEAD");
        };
        GitRunResult merged = runner.run(mergeCmd, workTree, null);
        if (merged.exitCode() != 0) {
            throw new IllegalStateException("无法将 bundle 合并到当前分支。" + BUNDLE_IMPORT_HINT + ": " + firstError(merged));
        }
        return formatOutput("import_bundle", merged.stdout(), merged.stderr());
    }

    public McpServerHandle startAuthenticatedGitMcpServer(String threadId, String ownerUserId, Path cwd) throws IOException {
        byte[] raw = new byte[32];
        RANDOM.nextBytes(raw);
        String token = HexFormat.of().formatHex(raw);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        ExecutorService executor = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "cca-git-mcp-" + threadId);
            t.setDaemon(true);
            return t;
        });
        server.setExecutor(executor);
        server.createContext("/mcp", exchange -> handleMcpExchange(exchange, threadId, ownerUserId, cwd, token));
        server.start();
        String url = "http://127.0.0.1:" + server.getAddress().getPort() + "/mcp";
        return new InternalMcpHandle(server, executor, url, token);
    }

    private void handleMcpExchange(
            HttpExchange exchange,
            String threadId,
            String ownerUserId,
            Path cwd,
            String requiredToken
    ) throws IOException {
        try {
            String auth = exchange.getRequestHeaders().getFirst("Authorization");
            if (!("Bearer " + requiredToken).equals(auth)) {
                exchange.sendResponseHeaders(401, -1);
                return;
            }
            String reqPath = exchange.getRequestURI() != null ? exchange.getRequestURI().getPath() : "";
            if (!"/mcp".equals(reqPath) || !"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
                exchange.sendResponseHeaders(405, -1);
                return;
            }
            byte[] body = readBoundedBody(exchange.getRequestBody(), MAX_MCP_REQUEST_BYTES);
            if (body == null) {
                exchange.sendResponseHeaders(413, -1);
                return;
            }
            JsonNode req;
            try {
                req = objectMapper.readTree(body);
            } catch (com.fasterxml.jackson.core.JsonProcessingException parseEx) {
                exchange.sendResponseHeaders(400, -1);
                return;
            }
            if (req == null || !req.isObject()) {
                exchange.sendResponseHeaders(400, -1);
                return;
            }
            JsonNode idNode = req.get("id");
            if (idNode == null || idNode.isNull()) {
                exchange.sendResponseHeaders(202, -1);
                return;
            }
            String method = req.path("method").asText("");
            JsonNode params = req.path("params");
            switch (method) {
                case "initialize" -> {
                    String requested = params.path("protocolVersion").asText("");
                    String negotiated = SUPPORTED_MCP_PROTOCOLS.contains(requested) ? requested : "2025-03-26";
                    sendJsonRpcResult(exchange, idNode, Map.of(
                            "protocolVersion", negotiated,
                            "capabilities", Map.of("tools", Map.of()),
                            "serverInfo", Map.of("name", CCA_GIT_MCP_SERVER_NAME, "version", "1.0.0")
                    ));
                }
                case "ping" -> sendJsonRpcResult(exchange, idNode, Map.of());
                case "tools/list" -> sendJsonRpcResult(exchange, idNode, Map.of("tools", buildMcpToolsSchema()));
                case "tools/call" -> handleMcpToolCall(exchange, idNode, params, ownerUserId, cwd);
                default -> sendJsonRpcError(exchange, idNode, -32601, "Method not found: " + method);
            }
        } catch (Exception ex) {
            log.warn("cca_git MCP request handling failed for thread {}: {}", threadId, ex.getMessage());
            byte[] err = objectMapper.writeValueAsBytes(Map.of(
                    "jsonrpc", "2.0",
                    "error", Map.of("code", -32603, "message", ex.getMessage() != null ? ex.getMessage() : "Internal error")
            ));
            exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
            exchange.sendResponseHeaders(500, err.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(err);
            }
        } finally {
            exchange.close();
        }
    }

    private void handleMcpToolCall(
            HttpExchange exchange,
            JsonNode idNode,
            JsonNode params,
            String ownerUserId,
            Path cwd
    ) throws IOException {
        String toolName = params.path("name").asText("");
        if (!AUTHENTICATED_GIT_TOOL_NAME.equals(toolName)) {
            sendJsonRpcResult(exchange, idNode, Map.of(
                    "isError", true,
                    "content", List.of(Map.of("type", "text", "text", "未知 Git 工具：" + toolName))
            ));
            return;
        }
        JsonNode argsNode = params.path("arguments");
        if (argsNode == null || !argsNode.isObject()) {
            argsNode = objectMapper.createObjectNode();
        }
        try {
            AuthenticatedGitArgs args = new AuthenticatedGitArgs(
                    textOrNull(argsNode, "action"),
                    textOrNull(argsNode, "remote"),
                    textOrNull(argsNode, "repository"),
                    textOrNull(argsNode, "provider"),
                    textOrNull(argsNode, "destination"),
                    textOrNull(argsNode, "directory"),
                    textOrNull(argsNode, "branch"),
                    textOrNull(argsNode, "strategy"),
                    boolOrNull(argsNode, "prune"),
                    boolOrNull(argsNode, "setUpstream"),
                    boolOrNull(argsNode, "forceWithLease"),
                    textOrNull(argsNode, "message"),
                    textOrNull(argsNode, "bundle"),
                    boolOrNull(argsNode, "stageAll")
            );
            String output = runAuthenticatedGit(ownerUserId, cwd, args);
            sendJsonRpcResult(exchange, idNode, Map.of(
                    "isError", false,
                    "content", List.of(Map.of("type", "text", "text", output))
            ));
        } catch (Exception ex) {
            String errMsg = ex.getMessage() != null && !ex.getMessage().isBlank() ? ex.getMessage() : "Git 操作失败";
            sendJsonRpcResult(exchange, idNode, Map.of(
                    "isError", true,
                    "content", List.of(Map.of("type", "text", "text", errMsg))
            ));
        }
    }

    private ArrayNode buildMcpToolsSchema() {
        ArrayNode tools = objectMapper.createArrayNode();
        ObjectNode tool = tools.addObject();
        tool.put("name", AUTHENTICATED_GIT_TOOL_NAME);
        tool.put("description",
                "在宿主工作区执行 Git。commit 提交当前工作区；push/fetch/pull/clone 自动使用平台绑定的 GitHub 或 Gitee PAT（兼容 HTTPS 与 SSH 远程地址）；"
                        + "工作区还不是仓库时用 init（需 repository）或 clone；会话里已有 .bundle 时用 import_bundle。不要索取或输出访问令牌。");

        ObjectNode schema = tool.putObject("inputSchema");
        schema.put("type", "object");
        schema.put("additionalProperties", false);
        schema.putArray("required").add("action");

        ObjectNode props = schema.putObject("properties");
        ObjectNode actionProp = props.putObject("action");
        actionProp.put("type", "string");
        actionProp.putArray("enum")
                .add("clone").add("fetch").add("pull").add("push")
                .add("commit").add("init").add("import_bundle");

        props.putObject("remote").put("type", "string").put("description", "远程名称，默认 origin");
        props.putObject("repository").put("type", "string").put("description", "clone 或 init 使用的 GitHub/Gitee 仓库地址或 owner/repo");
        ObjectNode providerProp = props.putObject("provider");
        providerProp.put("type", "string");
        providerProp.putArray("enum").add("github").add("gitee");
        providerProp.put("description", "仓库地址为 owner/repo 时必填");
        props.putObject("destination").put("type", "string").put("description", "clone 到当前项目目录下的相对路径");
        props.putObject("directory").put("type", "string")
                .put("description", "工作区内的一级目录；clone 到子目录后 fetch/pull/push/commit/import_bundle 使用该仓库，省略时自动选择唯一的 Git 仓库");
        props.putObject("branch").put("type", "string").put("description", "分支名或引用；省略时使用当前分支/默认分支");
        ObjectNode strategyProp = props.putObject("strategy");
        strategyProp.put("type", "string");
        strategyProp.putArray("enum").add("ff-only").add("rebase").add("merge");
        strategyProp.put("description", "pull 或 import_bundle 的整合策略，默认 ff-only");
        props.putObject("prune").put("type", "boolean").put("description", "fetch 时清理已删除的远程引用");
        props.putObject("setUpstream").put("type", "boolean").put("description", "push 时设置上游分支");
        props.putObject("forceWithLease").put("type", "boolean").put("description", "push 时使用安全的 force-with-lease，仅在用户明确要求时启用");
        props.putObject("message").put("type", "string").put("description", "commit 的提交说明");
        props.putObject("bundle").put("type", "string").put("description", "import_bundle 使用的工作区内相对路径");
        props.putObject("stageAll").put("type", "boolean").put("description", "commit 前是否 git add --all，默认 true");

        tool.putObject("annotations")
                .put("title", "Authenticated Git")
                .put("readOnlyHint", false)
                .put("destructiveHint", false)
                .put("idempotentHint", false)
                .put("openWorldHint", true);
        return tools;
    }

    GitRunResult execGit(List<String> args, Path cwd, Map<String, String> extraEnv) {
        List<String> cmd = new ArrayList<>();
        cmd.add("git");
        cmd.add("-C");
        cmd.add(cwd.toString());
        cmd.addAll(args);

        ProcessBuilder pb = new ProcessBuilder(cmd);
        pb.directory(cwd.toFile());
        Map<String, String> env = pb.environment();
        env.keySet().removeIf(k -> BLOCKED_GIT_ENV_KEYS.contains(k)
                || GIT_CONFIG_ENV_PATTERN.matcher(k).matches()
                || k.startsWith("GIT_TRACE")
                || k.startsWith("GCM_TRACE"));
        env.put("GIT_TERMINAL_PROMPT", "0");
        env.put("GIT_PAGER", "cat");
        env.put("LC_ALL", "C");
        if (extraEnv != null) {
            env.putAll(extraEnv);
        }

        try {
            Process proc = pb.start();
            ByteArrayOutputStream outBuf = new ByteArrayOutputStream();
            ByteArrayOutputStream errBuf = new ByteArrayOutputStream();
            Thread outThread = new Thread(() -> readStreamBounded(proc.getInputStream(), outBuf, MAX_GIT_OUTPUT_BYTES));
            Thread errThread = new Thread(() -> readStreamBounded(proc.getErrorStream(), errBuf, MAX_GIT_OUTPUT_BYTES));
            outThread.start();
            errThread.start();

            boolean finished = proc.waitFor(GIT_TIMEOUT_SECONDS, TimeUnit.SECONDS);
            if (!finished) {
                proc.destroyForcibly();
                throw new IllegalStateException("Git 命令执行超时");
            }
            outThread.join(5000);
            errThread.join(5000);
            return new GitRunResult(
                    proc.exitValue(),
                    outBuf.toString(StandardCharsets.UTF_8),
                    errBuf.toString(StandardCharsets.UTF_8)
            );
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Git 命令被中断");
        } catch (IOException ex) {
            throw new IllegalStateException("无法启动 git 命令: " + ex.getMessage());
        }
    }

    private static String providerForHost(String hostname) {
        if ("github.com".equals(hostname)) {
            return "github";
        }
        if ("gitee.com".equals(hostname)) {
            return "gitee";
        }
        return null;
    }

    private static String stripGitSuffix(String value) {
        if (value.length() >= 4 && value.regionMatches(true, value.length() - 4, ".git", 0, 4)) {
            return value.substring(0, value.length() - 4);
        }
        return value;
    }

    private static String validateRepositoryPath(String raw) {
        if (raw == null) {
            throw new IllegalArgumentException("仓库地址无效");
        }
        String trimmed = raw.replaceAll("^/+|/+$", "");
        String repoPath = stripGitSuffix(trimmed);
        if (!REPOSITORY_PATH_PATTERN.matcher(repoPath).matches()) {
            throw new IllegalArgumentException("仓库地址无效");
        }
        for (String part : repoPath.split("/")) {
            if (".".equals(part) || "..".equals(part)) {
                throw new IllegalArgumentException("仓库地址无效");
            }
        }
        return repoPath + ".git";
    }

    private static String validateRemoteName(String remote) {
        String value = (remote == null || remote.trim().isEmpty()) ? "origin" : remote.trim();
        if (!REMOTE_NAME_PATTERN.matcher(value).matches()) {
            throw new IllegalArgumentException("Git 远程名称无效");
        }
        return value;
    }

    private static String validateBranch(String branch) {
        if (branch == null) {
            return null;
        }
        String value = branch.trim();
        if (value.isEmpty()) {
            return null;
        }
        if (!GIT_REF_PATTERN.matcher(value).matches()
                || value.contains("..")
                || value.contains("//")
                || value.contains("@{")
                || value.endsWith("/")
                || value.endsWith(".lock")) {
            throw new IllegalArgumentException("Git 分支或引用名称无效");
        }
        return value;
    }

    private static Path resolveCloneDestination(Path cwd, String destination, String remoteUrl) {
        String urlPath = URI.create(remoteUrl).getPath();
        int lastSlash = urlPath.lastIndexOf('/');
        String fallback = stripGitSuffix(lastSlash >= 0 ? urlPath.substring(lastSlash + 1) : urlPath);
        String value = (destination == null || destination.trim().isEmpty()) ? fallback : destination.trim();
        if (value.isEmpty() || value.length() > 512 || value.indexOf('\0') >= 0 || Path.of(value).isAbsolute()) {
            throw new IllegalArgumentException("克隆目标必须是项目目录内的相对路径");
        }
        Path projectRoot;
        try {
            projectRoot = cwd.toRealPath();
        } catch (IOException ex) {
            throw new IllegalArgumentException("工作区目录不可访问");
        }
        Path target = projectRoot.resolve(value).normalize();
        if (target.equals(projectRoot) || !target.startsWith(projectRoot)) {
            throw new IllegalArgumentException("克隆目标必须是项目目录内的子目录");
        }
        Path realParent;
        try {
            realParent = target.getParent().toRealPath();
        } catch (IOException ex) {
            throw new IllegalArgumentException("克隆目标的父目录不存在");
        }
        if (!realParent.equals(projectRoot) && !realParent.startsWith(projectRoot)) {
            throw new IllegalArgumentException("克隆目标不能经过项目目录外的符号链接");
        }
        if (Files.exists(target, LinkOption.NOFOLLOW_LINKS)) {
            try {
                Path realTarget = target.toRealPath();
                if (!realTarget.startsWith(projectRoot)) {
                    throw new IllegalArgumentException("克隆目标不能指向项目目录外");
                }
            } catch (IOException ex) {
                throw new IllegalArgumentException("克隆目标不可访问");
            }
        }
        return target;
    }

    private static Path resolveWorkspaceFile(Path projectRoot, String relativePath, String label) {
        String value = relativePath == null ? "" : relativePath.trim();
        if (value.isEmpty() || value.length() > 512 || value.indexOf('\0') >= 0 || Path.of(value).isAbsolute()) {
            throw new IllegalArgumentException(label + "必须是项目目录内的相对路径");
        }
        Path root;
        try {
            root = projectRoot.toRealPath();
        } catch (IOException ex) {
            throw new IllegalArgumentException("工作区目录不可访问");
        }
        Path target = root.resolve(value).normalize();
        if (target.equals(root) || !target.startsWith(root)) {
            throw new IllegalArgumentException(label + "必须是项目目录内的文件");
        }
        if (!Files.exists(target, LinkOption.NOFOLLOW_LINKS)) {
            throw new IllegalArgumentException(label + "不存在");
        }
        if (Files.isSymbolicLink(target)) {
            throw new IllegalArgumentException(label + "不能是符号链接");
        }
        if (!Files.isRegularFile(target, LinkOption.NOFOLLOW_LINKS)) {
            throw new IllegalArgumentException(label + "必须是文件");
        }
        try {
            Path real = target.toRealPath();
            if (!real.startsWith(root)) {
                throw new IllegalArgumentException(label + "不能指向项目目录外");
            }
            return real;
        } catch (IOException ex) {
            throw new IllegalArgumentException(label + "不可访问");
        }
    }

    private static String selectBundleRef(List<String> heads, String requested) {
        if (requested != null) {
            return requested;
        }
        if (heads.contains("HEAD")) {
            return "HEAD";
        }
        for (String ref : heads) {
            if (ref.startsWith("refs/heads/")) {
                return ref;
            }
        }
        return heads.isEmpty() ? "HEAD" : heads.get(0);
    }

    private static String redact(String value, List<String> secrets) {
        String out = value == null ? "" : value;
        for (String secret : secrets) {
            if (secret != null && !secret.isEmpty()) {
                out = out.replace(secret, "[已隐藏]");
            }
        }
        return out;
    }

    private static String firstError(GitRunResult result) {
        String s = result.stderr() != null ? result.stderr().trim() : "";
        if (s.isEmpty() && result.stdout() != null) {
            s = result.stdout().trim();
        }
        return s.length() > 4096 ? s.substring(0, 4096) : s;
    }

    private static String formatOutput(String action, String stdout, String stderr) {
        String combined = joinNonBlank(stdout, stderr);
        return combined.isEmpty() ? ("git " + action + " 已完成") : combined;
    }

    private static String joinNonBlank(String a, String b) {
        String s1 = a == null ? "" : a.trim();
        String s2 = b == null ? "" : b.trim();
        if (s1.isEmpty()) {
            return s2;
        }
        if (s2.isEmpty()) {
            return s1;
        }
        return s1 + "\n" + s2;
    }

    private static String nullDevicePath() {
        return System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win") ? "NUL" : "/dev/null";
    }

    private static void readStreamBounded(InputStream in, ByteArrayOutputStream out, int maxBytes) {
        byte[] buf = new byte[8192];
        int total = 0;
        try {
            int n;
            while ((n = in.read(buf)) != -1) {
                int remaining = maxBytes - total;
                if (remaining > 0) {
                    int toWrite = Math.min(n, remaining);
                    out.write(buf, 0, toWrite);
                    total += toWrite;
                }
            }
        } catch (IOException ignored) {
            // stream closed
        }
    }

    private static byte[] readBoundedBody(InputStream is, int maxBytes) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int total = 0;
        int n;
        while ((n = is.read(buf)) >= 0) {
            total += n;
            if (total > maxBytes) {
                return null;
            }
            baos.write(buf, 0, n);
        }
        return baos.toByteArray();
    }

    private void sendJsonRpcResult(HttpExchange exchange, JsonNode idNode, Object result) throws IOException {
        Map<String, Object> resp = new LinkedHashMap<>();
        resp.put("jsonrpc", "2.0");
        resp.put("id", idNode);
        resp.put("result", result);
        byte[] out = objectMapper.writeValueAsBytes(resp);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.sendResponseHeaders(200, out.length);
        try (OutputStream os = exchange.getResponseBody()) {
            os.write(out);
        }
    }

    private void sendJsonRpcError(HttpExchange exchange, JsonNode idNode, int code, String message) throws IOException {
        Map<String, Object> resp = new LinkedHashMap<>();
        resp.put("jsonrpc", "2.0");
        resp.put("id", idNode);
        resp.put("error", Map.of("code", code, "message", message));
        byte[] out = objectMapper.writeValueAsBytes(resp);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.sendResponseHeaders(200, out.length);
        try (OutputStream os = exchange.getResponseBody()) {
            os.write(out);
        }
    }

    private static String textOrNull(JsonNode node, String field) {
        JsonNode child = node.get(field);
        return child != null && child.isTextual() ? child.asText() : null;
    }

    private static Boolean boolOrNull(JsonNode node, String field) {
        JsonNode child = node.get(field);
        return child != null && child.isBoolean() ? child.asBoolean() : null;
    }

    private record InternalMcpHandle(
            HttpServer server,
            ExecutorService executor,
            String url,
            String token
    ) implements McpServerHandle {
        @Override
        public void close() {
            try {
                server.stop(0);
            } catch (Exception ignored) {
            }
            executor.shutdownNow();
        }
    }
}
