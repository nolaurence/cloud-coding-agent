package cn.nolaurence.proxy.agent.git;

import cn.nolaurence.proxy.agent.protocol.model.FileGitModels;
import org.springframework.stereotype.Service;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 对应 apps/server/src/gitWorkspace.ts + gitOperations.ts，封装安全 Git CLI 执行、状态解析、Diff、提交与拉推。
 */
@Service
public class GitWorkspaceService {

    private static final int MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
    private static final int MAX_COMMIT_DIFF_BYTES = 256 * 1024;
    private static final int MAX_PATHS = 200;
    private static final int DEFAULT_LOG_LIMIT = 100;
    private static final int MAX_LOG_LIMIT = 200;
    private static final Pattern COMMIT_HASH_PATTERN = Pattern.compile("^(?:[a-f0-9]{40}|[a-f0-9]{64})$", Pattern.CASE_INSENSITIVE);
    private static final Pattern AHEAD_BEHIND_PATTERN = Pattern.compile("\\+(\\d+)\\s+-(\\d+)");

    private static final Set<String> BLOCKED_GIT_ENV_KEYS = Set.of(
            "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
            "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            "GIT_EXTERNAL_DIFF", "GIT_DIFF_OPTS", "GIT_ASKPASS", "SSH_ASKPASS",
            "GIT_CURL_VERBOSE"
    );

    private final AuthenticatedGitService authenticatedGitService;
    private final Map<String, ReentrantLock> repoLocks = new ConcurrentHashMap<>();

    public GitWorkspaceService(AuthenticatedGitService authenticatedGitService) {
        this.authenticatedGitService = authenticatedGitService;
    }

    public record CommandOutput(int exitCode, String stdout, String stderr, boolean truncated) {
    }

    public FileGitModels.GitDiffResult projectDiff(Path root) {
        ensureGitRepo(root);
        String branch = currentBranch(root);
        CommandOutput diffOut = execGit(root, List.of("diff", "--no-color", "--no-ext-diff", "HEAD"), MAX_OUTPUT_BYTES, true, null);
        if (diffOut.exitCode() != 0) {
            diffOut = execGit(root, List.of("diff", "--no-color", "--no-ext-diff"), MAX_OUTPUT_BYTES, true, null);
        }
        String patch = diffOut.stdout();
        int files = 0;
        int additions = 0;
        int deletions = 0;
        for (String line : patch.split("\n")) {
            if (line.startsWith("diff --git ")) {
                files++;
            } else if (line.startsWith("+") && !line.startsWith("+++")) {
                additions++;
            } else if (line.startsWith("-") && !line.startsWith("---")) {
                deletions++;
            }
        }
        CommandOutput untrackedOut = execGit(root, List.of("ls-files", "--others", "--exclude-standard", "-z"), MAX_OUTPUT_BYTES, true, null);
        List<String> untrackedFiles = new ArrayList<>();
        if (untrackedOut.exitCode() == 0 && !untrackedOut.stdout().isEmpty()) {
            for (String item : untrackedOut.stdout().split("\0")) {
                if (!item.isEmpty()) {
                    untrackedFiles.add(item);
                    if (untrackedFiles.size() >= 200) {
                        break;
                    }
                }
            }
        }
        return new FileGitModels.GitDiffResult(
                patch, files, additions, deletions, diffOut.truncated(), branch, untrackedFiles.size(), untrackedFiles
        );
    }

