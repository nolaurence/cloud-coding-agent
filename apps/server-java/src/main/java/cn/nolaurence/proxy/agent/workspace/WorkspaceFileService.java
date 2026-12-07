package cn.nolaurence.proxy.agent.workspace;

import cn.nolaurence.proxy.agent.protocol.model.FileGitModels;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * 工作区文件浏览、搜索、读写、删除与安全路径校验服务（对应 files.ts + workspace.ts）。
 */
@Service
public class WorkspaceFileService {

    public static final int MAX_TEXT_FILE_SIZE = 1024 * 1024;
    public static final int MAX_BINARY_PREVIEW_SIZE = 32 * 1024 * 1024;
    private static final int MAX_SEARCH_RESULTS = 50;
    private static final int MAX_LIST_ENTRIES = 5000;
    private static final Pattern VERSION_PATTERN = Pattern.compile("^[a-f0-9]{64}$");
    private static final HexFormat HEX = HexFormat.of();

    private static final Set<String> IGNORED_DIRS = Set.of(
            ".git", ".hg", ".svn", ".cache", ".next", ".pnpm-store", ".turbo",
            "__pycache__", "build", "coverage", "dist", "node_modules", "out", "target", ".idea", ".vscode"
    );

    private static final Map<String, String> IMAGE_CONTENT_TYPES = Map.of(
            ".png", "image/png",
            ".jpg", "image/jpeg",
            ".jpeg", "image/jpeg",
            ".gif", "image/gif",
            ".webp", "image/webp",
            ".bmp", "image/bmp",
            ".avif", "image/avif",
            ".ico", "image/x-icon"
    );

    public static String projectImageContentType(String filePath) {
        if (filePath == null) {
            return null;
        }
        int dot = filePath.lastIndexOf('.');
        int slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
        if (dot <= slash || dot < 0) {
            return null;
        }
        return IMAGE_CONTENT_TYPES.get(filePath.substring(dot).toLowerCase(Locale.ROOT));
    }

    public Path resolveInside(String rootPath, String relativePath) {
        if (relativePath == null || relativePath.isEmpty() || relativePath.indexOf('\0') >= 0) {
            throw new IllegalArgumentException("文件路径无效");
        }
        Path rel = Path.of(relativePath);
        if (rel.isAbsolute()) {
            throw new IllegalArgumentException("文件路径无效");
        }
        try {
            Path canonicalRoot = Path.of(rootPath).toRealPath();
            Path candidate = canonicalRoot.resolve(relativePath).normalize();
            Path resolved = candidate.toRealPath();
            if (!resolved.equals(canonicalRoot) && !resolved.startsWith(canonicalRoot)) {
                throw new IllegalArgumentException("文件不在项目目录内");
            }
            return resolved;
        } catch (IllegalArgumentException ex) {
            throw ex;
        } catch (IOException ex) {
            throw new IllegalArgumentException("文件不存在或无法访问");
        }
    }

    public Path resolveProjectGitRoot(String rootPath, String relativeDirectory) {
        try {
            Path canonicalRoot = Path.of(rootPath).toRealPath();
            if (relativeDirectory == null || relativeDirectory.isEmpty()) {
                return canonicalRoot;
            }
            if (relativeDirectory.indexOf('\0') >= 0
                    || relativeDirectory.contains("/")
                    || relativeDirectory.contains("\\")
                    || ".".equals(relativeDirectory)
                    || "..".equals(relativeDirectory)) {
                throw new IllegalArgumentException("Git 目录必须是工作区下的一级目录");
            }
            Path target = canonicalRoot.resolve(relativeDirectory);
            if (!Files.exists(target, LinkOption.NOFOLLOW_LINKS)
                    || Files.isSymbolicLink(target)
                    || !Files.isDirectory(target, LinkOption.NOFOLLOW_LINKS)) {
                throw new IllegalArgumentException("Git 目录必须是工作区下的一级目录");
            }
            Path real = target.toRealPath();
            if (!canonicalRoot.equals(real.getParent())) {
                throw new IllegalArgumentException("Git 目录必须是工作区下的一级目录");
            }
            return real;
        } catch (IllegalArgumentException ex) {
            throw ex;
        } catch (IOException ex) {
            throw new IllegalArgumentException("工作区目录不可访问");
        }
    }

