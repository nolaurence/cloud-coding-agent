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
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

@RestController
public class ProjectFileController {

    private final AuthService authService;
    private final AppStoreService store;
    private final WorkspaceFileService fileService;

    public ProjectFileController(AuthService authService, AppStoreService store, WorkspaceFileService fileService) {
        this.authService = authService;
        this.store = store;
        this.fileService = fileService;
    }

    @GetMapping("/api/projects/{projectId}/files/download")
    public ResponseEntity<Resource> download(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String projectId,
            @RequestParam(value = "path", required = false) String relPath
    ) throws IOException {
        WorkspaceModels.Project project = requireOwnedProject(auth, projectId);
        if (relPath == null || relPath.isEmpty()) {
            throw ApiException.badRequest("文件路径无效");
        }
        Path target = fileService.resolveInside(project.path(), relPath);
        if (!Files.isRegularFile(target)) {
            throw ApiException.notFound("文件不存在");
        }
        long size = Files.size(target);
        return ResponseEntity.ok()
                .header(HttpHeaders.CONTENT_DISPOSITION, UploadService.contentDispositionHeader(target.getFileName().toString()))
                .header(HttpHeaders.CACHE_CONTROL, "no-store")
                .header("X-Content-Type-Options", "nosniff")
                .contentLength(size)
                .contentType(MediaType.APPLICATION_OCTET_STREAM)
                .body(new FileSystemResource(target));
    }

    @GetMapping("/api/projects/{projectId}/files/preview")
    public ResponseEntity<Resource> previewImage(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String projectId,
            @RequestParam(value = "path", required = false) String relPath
    ) throws IOException {
        WorkspaceModels.Project project = requireOwnedProject(auth, projectId);
        if (relPath == null || relPath.isEmpty()) {
            throw ApiException.badRequest("文件路径无效");
        }
        String contentType = WorkspaceFileService.projectImageContentType(relPath);
        if (contentType == null) {
            throw new ApiException(HttpStatus.UNSUPPORTED_MEDIA_TYPE,
                    "仅支持预览 PNG、JPEG、GIF、WebP、BMP、AVIF 和 ICO 图片");
        }
        Path target = fileService.resolveInside(project.path(), relPath);
        if (!Files.isRegularFile(target)) {
            throw ApiException.notFound("文件不存在");
        }
        long size = Files.size(target);
        if (size > WorkspaceFileService.MAX_BINARY_PREVIEW_SIZE) {
            throw new ApiException(HttpStatus.PAYLOAD_TOO_LARGE, "图片超过 32 MB，无法预览");
        }
        return ResponseEntity.ok()
                .header(HttpHeaders.CONTENT_DISPOSITION, "inline")
                .header(HttpHeaders.CACHE_CONTROL, "no-store")
                .header("X-Content-Type-Options", "nosniff")
                .contentLength(size)
                .contentType(MediaType.parseMediaType(contentType))
                .body(new FileSystemResource(target));
    }

    private WorkspaceModels.Project requireOwnedProject(String auth, String projectId) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        return store.findProject(projectId)
                .filter(p -> user.username().equals(p.ownerId()))
                .orElseThrow(() -> ApiException.forbidden("工作区不存在或无权访问"));
    }
}