    public FileGitModels.GitWorkspaceStatus status(Path root) {
        ensureGitRepo(root);
        CommandOutput out = execGit(root, List.of("status", "--porcelain=v2", "--branch", "-z"), MAX_OUTPUT_BYTES, false, null);
        if (out.exitCode() != 0) {
            throw new IllegalStateException("获取 Git 状态失败：" + firstError(out));
        }

        String head = null;
        String branch = null;
        boolean detached = false;
        String upstream = null;
        int ahead = 0;
        int behind = 0;
        List<FileGitModels.GitFileChange> files = new ArrayList<>();

        String[] tokens = out.stdout().split("\0", -1);
        for (int i = 0; i < tokens.length; i++) {
            String token = tokens[i];
            if (token.isEmpty()) {
                continue;
            }
            if (token.startsWith("# branch.oid ")) {
                String oid = token.substring("# branch.oid ".length()).trim();
                head = "(initial)".equals(oid) ? null : oid;
            } else if (token.startsWith("# branch.head ")) {
                String name = token.substring("# branch.head ".length()).trim();
                if ("(detached)".equals(name)) {
                    detached = true;
                } else {
                    branch = name;
                }
            } else if (token.startsWith("# branch.upstream ")) {
                upstream = token.substring("# branch.upstream ".length()).trim();
            } else if (token.startsWith("# branch.ab ")) {
                Matcher m = AHEAD_BEHIND_PATTERN.matcher(token);
                if (m.find()) {
                    ahead = Integer.parseInt(m.group(1));
                    behind = Integer.parseInt(m.group(2));
                }
            } else if (token.startsWith("1 ")) {
                // 1 XY sub mH mI mW hH hI path
                String[] parts = token.split(" ", 9);
                if (parts.length >= 9) {
                    String xy = parts[1];
                    files.add(new FileGitModels.GitFileChange(parts[8], null, statusChar(xy.charAt(0)), statusChar(xy.charAt(1))));
                }
            } else if (token.startsWith("2 ")) {
                // 2 XY sub mH mI mW hH hI Xscore path\0origPath
                String[] parts = token.split(" ", 10);
                if (parts.length >= 10) {
                    String xy = parts[1];
                    String origPath = (i + 1 < tokens.length) ? tokens[++i] : null;
                    files.add(new FileGitModels.GitFileChange(parts[9], origPath, statusChar(xy.charAt(0)), statusChar(xy.charAt(1))));
                }
            } else if (token.startsWith("u ")) {
                String[] parts = token.split(" ", 11);
                if (parts.length >= 11) {
                    files.add(new FileGitModels.GitFileChange(parts[10], null, "U", "U"));
                }
            } else if (token.startsWith("? ")) {
                files.add(new FileGitModels.GitFileChange(token.substring(2), null, null, "?"));
            }
        }

        CommandOutput treeOut = execGit(root, List.of("write-tree"), MAX_OUTPUT_BYTES, false, null);
        String indexTree = treeOut.exitCode() == 0 ? treeOut.stdout().trim() : "";

        return new FileGitModels.GitWorkspaceStatus(head, indexTree, branch, detached, upstream, ahead, behind, files);
    }

    public FileGitModels.GitLogResult log(Path root, Integer requestedLimit, String query) {
        ensureGitRepo(root);
        int limit = requestedLimit == null ? DEFAULT_LOG_LIMIT : Math.max(1, Math.min(MAX_LOG_LIMIT, requestedLimit));
        List<String> args = new ArrayList<>(List.of(
                "log",
                "--max-count=" + (limit + 1),
                "--date=unix",
                "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%D%x1e"
        ));
        if (query != null && !query.isBlank()) {
            String trimmed = query.trim();
            if (trimmed.length() > 200) {
                throw new IllegalArgumentException("搜索词过长");
            }
            args.add("--regexp-ignore-case");
            args.add("--fixed-strings");
            args.add("--grep=" + trimmed);
        }
        CommandOutput out = execGit(root, args, MAX_OUTPUT_BYTES, true, null);
        if (out.exitCode() != 0) {
            if (out.stderr().contains("does not have any commits yet")) {
                return new FileGitModels.GitLogResult(List.of(), false);
            }
            throw new IllegalStateException("获取提交记录失败：" + firstError(out));
        }

        List<FileGitModels.GitLogCommit> commits = new ArrayList<>();
        for (String record : out.stdout().split("\u001e")) {
            String trimmed = record.trim();
            if (trimmed.isEmpty()) {
                continue;
            }
            String[] fields = trimmed.split("\u001f", -1);
            if (fields.length < 8) {
                continue;
            }
            List<String> parents = fields[2].isBlank() ? List.of() : List.of(fields[2].trim().split("\\s+"));
            long dateMs = 0L;
            try {
                dateMs = Long.parseLong(fields[5].trim()) * 1000L;
            } catch (NumberFormatException ignored) {
                // ignore
            }
            List<String> refs = new ArrayList<>();
            if (!fields[7].isBlank()) {
                for (String ref : fields[7].split(",")) {
                    String r = ref.trim();
                    if (!r.isEmpty()) {
                        refs.add(r);
                    }
                }
            }
            commits.add(new FileGitModels.GitLogCommit(
                    fields[0].trim(), fields[1].trim(), parents, fields[3], fields[4], dateMs, fields[6], refs
            ));
        }
        boolean hasMore = commits.size() > limit;
        if (hasMore) {
            commits = commits.subList(0, limit);
        }
        return new FileGitModels.GitLogResult(commits, hasMore);
    }

