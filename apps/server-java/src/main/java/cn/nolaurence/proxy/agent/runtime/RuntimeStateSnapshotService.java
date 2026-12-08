package cn.nolaurence.proxy.agent.runtime;

import cn.nolaurence.proxy.agent.persistence.entity.ThreadRuntimeStateEntity;
import cn.nolaurence.proxy.agent.persistence.mapper.ThreadRuntimeStateMapper;
import org.springframework.stereotype.Service;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.zip.Deflater;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import java.util.zip.ZipOutputStream;

/**
 * 对应 apps/server/src/runtimeStateStore.ts，将 Codex/DSH 临时运行时目录打包为 ZIP 持久化至 thread_runtime_state。
 */
@Service
public class RuntimeStateSnapshotService {

    private static final Pattern SAFE_SESSION_ID = Pattern.compile("^[A-Za-z0-9-]{1,100}$");
    private static final Set<String> SKIPPED_NAMES = Set.of("lock");

    private final ThreadRuntimeStateMapper mapper;

    public RuntimeStateSnapshotService(ThreadRuntimeStateMapper mapper) {
        this.mapper = mapper;
    }

    public Path tempHome(String runtime, String threadId) {
        assertSessionId(threadId);
        String custom = System.getenv("CCA_RUNTIME_TEMP_DIR");
        Path root = (custom != null && !custom.isBlank())
                ? Path.of(custom.trim()).toAbsolutePath().normalize()
                : Path.of(System.getProperty("java.io.tmpdir"), "cca-runtime").toAbsolutePath().normalize();
        return root.resolve(runtime).resolve(threadId);
    }

    public ThreadRuntimeStateEntity readState(String threadId) {
        assertSessionId(threadId);
        return mapper.selectByThreadId(threadId);
    }

    public void saveState(String threadId, String runtime, String nativeThreadId, String cwd, Path homeDir) {
        assertSessionId(threadId);
        byte[] snapshot = packDirectory(homeDir);
        ThreadRuntimeStateEntity entity = new ThreadRuntimeStateEntity();
        entity.setThreadId(threadId);
        entity.setRuntime(runtime);
        entity.setNativeThreadId(nativeThreadId);
        entity.setCwd(cwd);
        entity.setSnapshot(snapshot);
        entity.setUpdatedAt(System.currentTimeMillis());
        mapper.upsert(entity);
    }

    public void deleteState(String threadId) {
        assertSessionId(threadId);
        mapper.deleteByThreadId(threadId);
    }

    public void copyState(String sourceId, String destId) {
        assertSessionId(sourceId);
        assertSessionId(destId);
        ThreadRuntimeStateEntity source = mapper.selectByThreadId(sourceId);
        if (source == null) {
            return;
        }
        ThreadRuntimeStateEntity copy = new ThreadRuntimeStateEntity();
        copy.setThreadId(destId);
        copy.setRuntime(source.getRuntime());
        copy.setNativeThreadId(source.getNativeThreadId());
        copy.setCwd(source.getCwd());
        copy.setSnapshot(source.getSnapshot());
        copy.setUpdatedAt(System.currentTimeMillis());
        mapper.upsert(copy);
    }

    public byte[] packDirectory(Path rootDir) {
        if (rootDir == null || !Files.isDirectory(rootDir)) {
            return null;
        }
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        int[] fileCount = {0};
        try (ZipOutputStream zos = new ZipOutputStream(baos)) {
            zos.setLevel(Deflater.DEFAULT_COMPRESSION);
            Files.walkFileTree(rootDir, new SimpleFileVisitor<>() {
                @Override
                public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) {
                    if (attrs.isSymbolicLink() || !attrs.isRegularFile()) {
                        return FileVisitResult.CONTINUE;
                    }
                    String name = file.getFileName().toString();
                    if (SKIPPED_NAMES.contains(name) || name.endsWith(".lock") || name.endsWith(".sock")) {
                        return FileVisitResult.CONTINUE;
                    }
                    String rel = rootDir.relativize(file).toString().replace('\\', '/');
                    try {
                        byte[] bytes = Files.readAllBytes(file);
                        zos.putNextEntry(new ZipEntry(rel));
                        zos.write(bytes);
                        zos.closeEntry();
                        fileCount[0]++;
                    } catch (IOException ignored) {
                        // concurrent disappearance
                    }
                    return FileVisitResult.CONTINUE;
                }
            });
        } catch (IOException ex) {
            throw new IllegalStateException("打包会话运行时快照失败: " + ex.getMessage(), ex);
        }
        return fileCount[0] == 0 ? null : baos.toByteArray();
    }

    public boolean hasTopLevelEntry(byte[] snapshot, String topDir) {
        if (snapshot == null || snapshot.length == 0 || topDir == null || topDir.isBlank()) {
            return false;
        }
        String prefix = topDir.endsWith("/") ? topDir : topDir + "/";
        try (ZipInputStream zis = new ZipInputStream(new ByteArrayInputStream(snapshot))) {
            ZipEntry entry;
            while ((entry = zis.getNextEntry()) != null) {
                String name = entry.getName();
                if (name != null && (name.equals(topDir) || name.startsWith(prefix))) {
                    return true;
                }
            }
        } catch (IOException ignored) {
            return false;
        }
        return false;
    }

    public int unpackDirectory(byte[] snapshot, Path targetDir) {
        if (snapshot == null || snapshot.length == 0) {
            return 0;
        }
        try {
            Files.createDirectories(targetDir);
            Path resolvedRoot = targetDir.toAbsolutePath().normalize();
            int written = 0;
            try (ZipInputStream zis = new ZipInputStream(new ByteArrayInputStream(snapshot))) {
                ZipEntry entry;
                while ((entry = zis.getNextEntry()) != null) {
                    if (entry.isDirectory()) {
                        continue;
                    }
                    String name = entry.getName();
                    if (!isSafeRelativeEntry(name)) {
                        throw new IllegalArgumentException("快照包含非法路径: " + name);
                    }
                    Path dest = resolvedRoot.resolve(name).normalize();
                    if (!dest.startsWith(resolvedRoot)) {
                        throw new IllegalArgumentException("快照路径越界: " + name);
                    }
                    Files.createDirectories(dest.getParent());
                    Files.write(dest, zis.readAllBytes());
                    written++;
                }
            }
            return written;
        } catch (IllegalArgumentException ex) {
            throw ex;
        } catch (IOException ex) {
            throw new IllegalStateException("解压会话运行时快照失败: " + ex.getMessage(), ex);
        }
    }

    private static boolean isSafeRelativeEntry(String entryName) {
        if (entryName == null || entryName.isEmpty() || entryName.contains("\\")
                || entryName.startsWith("/") || entryName.indexOf('\0') >= 0) {
            return false;
        }
        for (String part : entryName.split("/", -1)) {
            if (part.isEmpty() || ".".equals(part) || "..".equals(part)) {
                return false;
            }
        }
        return true;
    }

    private static void assertSessionId(String id) {
        if (id == null || !SAFE_SESSION_ID.matcher(id).matches()) {
            throw new IllegalArgumentException("无效的会话标识");
        }
    }
}
