package cn.nolaurence.proxy.agent.workspace;

import cn.nolaurence.proxy.agent.config.ApiException;
import cn.nolaurence.proxy.agent.config.CcaProperties;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;

/**
 * 对应 apps/server/src/uploads.ts，管理用户图片与文件附件的存储、魔数校验、配额与工作区落盘。
 */
@Service
public class UploadService {

    public static final int MAX_IMAGE_SIZE = 10 * 1024 * 1024;
    public static final int MAX_FILE_SIZE = 20 * 1024 * 1024;
    public static final long MAX_USER_UPLOADS_SIZE = 200L * 1024 * 1024;
    public static final String WORKSPACE_UPLOADS_DIR = ".uploads";

    public static final Map<String, String> IMAGE_EXTENSIONS = Map.of(
            "image/jpeg", ".jpg",
            "image/png", ".png",
            "image/gif", ".gif",
            "image/webp", ".webp"
    );

    private static final Pattern IMAGE_ID_PATTERN = Pattern.compile("^[0-9a-f-]+\\.(?:jpg|png|gif|webp)$");
    private static final Pattern FILE_ID_PATTERN = Pattern.compile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.[a-z0-9]{1,16}$");
    private static final Pattern EXT_PATTERN = Pattern.compile("^[a-z0-9]{1,16}$");

    private final CcaProperties properties;

    public UploadService(CcaProperties properties) {
        this.properties = properties;
    }

    public record StoredAttachment(String id, String path, String displayName, String kind) {
    }

    public boolean isValidUploadId(String id, String kind) {
        if (id == null) {
            return false;
        }
        return "image".equals(kind)
                ? IMAGE_ID_PATTERN.matcher(id).matches()
                : FILE_ID_PATTERN.matcher(id).matches();
    }

    public StoredAttachment storeImage(String username, byte[] data, String rawMimeType, String rawName) {
        String mime = rawMimeType == null ? "" : rawMimeType.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
        String ext = IMAGE_EXTENSIONS.get(mime);
        if (ext == null) {
            throw new ApiException(HttpStatus.UNSUPPORTED_MEDIA_TYPE, "仅支持 JPG、PNG、GIF 和 WebP 图片");
        }
        if (data == null || data.length == 0) {
            throw ApiException.badRequest("图片内容为空");
        }
        if (data.length > MAX_IMAGE_SIZE) {
            throw new ApiException(HttpStatus.PAYLOAD_TOO_LARGE, "单张图片不能超过 10 MB");
        }
        if (!matchesImageSignature(data, mime)) {
            throw new ApiException(HttpStatus.UNSUPPORTED_MEDIA_TYPE, "图片内容与文件类型不匹配");
        }
        Path userDir = prepareUserDirectory(username, data.length);
        String id = UUID.randomUUID() + ext;
        Path dest = userDir.resolve(id);
        try {
            Files.write(dest, data);
        } catch (IOException ex) {
            throw new IllegalStateException("保存图片失败: " + ex.getMessage(), ex);
        }
        String displayName = sanitizeDisplayName(rawName, "图片" + ext);
        return new StoredAttachment(id, dest.toAbsolutePath().toString(), displayName, "image");
    }

    public StoredAttachment storeFile(String username, byte[] data, String rawName) {
        if (data == null || data.length == 0) {
            throw ApiException.badRequest("文件内容为空");
        }
        if (data.length > MAX_FILE_SIZE) {
            throw new ApiException(HttpStatus.PAYLOAD_TOO_LARGE, "单个文件不能超过 20 MB");
        }
        String displayName = sanitizeDisplayName(rawName, "附件.bin");
        String ext = extractSafeFileExtension(displayName);
        Path userDir = prepareUserDirectory(username, data.length);
        String id = UUID.randomUUID() + "." + ext;
        Path dest = userDir.resolve(id);
        try {
            Files.write(dest, data);
        } catch (IOException ex) {
            throw new IllegalStateException("保存文件失败: " + ex.getMessage(), ex);
        }
        return new StoredAttachment(id, dest.toAbsolutePath().toString(), displayName, "file");
    }

    public Path resolveStoredPath(String username, String id, String kind) {
        if (!isValidUploadId(id, kind)) {
            throw ApiException.badRequest(("image".equals(kind) ? "图片" : "文件") + "标识无效");
        }
        Path dir = userUploadDirectory(username);
        Path file = dir.resolve(id).normalize();
        if (!file.startsWith(dir) || !Files.isRegularFile(file)) {
            throw ApiException.notFound(("image".equals(kind) ? "图片" : "文件") + "不存在");
        }
        return file;
    }