    public List<String> searchFiles(String rootPath, String query) {
        String q = query == null ? "" : query.toLowerCase(Locale.ROOT);
        List<String> results = new ArrayList<>();
        try {
            Path canonicalRoot = Path.of(rootPath).toRealPath();
            walkSearch(canonicalRoot, canonicalRoot, q, 0, results);
        } catch (IOException ignored) {
            return List.of();
        }
        results.sort((a, b) -> {
            if (q.isEmpty()) {
                return a.compareTo(b);
            }
            String an = baseName(a).toLowerCase(Locale.ROOT);
            String bn = baseName(b).toLowerCase(Locale.ROOT);
            int aStarts = an.startsWith(q) ? 0 : 1;
            int bStarts = bn.startsWith(q) ? 0 : 1;
            if (aStarts != bStarts) {
                return Integer.compare(aStarts, bStarts);
            }
            return Integer.compare(a.length(), b.length());
        });
        return results.size() > MAX_SEARCH_RESULTS ? results.subList(0, MAX_SEARCH_RESULTS) : results;
    }

    private void walkSearch(Path root, Path dir, String query, int depth, List<String> results) {
        if (depth > 8 || results.size() >= MAX_SEARCH_RESULTS * 4) {
            return;
        }
        try (DirectoryStream<Path> stream = Files.newDirectoryStream(dir)) {
            for (Path entry : stream) {
                if (results.size() >= MAX_SEARCH_RESULTS * 4) {
                    return;
                }
                if (Files.isSymbolicLink(entry)) {
                    continue;
                }
                String name = entry.getFileName().toString();
                if (IGNORED_DIRS.contains(name)) {
                    continue;
                }
                if (Files.isDirectory(entry, LinkOption.NOFOLLOW_LINKS)) {
                    walkSearch(root, entry, query, depth + 1, results);
                } else if (Files.isRegularFile(entry, LinkOption.NOFOLLOW_LINKS)) {
                    String rel = toUnixRel(root, entry);
                    if (query.isEmpty() || rel.toLowerCase(Locale.ROOT).contains(query)) {
                        results.add(rel);
                    }
                }
            }
        } catch (IOException ignored) {
            // skip unreadable subdirectories
        }
    }

    public FileGitModels.ProjectDirectoryListing listProjectDirectory(String rootPath, String relativePath) {
        try {
            Path canonicalRoot = Path.of(rootPath).toRealPath();
            Path directory = (relativePath == null || relativePath.isEmpty())
                    ? canonicalRoot
                    : resolveInside(rootPath, relativePath);
            if (!Files.isDirectory(directory)) {
                throw new IllegalArgumentException("目标不是目录");
            }
            List<FileGitModels.ProjectDirectoryEntry> entries = new ArrayList<>();
            for (Path entry : sortedChildren(directory)) {
                try {
                    BasicFileAttributes attrs = Files.readAttributes(entry, BasicFileAttributes.class);
                    boolean isDir = attrs.isDirectory();
                    entries.add(new FileGitModels.ProjectDirectoryEntry(
                            entry.getFileName().toString(),
                            toUnixRel(canonicalRoot, entry),
                            isDir ? "directory" : "file",
                            isDir ? null : attrs.size(),
                            attrs.lastModifiedTime().toMillis()
                    ));
                } catch (IOException ignored) {
                    // skip disappeared entry
                }
            }
            return new FileGitModels.ProjectDirectoryListing(toUnixRel(canonicalRoot, directory), entries);
        } catch (IllegalArgumentException ex) {
            throw ex;
        } catch (IOException ex) {
            throw new IllegalArgumentException("读取目录失败: " + ex.getMessage());
        }
    }

