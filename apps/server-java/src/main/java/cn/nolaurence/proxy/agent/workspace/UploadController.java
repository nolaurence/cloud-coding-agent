package cn.nolaurence.proxy.agent.workspace;

import cn.nolaurence.proxy.agent.auth.AuthService;
import cn.nolaurence.proxy.agent.config.ApiException;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.AuthModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import org.springframework.core.io.FileSystemResource;
import org.springframework.core.io.Resource;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;

@RestController
public class UploadController {

    private static final HexFormat HEX = HexFormat.of();

    private final AuthService authService;
    private final AppStoreService store;
    private final UploadService uploadService;

    public UploadController(AuthService authService, AppStoreService store, UploadService uploadService) {
        this.authService = authService;
        this.store = store;
        this.uploadService = uploadService;
    }

    @PostMapping("/api/uploads/images")
    public Map<String, Object> uploadImage(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestHeader(value = "Content-Type", required = false) String contentType,
            @RequestHeader(value = "X-File-Name", required = false) String rawFileName,
            @RequestBody(required = false) byte[] body
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        String displayName = decodeFileName(rawFileName, false, "图片");
        UploadService.StoredAttachment stored = uploadService.storeImage(user.username(), body, contentType, displayName);
        return Map.of("id", stored.id(), "path", stored.path(), "displayName", stored.displayName());
    }

    @PostMapping("/api/uploads/files")
    public Map<String, Object> uploadFile(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestHeader(value = "Content-Type", required = false) String contentType,
            @RequestHeader(value = "X-File-Name", required = false) String rawFileName,
            @RequestBody(required = false) byte[] body
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        String mime = contentType == null ? "" : contentType.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
        if (!"application/octet-stream".equals(mime)) {
            throw new ApiException(HttpStatus.UNSUPPORTED_MEDIA_TYPE, "文件上传需要 application/octet-stream");
        }
        String displayName = decodeFileName(rawFileName, true, "文件");
        UploadService.StoredAttachment stored = uploadService.storeFile(user.username(), body, displayName);
        return Map.of("id", stored.id(), "path", stored.path(), "displayName", stored.displayName());
    }

    @GetMapping("/api/uploads/images/{id}")
    public ResponseEntity<Resource> getImage(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestHeader(value = "X-Thread-Share-Token", required = false) String headerShareToken,
            @PathVariable String id,
            @RequestParam(value = "threadId", required = false) String threadId,
            @RequestParam(value = "shareToken", required = false) String queryShareToken
    ) {
        return serveUpload(auth, headerShareToken, queryShareToken, id, threadId, "image");
    }

    @GetMapping("/api/uploads/files/{id}")
    public ResponseEntity<Resource> getFile(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestHeader(value = "X-Thread-Share-Token", required = false) String headerShareToken,
            @PathVariable String id,
            @RequestParam(value = "threadId", required = false) String threadId,
            @RequestParam(value = "shareToken", required = false) String queryShareToken
    ) {
        return serveUpload(auth, headerShareToken, queryShareToken, id, threadId, "file");
    }

    @DeleteMapping("/api/uploads/images/{id}")
    public ResponseEntity<Void> deleteImage(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String id
    ) {
        return removeUpload(auth, id, "image");
    }

    @DeleteMapping("/api/uploads/files/{id}")
    public ResponseEntity<Void> deleteFile(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String id
    ) {
        return removeUpload(auth, id, "file");
    }

    private ResponseEntity<Resource> serveUpload(
            String auth,
            String headerShareToken,
            String queryShareToken,
            String id,
            String threadId,
            String kind
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        String noun = "image".equals(kind) ? "图片" : "文件";
        if (!uploadService.isValidUploadId(id, kind)) {
            throw ApiException.badRequest(noun + "标识无效");
        }
        if (threadId == null || threadId.isBlank()) {
            throw ApiException.badRequest("缺少会话标识");
        }
        WorkspaceModels.ThreadMeta thread = store.findThread(threadId).orElse(null);
        String shareToken = headerShareToken != null ? headerShareToken : queryShareToken;
        if (thread == null || (store.getThreadAccess(user.username(), thread) == null && !isValidShareToken(threadId, shareToken))) {
            throw ApiException.forbidden("无权访问该" + noun);
        }
        WorkspaceModels.MessageAttachment attachment = findAttachment(thread, id, kind);
        if (attachment == null) {
            throw ApiException.notFound(noun + "不存在");
        }
        String owner = attachment.ownerId() != null && !attachment.ownerId().isEmpty()
                ? attachment.ownerId()
                : (thread.getUserId() != null ? thread.getUserId() : "");
        Path file = uploadService.resolveStoredPath(owner, id, kind);

        if ("file".equals(kind)) {
            return ResponseEntity.ok()
                    .header(HttpHeaders.CONTENT_DISPOSITION, UploadService.contentDispositionHeader(attachment.displayName()))
                    .header("X-Content-Type-Options", "nosniff")
                    .contentType(MediaType.APPLICATION_OCTET_STREAM)
                    .body(new FileSystemResource(file));
        }
        String ext = id.substring(id.lastIndexOf('.')).toLowerCase(Locale.ROOT);
        String mediaType = ".jpg".equals(ext) ? "image/jpeg" : "image/" + ext.substring(1);
        return ResponseEntity.ok()
                .contentType(MediaType.parseMediaType(mediaType))
                .body(new FileSystemResource(file));
    }

    private ResponseEntity<Void> removeUpload(String auth, String id, String kind) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        String noun = "image".equals(kind) ? "图片" : "文件";
        uploadService.resolveStoredPath(user.username(), id, kind);
        if (uploadService.isReferenced(user.username(), id, store.listThreads())) {
            throw ApiException.conflict(noun + "已被会话使用");
        }
        uploadService.deleteUpload(user.username(), id, kind);
        return ResponseEntity.noContent().build();
    }

    private boolean isValidShareToken(String threadId, String token) {
        if (token == null || token.isBlank()) {
            return false;
        }
        WorkspaceModels.ThreadShareRecord share = store.findShare(threadId);
        if (share == null || share.tokenHash() == null) {
            return false;
        }
        try {
            byte[] candidate = MessageDigest.getInstance("SHA-256").digest(token.getBytes(StandardCharsets.UTF_8));
            byte[] expected = HEX.parseHex(share.tokenHash().toLowerCase(Locale.ROOT));
            return MessageDigest.isEqual(candidate, expected);
        } catch (Exception ex) {
            return false;
        }
    }

    private static WorkspaceModels.MessageAttachment findAttachment(WorkspaceModels.ThreadMeta thread, String id, String kind) {
        if (thread.getMessageAttachments() == null) {
            return null;
        }
        for (List<WorkspaceModels.MessageAttachment> list : thread.getMessageAttachments().values()) {
            for (WorkspaceModels.MessageAttachment item : list) {
                if (id.equals(item.id()) && kind.equals(item.kind())) {
                    return item;
                }
            }
        }
        return null;
    }

    private static String decodeFileName(String raw, boolean required, String noun) {
        if (raw == null || raw.isBlank()) {
            if (required) {
                throw ApiException.badRequest("缺少文件名");
            }
            return noun;
        }
        try {
            return URLDecoder.decode(raw.replace("+", "%2B"), StandardCharsets.UTF_8);
        } catch (IllegalArgumentException ex) {
            throw ApiException.badRequest(noun + "文件名无效");
        }
    }
}