    public FileGitModels.GitCommitDiffResult commitDiff(Path root, String hash) {
        ensureGitRepo(root);
        if (hash == null || !COMMIT_HASH_PATTERN.matcher(hash.trim()).matches()) {
            throw new IllegalArgumentException("提交哈希无效");
        }
        String normalized = hash.trim();
        CommandOutput out = execGit(root, List.of("show", "--no-color", "--no-ext-diff", "--format=", normalized), MAX_OUTPUT_BYTES, true, null);
        if (out.exitCode() != 0) {
            throw new IllegalStateException("获取提交 Diff 失败：" + firstError(out));
        }
        return new FileGitModels.GitCommitDiffResult(normalized, out.stdout(), out.truncated());
    }

    public FileGitModels.GitFileDiffResult fileDiff(Path root, String filePath, boolean staged) {
        ensureGitRepo(root);
        String normalized = validateGitPath(filePath);
        List<String> args = new ArrayList<>(List.of("diff", "--no-color", "--no-ext-diff"));
        if (staged) {
            args.add("--cached");
        }
        args.add("--");
        args.add(normalized);
        CommandOutput out = execGit(root, args, MAX_OUTPUT_BYTES, true, null);
        if (out.exitCode() != 0) {
            throw new IllegalStateException("获取文件 Diff 失败：" + firstError(out));
        }
        return new FileGitModels.GitFileDiffResult(normalized, staged, out.stdout(), out.truncated());
    }

    public FileGitModels.GitWorkspaceStatus stageFiles(Path root, List<String> paths, String expectedHead, String expectedIndexTree) {
        return withLock(root, () -> {
            assertVersion(root, expectedHead, expectedIndexTree);
            List<String> validated = validatePaths(paths);
            List<String> args = new ArrayList<>(List.of("add", "-A", "--"));
            args.addAll(validated);
            CommandOutput out = execGit(root, args, MAX_OUTPUT_BYTES, false, null);
            if (out.exitCode() != 0) {
                throw new IllegalStateException("暂存文件失败：" + firstError(out));
            }
            return status(root);
        });
    }

    public FileGitModels.GitWorkspaceStatus unstageFiles(Path root, List<String> paths, String expectedHead, String expectedIndexTree) {
        return withLock(root, () -> {
            assertVersion(root, expectedHead, expectedIndexTree);
            List<String> validated = validatePaths(paths);
            FileGitModels.GitWorkspaceStatus current = status(root);
            List<String> args = current.head() != null
                    ? new ArrayList<>(List.of("reset", "-q", "HEAD", "--"))
                    : new ArrayList<>(List.of("rm", "-q", "--cached", "-f", "--"));
            args.addAll(validated);
            CommandOutput out = execGit(root, args, MAX_OUTPUT_BYTES, false, null);
            if (out.exitCode() != 0) {
                throw new IllegalStateException("取消暂存失败：" + firstError(out));
            }
            return status(root);
        });
    }

    public FileGitModels.GitCommitResult commit(
            Path root,
            String message,
            boolean stageAll,
            String expectedHead,
            String expectedIndexTree
    ) {
        String trimmed = message == null ? "" : message.trim();
        if (trimmed.isEmpty()) {
            throw new IllegalArgumentException("提交信息不能为空");
        }
        if (trimmed.length() > 2000) {
            throw new IllegalArgumentException("提交信息过长");
        }
        return withLock(root, () -> {
            ensureGitRepo(root);
            if (expectedIndexTree != null) {
                assertVersion(root, expectedHead, expectedIndexTree);
            }
            if (stageAll) {
                CommandOutput addOut = execGit(root, List.of("add", "-A"), MAX_OUTPUT_BYTES, false, null);
                if (addOut.exitCode() != 0) {
                    throw new IllegalStateException("暂存全部更改失败：" + firstError(addOut));
                }
            }
            List<String> args = new ArrayList<>();
            args.add("-c");
            args.add("core.hooksPath=" + (System.getProperty("os.name", "").toLowerCase(java.util.Locale.ROOT).contains("win") ? "NUL" : "/dev/null"));
            if (execGit(root, List.of("config", "user.name"), 1024, false, null).stdout().isBlank()) {
                args.add("-c");
                args.add("user.name=Cloud Coding Agent");
            }
            if (execGit(root, List.of("config", "user.email"), 1024, false, null).stdout().isBlank()) {
                args.add("-c");
                args.add("user.email=agent@local");
            }
            args.addAll(List.of("commit", "-m", trimmed));
            CommandOutput out = execGit(root, args, MAX_OUTPUT_BYTES, false, null);
            if (out.exitCode() != 0) {
                throw new IllegalStateException("提交失败：" + firstError(out));
            }
            String hash = execGit(root, List.of("rev-parse", "HEAD"), 1024, false, null).stdout().trim();
            String summary = trimmed.lines().findFirst().orElse(trimmed);
            return new FileGitModels.GitCommitResult(hash, summary);
        });
    }

