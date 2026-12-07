package cn.nolaurence.proxy.agent.runtime.sandbox;

import cn.nolaurence.proxy.agent.config.CcaProperties;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.file.DirectoryStream;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * 对应 apps/server/src/dockerSandbox.ts，提供工作区快照同步过滤与失败恢复目录容量裁剪。
 */
@Service
public class DockerSandboxService {

    private static final long MAX_SYNC_FILE_BYTES = 10L * 1024 * 1024;
    private static final long MAX_SYNC_TOTAL_BYTES = 64L * 1024 * 1024;
    private static final int MAX_SYNC_FILES = 2000;
    private static final Set<String> IGNORED = Set.of(
            ".git", "node_modules", "dist", "build", "target", ".next", "__pycache__", ".cache"
    );

    private final CcaProperties properties;

    public record FileSnapshotEntry(String dataBase64, boolean executable) {
    }

    public record PruneResult(int removedFiles, long reclaimedBytes) {
    }

    public DockerSandboxService(CcaProperties properties) {
        this.properties = properties;
    }

    public Path recoveryDirectory() {
        return properties.dataDirPath().resolve("sandbox-recovery");
    }

    public Map<String, FileSnapshotEntry> captureWorkspaceSnapshot(Path workspaceRoot) throws IOException {
        Map<String, FileSnapshotEntry> snapshot = new LinkedHashMap<>();
        long[] totalBytes = {0L};
        Files.walkFileTree(workspaceRoot, new SimpleFileVisitor<>() {
            @Override
            public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
                if (!dir.equals(workspaceRoot) && IGNORED.contains(dir.getFileName().toString())) {
                    return FileVisitResult.SKIP_SUBTREE;
                }
                return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) {
                if (attrs.isSymbolicLink() || !attrs.isRegularFile()) {
                    return FileVisitResult.CONTINUE;
                }
                if (snapshot.size() >= MAX_SYNC_FILES || attrs.size() > MAX_SYNC_FILE_BYTES) {
                    return FileVisitResult.CONTINUE;
                }
                if (totalBytes[0] + attrs.size() > MAX_SYNC_TOTAL_BYTES) {
                    return FileVisitResult.CONTINUE;
                }
                try {
                    byte[] bytes = Files.readAllBytes(file);
                    totalBytes[0] += bytes.length;
                    String rel = workspaceRoot.relativize(file).toString().replace('\\', '/');
                    snapshot.put(rel, new FileSnapshotEntry(Base64.getEncoder().encodeToString(bytes), Files.isExecutable(file)));
                } catch (IOException ignored) {
                    // skip
                }
                return FileVisitResult.CONTINUE;
            }
        });
        return snapshot;
    }

    public PruneResult pruneRecoveryDirectory(Path dir, int maxFiles, long maxBytes, long maxAgeMs) throws IOException {
        if (!Files.isDirectory(dir)) {
            return new PruneResult(0, 0);
        }
        long now = System.currentTimeMillis();
        record FileMeta(Path path, long size, long mtime) {}
        List<FileMeta> entries = new ArrayList<>();
        try (DirectoryStream<Path> stream = Files.newDirectoryStream(dir)) {
            for (Path p : stream) {
                if (Files.isRegularFile(p)) {
                    BasicFileAttributes attrs = Files.readAttributes(p, BasicFileAttributes.class);
                    entries.add(new FileMeta(p, attrs.size(), attrs.lastModifiedTime().toMillis()));
                }
            }
        }
        entries.sort(Comparator.comparingLong(FileMeta::mtime).reversed());

        int removed = 0;
        long reclaimed = 0;
        int kept = 0;
        long keptBytes = 0;
        for (FileMeta meta : entries) {
            boolean expired = maxAgeMs > 0 && (now - meta.mtime() > maxAgeMs);
            boolean overLimit = kept >= maxFiles || (keptBytes + meta.size() > maxBytes);
            if (expired || overLimit) {
                if (Files.deleteIfExists(meta.path())) {
                    removed++;
                    reclaimed += meta.size();
                }
            } else {
                kept++;
                keptBytes += meta.size();
            }
        }
        return new PruneResult(removed, reclaimed);
    }
}
