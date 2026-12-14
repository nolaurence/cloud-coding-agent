package cn.nolaurence.proxy.agent.workspace;

import cn.nolaurence.proxy.agent.config.ApiException;
import cn.nolaurence.proxy.agent.config.CcaProperties;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class UploadServiceTest {

    @Test
    void materializesLongChineseFileNamesWithinLinuxFilenameByteLimit(@TempDir Path tempDir) throws Exception {
        CcaProperties props = new CcaProperties();
        props.setDataDir(tempDir.resolve("data").toString());
        props.setWorkspaceRoot(tempDir.resolve("workspaces").toString());
        props.initDirectories();

        UploadService uploadService = new UploadService(props);
        String longDisplayName = "资产经营部工作人员(信息化管理岗位)".repeat(12) + ".docx";
        byte[] content = "招聘公告正文".getBytes(StandardCharsets.UTF_8);

        UploadService.StoredAttachment stored = uploadService.storeFile("alice", content, longDisplayName);
        assertThat(stored.id()).endsWith(".docx");
        assertThat(stored.displayName()).endsWith(".docx");

        Path workspace = tempDir.resolve("workspaces").resolve("proj-1");
        Path materialized = uploadService.materializeFileIntoWorkspace("alice", workspace.toString(), stored.id(), stored.displayName());

        assertThat(Files.isRegularFile(materialized)).isTrue();
        assertThat(Files.readAllBytes(materialized)).isEqualTo(content);
        String fileName = materialized.getFileName().toString();
        assertThat(fileName).endsWith(".docx");
        assertThat(fileName.getBytes(StandardCharsets.UTF_8).length).isLessThanOrEqualTo(120);

        String ref = UploadService.attachmentReferenceText(stored.displayName(), materialized.toString());
        assertThat(ref).startsWith("\n<attachment>").endsWith("</attachment>");
        assertThat(ref).contains("\"displayName\":").contains("\"path\":");
    }

    @Test
    void rejectsImagesSentToFileUploadEndpoint(@TempDir Path tempDir) throws Exception {
        CcaProperties props = new CcaProperties();
        props.setDataDir(tempDir.resolve("data").toString());
        props.setWorkspaceRoot(tempDir.resolve("workspaces").toString());
        props.initDirectories();

        UploadService uploadService = new UploadService(props);
        byte[] pngHeader = new byte[]{(byte) 0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00};

        assertThatThrownBy(() -> uploadService.storeFile("alice", pngHeader, "1000023456"))
                .isInstanceOf(ApiException.class)
                .hasMessageContaining("图片上传接口");
    }

    @Test
    void fallsBackToAsciiFileIdWhenPathResolveThrowsInvalidPathException(@TempDir Path tempDir) {
        Path fallback = UploadService.resolveWorkspaceTarget(tempDir, "bad\u0000name.xlsx", "123e4567-e89b-12d3-a456-426614174000.xlsx");
        assertThat(fallback.getFileName().toString()).isEqualTo("123e4567-e89b-12d3-a456-426614174000.xlsx");
    }
}