    public List<FileGitModels.ProjectFileEntry> listProjectFiles(String rootPath) {
        try {
            Path canonicalRoot = Path.of(rootPath).toRealPath();
            List<FileGitModels.ProjectFileEntry> entries = new ArrayList<>();
            walkList(canonicalRoot, canonicalRoot, 0, entries);
            return entries;
        } catch (IOException ex) {
            throw new IllegalArgumentException("读取工作区文件列表失败: " + ex.getMessage());
        }
    }

    private void walkList(Path root, Path dir, int depth, List<FileGitModels.ProjectFileEntry> out) {
        if (depth > 12 || out.size() >= MAX_LIST_ENTRIES) {
            return;
        }
        List<Path> children;
        try {
            children = sortedChildren(dir);
        } catch (IOException ex) {
            if (dir.equals(root)) {
                throw new IllegalArgumentException("读取工作区失败");
            }
            return;
        }
        for (Path entry : children) {
            if (out.size() >= MAX_LIST_ENTRIES) {
                return;
            }
            String rel = toUnixRel(root, entry);
            if (Files.isDirectory(entry, LinkOption.NOFOLLOW_LINKS)) {
                out.add(new FileGitModels.ProjectFileEntry(rel, "directory"));
                walkList(root, entry, depth + 1, out);
            } else if (Files.isRegularFile(entry, LinkOption.NOFOLLOW_LINKS)) {
                out.add(new FileGitModels.ProjectFileEntry(rel, "file"));
            }
        }
    }

    public FileGitModels.ProjectFileContent readProjectFile(String rootPath, String relativePath) {
        try {
            Path canonicalRoot = Path.of(rootPath).toRealPath();
            Path target = resolveInside(rootPath, relativePath);
            BasicFileAttributes attrs = Files.readAttributes(target, BasicFileAttributes.class);
            if (!attrs.isRegularFile()) {
                throw new IllegalArgumentException("目标不是文件");
            }
            if (attrs.size() > MAX_TEXT_FILE_SIZE) {
                throw new IllegalArgumentException("文件超过 1 MB，无法预览");
            }
            byte[] bytes = Files.readAllBytes(target);
            String content = decodeStrictUtf8(bytes, "预览");
            return new FileGitModels.ProjectFileContent(
                    toUnixRel(canonicalRoot, target),
                    content,
                    bytes.length,
                    attrs.lastModifiedTime().toMillis(),
                    sha256Hex(bytes)
            );
        } catch (IllegalArgumentException ex) {
            throw ex;
        } catch (IOException ex) {
            throw new IllegalArgumentException("读取文件失败: " + ex.getMessage());
        }
    }

    public byte[] readProjectBinary(String rootPath, String relativePath, long maxBytes) {
        try {
            Path target = resolveInside(rootPath, relativePath);
            BasicFileAttributes attrs = Files.readAttributes(target, BasicFileAttributes.class);
            if (!attrs.isRegularFile()) {
                throw new IllegalArgumentException("目标不是文件");
            }
            if (attrs.size() > maxBytes) {
                throw new IllegalArgumentException("文件过大，无法预览");
            }
            return Files.readAllBytes(target);
        } catch (IllegalArgumentException ex) {
            throw ex;
        } catch (IOException ex) {
            throw new IllegalArgumentException("读取文件失败: " + ex.getMessage());
        }
    }