    public String pull(Path root, String ownerId) {
        return withLock(root, () -> {
            ensureGitRepo(root);
            GitRemoteTarget target = resolvePullTarget(root);
            return authenticatedGitService.runAuthenticatedGit(
                    ownerId,
                    root,
                    new AuthenticatedGitService.AuthenticatedGitArgs(
                            "pull",
                            target.remote(),
                            null,
                            null,
                            null,
                            null,
                            target.branch(),
                            "ff-only",
                            null,
                            null,
                            null,
                            null,
                            null,
                            null
                    )
            );
        });
    }

    public String push(Path root, String ownerId) {
        return withLock(root, () -> {
            ensureGitRepo(root);
            GitRemoteTarget target = resolvePushTarget(root);
            return authenticatedGitService.runAuthenticatedGit(
                    ownerId,
                    root,
                    new AuthenticatedGitService.AuthenticatedGitArgs(
                            "push",
                            target.remote(),
                            null,
                            null,
                            null,
                            null,
                            target.branch(),
                            null,
                            null,
                            target.setUpstream(),
                            null,
                            null,
                            null,
                            null
                    )
            );
        });
    }

    public FileGitModels.GitCommitMessageResult generateHeuristicCommitMessage(
            Path root,
            String expectedHead,
            String expectedIndexTree
    ) {
        assertVersion(root, expectedHead, expectedIndexTree);
        CommandOutput staged = execGit(root, List.of("diff", "--cached", "--stat", "--no-color"), MAX_COMMIT_DIFF_BYTES, true, null);
        CommandOutput names = execGit(root, List.of("diff", "--cached", "--name-only"), MAX_COMMIT_DIFF_BYTES, true, null);
        List<String> files = names.stdout().lines().map(String::trim).filter(s -> !s.isEmpty()).toList();
        if (files.isEmpty()) {
            throw new IllegalArgumentException("暂存区为空，请先暂存需要提交的文件");
        }
        String summary;
        if (files.size() == 1) {
            summary = "chore: update " + files.get(0);
        } else {
            summary = "chore: update " + files.size() + " files (" + files.get(0) + ", ...)";
        }
        return new FileGitModels.GitCommitMessageResult(summary, staged.truncated());
    }

    private record GitRemoteTarget(String remote, String branch, boolean setUpstream) {
    }

    private GitRemoteTarget resolvePullTarget(Path root) {
        CommandOutput branchOut = execGit(root, List.of("branch", "--show-current"), 4096, false, null);
        if (branchOut.exitCode() != 0) {
            throw new IllegalStateException("读取 Git 分支失败：" + firstError(branchOut));
        }
        String branch = branchOut.stdout().trim();
        if (branch.isEmpty()) {
            throw new IllegalStateException("当前处于 detached HEAD，无法拉取分支");
        }
        CommandOutput upstreamOut = execGit(
                root,
                List.of("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"),
                4096,
                false,
                null
        );
        if (upstreamOut.exitCode() == 0) {
            String value = upstreamOut.stdout().trim();
            int separator = value.indexOf('/');
            if (separator > 0 && separator < value.length() - 1) {
                return new GitRemoteTarget(value.substring(0, separator), value.substring(separator + 1), false);
            }
        }
        return new GitRemoteTarget("origin", branch, false);
    }

    private GitRemoteTarget resolvePushTarget(Path root) {
        CommandOutput branchOut = execGit(root, List.of("branch", "--show-current"), 4096, false, null);
        if (branchOut.exitCode() != 0) {
            throw new IllegalStateException("读取 Git 推送目标失败：" + firstError(branchOut));
        }
        String branch = branchOut.stdout().trim();
        if (branch.isEmpty()) {
            throw new IllegalStateException("当前处于 detached HEAD，无法推送分支");
        }
        CommandOutput upstreamOut = execGit(
                root,
                List.of("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"),
                4096,
                false,
                null
        );
        if (upstreamOut.exitCode() == 0) {
            String value = upstreamOut.stdout().trim();
            int separator = value.indexOf('/');
            if (separator > 0) {
                return new GitRemoteTarget(value.substring(0, separator), branch, false);
            }
        }
        return new GitRemoteTarget("origin", branch, true);
    }