    public boolean isReferenced(String username, String id, List<WorkspaceModels.ThreadMeta> threads) {
        for (WorkspaceModels.ThreadMeta thread : threads) {
            if (thread.getMessageAttachments() == null) {
                continue;
            }
            for (List<WorkspaceModels.MessageAttachment> list : thread.getMessageAttachments().values()) {
                for (WorkspaceModels.MessageAttachment item : list) {
                    String owner = item.ownerId() != null && !item.ownerId().isEmpty() ? item.ownerId() : thread.getUserId();
                    if (username.equals(owner) && id.equals(item.id())) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    public void deleteUpload(String username, String id, String kind) {
        Path file = resolveStoredPath(username, id, kind);
        try {
            Files.deleteIfExists(file);
        } catch (IOException ex) {
            throw new IllegalStateException("删除附件失败: " + ex.getMessage(), ex);
        }
    }

    public Path materializeFileIntoWorkspace(String username, String projectPath, String fileId, String displayName) {
        Path source = resolveStoredPath(username, fileId, "file");
        try {
            Path workspaceRoot = Path.of(projectPath).toRealPath();
            String stemId = fileId.contains(".") ? fileId.substring(0, fileId.lastIndexOf('.')) : fileId;
            Path targetDir = workspaceRoot.resolve(WORKSPACE_UPLOADS_DIR).resolve(stemId);
            Files.createDirectories(targetDir);
            Path realTargetDir = targetDir.toRealPath();
            if (!realTargetDir.startsWith(workspaceRoot)) {
                throw new IllegalArgumentException("工作区附件目录无效");
            }
            String safeName = sanitizeDisplayName(displayName, fileId)
                    .replaceAll("[<>:\"|?*]", "_");
            Path target = realTargetDir.resolve(safeName);
            if (!Files.exists(target)) {
                Files.copy(source, target, StandardCopyOption.REPLACE_EXISTING);
            }
            return target;
        } catch (IOException ex) {
            throw new IllegalStateException("上传文件写入工作区失败: " + ex.getMessage(), ex);
        }
    }

    public static String contentDispositionHeader(String fileName) {
        String clean = sanitizeDisplayName(fileName, "download");
        String asciiFallback = clean.replaceAll("[^\\x20-\\x7E]", "_").replace("\"", "_");
        String encoded = URLEncoder.encode(clean, StandardCharsets.UTF_8).replace("+", "%20");
        return "attachment; filename=\"" + asciiFallback + "\"; filename*=UTF-8''" + encoded;
    }

    private Path userUploadDirectory(String username) {
        if (username == null || username.isEmpty() || ".".equals(username) || "..".equals(username)) {
            throw ApiException.badRequest("上传用户无效");
        }
        String encoded = URLEncoder.encode(username, StandardCharsets.UTF_8);
        return properties.uploadsDir().resolve(encoded).normalize();
    }

    private Path prepareUserDirectory(String username, long incomingBytes) {
        Path dir = userUploadDirectory(username);
        try {
            Files.createDirectories(dir);
            long used = 0;
            try (DirectoryStream<Path> stream = Files.newDirectoryStream(dir)) {
                for (Path p : stream) {
                    if (Files.isRegularFile(p)) {
                        used += Files.size(p);
                    }
                }
            }
            if (used + incomingBytes > MAX_USER_UPLOADS_SIZE) {
                throw new ApiException(HttpStatus.PAYLOAD_TOO_LARGE, "附件存储已达到 200 MB 上限，请删除旧会话后重试");
            }
            return dir;
        } catch (ApiException ex) {
            throw ex;
        } catch (IOException ex) {
            throw new IllegalStateException("准备上传目录失败: " + ex.getMessage(), ex);
        }
    }

    private static boolean matchesImageSignature(byte[] b, String mime) {
        return switch (mime) {
            case "image/jpeg" -> b.length >= 3 && (b[0] & 0xFF) == 0xFF && (b[1] & 0xFF) == 0xD8 && (b[2] & 0xFF) == 0xFF;
            case "image/png" -> b.length >= 8
                    && (b[0] & 0xFF) == 0x89 && b[1] == 'P' && b[2] == 'N' && b[3] == 'G'
                    && b[4] == 0x0D && b[5] == 0x0A && b[6] == 0x1A && b[7] == 0x0A;
            case "image/gif" -> b.length >= 6 && (
                    new String(b, 0, 6, StandardCharsets.US_ASCII).equals("GIF87a")
                            || new String(b, 0, 6, StandardCharsets.US_ASCII).equals("GIF89a"));
            case "image/webp" -> b.length >= 12
                    && new String(b, 0, 4, StandardCharsets.US_ASCII).equals("RIFF")
                    && new String(b, 8, 4, StandardCharsets.US_ASCII).equals("WEBP");
            default -> false;
        };
    }

    private static String sanitizeDisplayName(String raw, String fallback) {
        if (raw == null || raw.isBlank()) {
            return fallback;
        }
        String normalized = raw.replace('\\', '/');
        int slash = normalized.lastIndexOf('/');
        String base = slash >= 0 ? normalized.substring(slash + 1) : normalized;
        String cleaned = base.replaceAll("[\\x00-\\x1F\\x7F]", "").trim();
        if (cleaned.length() > 200) {
            cleaned = cleaned.substring(0, 200);
        }
        return cleaned.isEmpty() ? fallback : cleaned;
    }

    private static String extractSafeFileExtension(String fileName) {
        int dot = fileName.lastIndexOf('.');
        if (dot > 0 && dot < fileName.length() - 1) {
            String ext = fileName.substring(dot + 1).toLowerCase(Locale.ROOT);
            if (EXT_PATTERN.matcher(ext).matches()) {
                return ext;
            }
        }
        return "bin";
    }
}