    public FileGitModels.ProjectFileWriteResult writeProjectFile(
            String rootPath,
            String relativePath,
            String content,
            String expectedVersion
    ) {
        if (content == null || content.indexOf('\0') >= 0) {
            throw new IllegalArgumentException("文件内容必须是 UTF-8 文本");
        }
        byte[] encoded = content.getBytes(StandardCharsets.UTF_8);
        if (encoded.length > MAX_TEXT_FILE_SIZE) {
            throw new IllegalArgumentException("文件超过 1 MB，无法保存");
        }
        if (expectedVersion == null || !VERSION_PATTERN.matcher(expectedVersion).matches()) {
            throw new IllegalArgumentException("文件版本无效，请重新加载后再编辑");
        }
        try {
            Path canonicalRoot = Path.of(rootPath).toRealPath();
            Path target = resolveInside(rootPath, relativePath);
            Path lexical = canonicalRoot.resolve(relativePath).normalize();
            if (Files.isSymbolicLink(lexical) || !lexical.equals(target)) {
                throw new IllegalArgumentException("不允许保存符号链接文件");
            }
            if (!Files.isRegularFile(target, LinkOption.NOFOLLOW_LINKS)) {
                throw new IllegalArgumentException("目标不是文件");
            }
            byte[] existing = Files.readAllBytes(target);
            String currentVersion = sha256Hex(existing);
            if (!currentVersion.equals(expectedVersion)) {
                throw new IllegalArgumentException("文件已被其他修改更新，请刷新后再保存");
            }
            Path tmp = Files.createTempFile(target.getParent(), ".cca-write-", ".tmp");
            try {
                Files.write(tmp, encoded);
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
            } finally {
                Files.deleteIfExists(tmp);
            }
            BasicFileAttributes attrs = Files.readAttributes(target, BasicFileAttributes.class);
            return new FileGitModels.ProjectFileWriteResult(
                    toUnixRel(canonicalRoot, target),
                    encoded.length,
                    attrs.lastModifiedTime().toMillis(),
                    sha256Hex(encoded)
            );
        } catch (IllegalArgumentException ex) {
            throw ex;
        } catch (IOException ex) {
            throw new IllegalArgumentException("保存文件失败: " + ex.getMessage());
        }
    }

    public void deleteProjectFile(String rootPath, String relativePath) {
        try {
            Path canonicalRoot = Path.of(rootPath).toRealPath();
            Path target = resolveInside(rootPath, relativePath);
            Path lexical = canonicalRoot.resolve(relativePath).normalize();
            if (Files.isSymbolicLink(lexical) || !lexical.equals(target)) {
                throw new IllegalArgumentException("不允许删除符号链接或通过符号链接访问的文件");
            }
            if (!Files.isRegularFile(target, LinkOption.NOFOLLOW_LINKS)) {
                throw new IllegalArgumentException("目标不是文件");
            }
            Files.delete(lexical);
        } catch (IllegalArgumentException ex) {
            throw ex;
        } catch (IOException ex) {
            throw new IllegalArgumentException("删除文件失败: " + ex.getMessage());
        }
    }

    private List<Path> sortedChildren(Path directory) throws IOException {
        List<Path> list = new ArrayList<>();
        try (DirectoryStream<Path> stream = Files.newDirectoryStream(directory)) {
            for (Path entry : stream) {
                if (Files.isSymbolicLink(entry)) {
                    continue;
                }
                boolean isDir = Files.isDirectory(entry, LinkOption.NOFOLLOW_LINKS);
                boolean isFile = Files.isRegularFile(entry, LinkOption.NOFOLLOW_LINKS);
                if (!isDir && !isFile) {
                    continue;
                }
                if (isDir && IGNORED_DIRS.contains(entry.getFileName().toString())) {
                    continue;
                }
                list.add(entry);
            }
        }
        list.sort(Comparator
                .comparing((Path p) -> !Files.isDirectory(p, LinkOption.NOFOLLOW_LINKS))
                .thenComparing(p -> p.getFileName().toString()));
        return list;
    }

    private static String decodeStrictUtf8(byte[] bytes, String op) {
        for (byte b : bytes) {
            if (b == 0) {
                throw new IllegalArgumentException("二进制文件无法" + op);
            }
        }
        try {
            return StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(bytes))
                    .toString();
        } catch (CharacterCodingException ex) {
            throw new IllegalArgumentException("非 UTF-8 文本无法" + op);
        }
    }

    private static String sha256Hex(byte[] bytes) {
        try {
            return HEX.formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (Exception ex) {
            throw new IllegalStateException(ex);
        }
    }

    private static String toUnixRel(Path root, Path target) {
        if (root.equals(target)) {
            return "";
        }
        return root.relativize(target).toString().replace('\\', '/');
    }

    private static String baseName(String rel) {
        int slash = rel.lastIndexOf('/');
        return slash >= 0 ? rel.substring(slash + 1) : rel;
    }
}