    private void assertVersion(Path root, String expectedHead, String expectedIndexTree) {
        FileGitModels.GitWorkspaceStatus current = status(root);
        if (!Objects.equals(current.head(), expectedHead) || !Objects.equals(current.indexTree(), expectedIndexTree)) {
            throw new IllegalStateException("工作区 Git 状态已变化，请刷新后重试");
        }
    }

    private void ensureGitRepo(Path root) {
        CommandOutput out = execGit(root, List.of("rev-parse", "--is-inside-work-tree"), 1024, false, null);
        if (out.exitCode() != 0 || !"true".equals(out.stdout().trim())) {
            throw new IllegalArgumentException("当前目录不是 Git 仓库");
        }
    }

    private String currentBranch(Path root) {
        CommandOutput out = execGit(root, List.of("rev-parse", "--abbrev-ref", "HEAD"), 1024, false, null);
        if (out.exitCode() != 0) {
            return null;
        }
        String val = out.stdout().trim();
        return val.isEmpty() || "HEAD".equals(val) ? null : val;
    }

    private <T> T withLock(Path root, java.util.function.Supplier<T> supplier) {
        String key = root.toAbsolutePath().normalize().toString();
        ReentrantLock lock = repoLocks.computeIfAbsent(key, k -> new ReentrantLock());
        lock.lock();
        try {
            return supplier.get();
        } finally {
            lock.unlock();
        }
    }

    private CommandOutput execGit(Path cwd, List<String> args, int maxBytes, boolean allowTruncate, Map<String, String> extraEnv) {
        List<String> cmd = new ArrayList<>();
        cmd.add("git");
        cmd.addAll(args);
        ProcessBuilder pb = new ProcessBuilder(cmd);
        pb.directory(cwd.toFile());
        Map<String, String> env = pb.environment();
        env.keySet().removeIf(k -> BLOCKED_GIT_ENV_KEYS.contains(k)
                || k.startsWith("GIT_CONFIG_")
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
            boolean[] truncated = {false};

            Thread outThread = new Thread(() -> readStream(proc.getInputStream(), outBuf, maxBytes, truncated));
            Thread errThread = new Thread(() -> readStream(proc.getErrorStream(), errBuf, 65536, new boolean[1]));
            outThread.start();
            errThread.start();

            boolean finished = proc.waitFor(60, TimeUnit.SECONDS);
            if (!finished) {
                proc.destroyForcibly();
                throw new IllegalStateException("Git 命令执行超时");
            }
            outThread.join(5000);
            errThread.join(5000);

            String stdout = outBuf.toString(StandardCharsets.UTF_8);
            String stderr = errBuf.toString(StandardCharsets.UTF_8);
            if (truncated[0] && !allowTruncate) {
                throw new IllegalStateException("Git 输出过大");
            }
            return new CommandOutput(proc.exitValue(), stdout, stderr, truncated[0]);
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Git 命令被中断");
        } catch (IOException ex) {
            throw new IllegalStateException("无法启动 git 命令: " + ex.getMessage());
        }
    }

    private static void readStream(InputStream in, ByteArrayOutputStream out, int maxBytes, boolean[] truncated) {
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
                if (n > remaining) {
                    truncated[0] = true;
                }
            }
        } catch (IOException ignored) {
            // stream closed
        }
    }

    private static String firstError(CommandOutput out) {
        String s = out.stderr().trim();
        if (s.isEmpty()) {
            s = out.stdout().trim();
        }
        return s.length() > 4096 ? s.substring(0, 4096) : s;
    }

    private static String statusChar(char c) {
        return c == '.' ? null : String.valueOf(c);
    }

    private static String validateGitPath(String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > 4096 || raw.indexOf('\0') >= 0) {
            throw new IllegalArgumentException("Git 文件路径无效");
        }
        String normalized = raw.replace('\\', '/');
        if (normalized.startsWith("/") || normalized.matches("^[A-Za-z]:.*")) {
            throw new IllegalArgumentException("Git 文件路径必须是工作区内的相对路径");
        }
        for (String seg : normalized.split("/", -1)) {
            if (seg.isEmpty() || ".".equals(seg) || "..".equals(seg)) {
                throw new IllegalArgumentException("Git 文件路径必须是工作区内的相对路径");
            }
        }
        return normalized;
    }

    private static List<String> validatePaths(List<String> paths) {
        if (paths == null || paths.isEmpty() || paths.size() > MAX_PATHS) {
            throw new IllegalArgumentException("每次必须选择 1 到 " + MAX_PATHS + " 个文件");
        }
        Set<String> unique = new LinkedHashSet<>();
        for (String p : paths) {
            unique.add(validateGitPath(p));
        }
        return new ArrayList<>(unique);
    }
}
