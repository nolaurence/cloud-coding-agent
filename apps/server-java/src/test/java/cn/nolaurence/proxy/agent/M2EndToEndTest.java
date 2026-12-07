package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.git.GitWorkspaceService;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.FileGitModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.terminal.TerminalManagerService;
import cn.nolaurence.proxy.agent.workspace.WorkspaceFileService;
import cn.nolaurence.proxy.agent.workspace.WorkspaceProjectService;
import com.fasterxml.jackson.databind.JsonNode;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.*;
import org.springframework.test.context.ActiveProfiles;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
class M2EndToEndTest {

    @Autowired private TestRestTemplate restTemplate;
    @Autowired private WorkspaceProjectService workspaceProjectService;
    @Autowired private WorkspaceFileService workspaceFileService;
    @Autowired private GitWorkspaceService gitWorkspaceService;
    @Autowired private TerminalManagerService terminalManagerService;
    @Autowired private AppStoreService store;

    @Test
    void filesUploadsGitAndPtyWorkEndToEnd() throws Exception {
        // 1. Login as admin
        ResponseEntity<JsonNode> login = restTemplate.postForEntity(
                "/api/auth/login",
                Map.of("username", "admin", "password", "admin123"),
                JsonNode.class
        );
        String token = login.getBody().path("token").asText();

        // 2. Create workspace & write/read/optimistic-lock/delete files
        WorkspaceModels.Project project = workspaceProjectService.createUserWorkspace("admin", "M2 Demo");
        Path root = Path.of(project.path());
        Files.writeString(root.resolve("hello.txt"), "initial", StandardCharsets.UTF_8);

        FileGitModels.ProjectFileContent read = workspaceFileService.readProjectFile(project.path(), "hello.txt");
        assertThat(read.content()).isEqualTo("initial");

        FileGitModels.ProjectFileWriteResult written = workspaceFileService.writeProjectFile(
                project.path(), "hello.txt", "updated", read.version()
        );
        assertThat(written.version()).isNotEqualTo(read.version());

        // Stale version rejected
        assertThatThrownBy(() -> workspaceFileService.writeProjectFile(
                project.path(), "hello.txt", "conflict", read.version()
        )).hasMessageContaining("已被其他修改更新");

        assertThat(workspaceFileService.searchFiles(project.path(), "hello")).containsExactly("hello.txt");

        // 3. Download project file over REST
        HttpHeaders authHeaders = new HttpHeaders();
        authHeaders.setBearerAuth(token);
        ResponseEntity<byte[]> dl = restTemplate.exchange(
                "/api/projects/{id}/files/download?path=hello.txt",
                HttpMethod.GET,
                new HttpEntity<>(authHeaders),
                byte[].class,
                project.id()
        );
        assertThat(dl.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(new String(dl.getBody(), StandardCharsets.UTF_8)).isEqualTo("updated");

        // 4. Upload file & delete unreferenced file via REST
        HttpHeaders uploadHeaders = new HttpHeaders();
        uploadHeaders.setBearerAuth(token);
        uploadHeaders.setContentType(MediaType.APPLICATION_OCTET_STREAM);
        uploadHeaders.set("X-File-Name", "notes.txt");
        ResponseEntity<JsonNode> uploaded = restTemplate.exchange(
                "/api/uploads/files",
                HttpMethod.POST,
                new HttpEntity<>("hello upload".getBytes(StandardCharsets.UTF_8), uploadHeaders),
                JsonNode.class
        );
        assertThat(uploaded.getStatusCode()).isEqualTo(HttpStatus.OK);
        String fileId = uploaded.getBody().path("id").asText();
        assertThat(fileId).endsWith(".txt");

        ResponseEntity<Void> delUpload = restTemplate.exchange(
                "/api/uploads/files/{id}",
                HttpMethod.DELETE,
                new HttpEntity<>(authHeaders),
                Void.class,
                fileId
        );
        assertThat(delUpload.getStatusCode()).isEqualTo(HttpStatus.NO_CONTENT);

        // 5. Real Git workflow: init -> status -> stage -> commit -> log -> diff
        Process initProc = new ProcessBuilder("git", "init").directory(root.toFile()).start();
        assertThat(initProc.waitFor(10, TimeUnit.SECONDS)).isTrue();
        assertThat(initProc.exitValue()).isZero();

        FileGitModels.GitWorkspaceStatus st1 = gitWorkspaceService.status(root);
        assertThat(st1.files()).anyMatch(f -> "hello.txt".equals(f.path()));

        FileGitModels.GitWorkspaceStatus st2 = gitWorkspaceService.stageFiles(
                root, List.of("hello.txt"), st1.head(), st1.indexTree()
        );
        FileGitModels.GitCommitMessageResult generatedMsg = gitWorkspaceService.generateHeuristicCommitMessage(
                root, st2.head(), st2.indexTree()
        );
        assertThat(generatedMsg.message()).contains("hello.txt");

        FileGitModels.GitCommitResult commitRes = gitWorkspaceService.commit(
                root, "feat: add hello", false, st2.head(), st2.indexTree()
        );
        assertThat(commitRes.hash()).hasSize(40);
        assertThat(gitWorkspaceService.log(root, 10, null).commits()).hasSize(1);
        assertThat(gitWorkspaceService.commitDiff(root, commitRes.hash()).patch()).contains("updated");

        // 6. Real Pty4J terminal open + write + output + close
        CountDownLatch outputLatch = new CountDownLatch(1);
        StringBuilder captured = new StringBuilder();
        terminalManagerService.addEventListener((owner, ev) -> {
            if ("admin".equals(owner) && "output".equals(ev.get("kind"))) {
                captured.append(ev.get("data"));
                if (captured.toString().contains("CCA_PTY_OK")) {
                    outputLatch.countDown();
                }
            }
        });
        FileGitModels.TerminalSnapshot snap = terminalManagerService.open("admin", "t-pty", "term-1", project.path(), 80, 24);
        assertThat(snap.running()).isTrue();
        terminalManagerService.write("admin", "term-1", "echo CCA_PTY_OK\r\n");
        assertThat(outputLatch.await(10, TimeUnit.SECONDS)).isTrue();
        terminalManagerService.close("admin", "term-1");

        // Cleanup
        store.removeProject(project.id());
    }
}
