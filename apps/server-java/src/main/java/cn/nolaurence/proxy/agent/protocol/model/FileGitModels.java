package cn.nolaurence.proxy.agent.protocol.model;

import com.fasterxml.jackson.annotation.JsonInclude;

import java.util.List;

/**
 * M2 文件、Office 文档预览、Git 与终端协议模型。
 */
public final class FileGitModels {

    private FileGitModels() {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ProjectFileEntry(String path, String kind) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ProjectDirectoryEntry(String name, String path, String kind, Long size, long modifiedAt) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ProjectDirectoryListing(String path, List<ProjectDirectoryEntry> entries) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ProjectFileContent(String path, String content, long size, long modifiedAt, String version) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ProjectFileWriteResult(String path, long size, long modifiedAt, String version) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WordDocumentPreview(String kind, String path, List<String> paragraphs) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record SpreadsheetSheet(String name, List<List<String>> rows) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record SpreadsheetDocumentPreview(String kind, String path, List<SpreadsheetSheet> sheets) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PresentationSlide(int index, List<String> text) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PresentationDocumentPreview(String kind, String path, List<PresentationSlide> slides) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record GitDiffResult(
            String patch,
            int files,
            int additions,
            int deletions,
            boolean truncated,
            String branch,
            int untracked,
            List<String> untrackedFiles
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record GitCommitResult(String hash, String summary) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record GitFileChange(String path, String oldPath, String staged, String unstaged) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record GitWorkspaceStatus(
            String head,
            String indexTree,
            String branch,
            boolean detached,
            String upstream,
            int ahead,
            int behind,
            List<GitFileChange> files
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record GitLogCommit(
            String hash,
            String shortHash,
            List<String> parents,
            String author,
            String email,
            long date,
            String subject,
            List<String> refs
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record GitLogResult(List<GitLogCommit> commits, boolean hasMore) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record GitFileDiffResult(String path, boolean staged, String patch, boolean truncated) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record GitCommitDiffResult(String hash, String patch, boolean truncated) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record GitCommitMessageResult(String message, boolean truncated) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record GitBinding(
            String provider,
            String username,
            String avatarUrl,
            String profileUrl,
            long connectedAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record TerminalSnapshot(
            String terminalId,
            String cwd,
            String history,
            boolean running,
            int cols,
            int rows
    ) {
    }
}
