package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.git.AuthenticatedGitService;
import cn.nolaurence.proxy.agent.git.GitBindingService;
import cn.nolaurence.proxy.agent.workspace.WorkspaceFileService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class AuthenticatedGitServiceTest {

    private final ObjectMapper objectMapper = new ObjectMapper();
    private final WorkspaceFileService workspaceFileService = new WorkspaceFileService();

    @Test
    void normalizesHttpsSshAndShorthandRemotes() {
        var scp = AuthenticatedGitService.normalizeGitRemote("git@GitHub.com:acme/widgets.git", null);
        assertThat(scp.provider()).isEqualTo("github");
        assertThat(scp.url()).isEqualTo("https://github.com/acme/widgets.git");
        assertThat(scp.authScope()).isEqualTo("https://github.com/");

        var ssh = AuthenticatedGitService.normalizeGitRemote("ssh://git@gitee.com/team/widgets", null);
        assertThat(ssh.provider()).isEqualTo("gitee");
        assertThat(ssh.url()).isEqualTo("https://gitee.com/team/widgets.git");
        assertThat(ssh.authScope()).isEqualTo("https://gitee.com/");

        var shorthand = AuthenticatedGitService.normalizeGitRemote("acme/widgets", "github");
        assertThat(shorthand.url()).isEqualTo("https://github.com/acme/widgets.git");

        assertThatThrownBy(() -> AuthenticatedGitService.normalizeGitRemote("https://github.com.evil.test/a/b", null))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("仅支持");
        assertThatThrownBy(() -> AuthenticatedGitService.normalizeGitRemote("https://ghp_secret@github.com/a/b", null))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("不能包含凭据");
    }

    @Test
    void buildsEnvClearingStaleHeadersAndHidingRawToken() {
        String token = "ghp_super_secret_token_123";
        var remote = AuthenticatedGitService.normalizeGitRemote("git@github.com:acme/widgets.git", null);
        Map<String, String> env = AuthenticatedGitService.buildAuthenticatedGitEnv(
                remote,
                new GitBindingService.GitCredential("octocat", token)
        );

        assertThat(env.get("GIT_CONFIG_COUNT")).isEqualTo("4");
        assertThat(env.get("GIT_CONFIG_KEY_0")).isEqualTo("http.https://github.com/.extraHeader");
        assertThat(env.get("GIT_CONFIG_VALUE_0")).isEmpty();
        assertThat(env.get("GIT_CONFIG_KEY_1")).isEqualTo("http.https://github.com/.extraHeader");
        assertThat(env.get("GIT_CONFIG_VALUE_1")).startsWith("Authorization: Basic ");
        assertThat(env.get("GIT_CONFIG_KEY_2")).isEqualTo("credential.helper");
        assertThat(env.get("GIT_CONFIG_VALUE_2")).isEmpty();
        assertThat(env.get("GIT_CONFIG_KEY_3")).isEqualTo("core.askPass");
        assertThat(env.get("GIT_CONFIG_VALUE_3")).isEmpty();
        assertThat(env.toString()).doesNotContain(token);
    }

    @Test
    void pushRewritesSshRemoteAutoSetsUpstreamAndRedactsSecretsOnFailure(@TempDir Path repoDir) throws Exception {
        Files.createDirectory(repoDir.resolve(".git"));
        AuthenticatedGitService service = new AuthenticatedGitService(null, workspaceFileService, objectMapper);

        String token = "ghp_push_secret_987";
        String encoded = Base64.getEncoder().encodeToString(("alice:" + token).getBytes(StandardCharsets.UTF_8));
        List<List<String>> recordedArgs = new ArrayList<>();
        List<Map<String, String>> recordedEnvs = new ArrayList<>();

        AuthenticatedGitService.GitRunner runner = (args, cwd, extraEnv) -> {
            recordedArgs.add(List.copyOf(args));
            recordedEnvs.add(extraEnv);
            if (args.size() >= 2 && "remote".equals(args.get(0)) && "get-url".equals(args.get(1))) {
                return new AuthenticatedGitService.GitRunResult(0, "git@github.com:acme/widgets.git\n", "");
            }
            if (!args.isEmpty() && "rev-parse".equals(args.get(0))) {
                return new AuthenticatedGitService.GitRunResult(128, "", "fatal: no upstream configured");
            }
            if (!args.isEmpty() && "branch".equals(args.get(0))) {
                return new AuthenticatedGitService.GitRunResult(0, "feat/pat-fix\n", "");
            }
            return new AuthenticatedGitService.GitRunResult(1, "", "remote rejected " + token + " " + encoded);
        };

        assertThatThrownBy(() -> service.runAuthenticatedGit(
                "alice",
                repoDir,
                new AuthenticatedGitService.AuthenticatedGitArgs(
                        "push", null, null, null, null, null, null, null, null, null, null, null, null, null
                ),
                runner,
                (ownerId, provider) -> {
                    assertThat(ownerId).isEqualTo("alice");
                    assertThat(provider).isEqualTo("github");
                    return new GitBindingService.GitCredential("alice", token);
                }
        ))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("git push 失败")
                .hasMessageNotContaining(token)
                .hasMessageNotContaining(encoded);

        List<String> pushCall = recordedArgs.get(recordedArgs.size() - 1);
        assertThat(pushCall).containsExactly(
                "-c",
                "url.https://github.com/acme/widgets.git.insteadOf=git@github.com:acme/widgets.git",
                "push",
                "--set-upstream",
                "--no-verify",
                "origin",
                "feat/pat-fix"
        );
        Map<String, String> pushEnv = recordedEnvs.get(recordedEnvs.size() - 1);
        assertThat(pushEnv).isNotNull();
        assertThat(pushEnv.get("GIT_CONFIG_VALUE_1")).isEqualTo("Authorization: Basic " + encoded);
    }

    @Test
    void pushReportsClearErrorWhenGithubNotBound(@TempDir Path repoDir) throws Exception {
        Files.createDirectory(repoDir.resolve(".git"));
        AuthenticatedGitService service = new AuthenticatedGitService(null, workspaceFileService, objectMapper);

        AuthenticatedGitService.GitRunner runner = (args, cwd, extraEnv) -> {
            if (args.size() >= 2 && "remote".equals(args.get(0))) {
                return new AuthenticatedGitService.GitRunResult(0, "https://github.com/acme/widgets.git\n", "");
            }
            return new AuthenticatedGitService.GitRunResult(0, "origin/main\n", "");
        };

        assertThatThrownBy(() -> service.runAuthenticatedGit(
                "alice",
                repoDir,
                new AuthenticatedGitService.AuthenticatedGitArgs(
                        "push", null, null, null, null, null, "main", null, null, null, null, null, null, null
                ),
                runner,
                (ownerId, provider) -> null
        ))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("尚未绑定 GitHub");
    }

    @Test
    void localMcpServerExposesAuthenticatedGitToolAndCommits(@TempDir Path repoDir) throws Exception {
        Process init = new ProcessBuilder("git", "init", "-b", "main").directory(repoDir.toFile()).start();
        assertThat(init.waitFor()).isEqualTo(0);
        Files.writeString(repoDir.resolve("hello.txt"), "hi\n", StandardCharsets.UTF_8);

        AuthenticatedGitService service = new AuthenticatedGitService(null, workspaceFileService, objectMapper);
        HttpClient http = HttpClient.newHttpClient();

        try (AuthenticatedGitService.McpServerHandle mcp = service.startAuthenticatedGitMcpServer("t-git-1", "alice", repoDir)) {
            HttpResponse<String> unauth = http.send(
                    HttpRequest.newBuilder(URI.create(mcp.url()))
                            .header("Content-Type", "application/json")
                            .POST(HttpRequest.BodyPublishers.ofString("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}"))
                            .build(),
                    HttpResponse.BodyHandlers.ofString()
            );
            assertThat(unauth.statusCode()).isEqualTo(401);

            HttpResponse<String> listResp = http.send(
                    HttpRequest.newBuilder(URI.create(mcp.url()))
                            .header("Authorization", "Bearer " + mcp.token())
                            .header("Content-Type", "application/json")
                            .POST(HttpRequest.BodyPublishers.ofString("{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}"))
                            .build(),
                    HttpResponse.BodyHandlers.ofString()
            );
            assertThat(listResp.statusCode()).isEqualTo(200);
            JsonNode listJson = objectMapper.readTree(listResp.body());
            assertThat(listJson.path("result").path("tools").get(0).path("name").asText())
                    .isEqualTo(AuthenticatedGitService.AUTHENTICATED_GIT_TOOL_NAME);

            String callPayload = """
                    {
                      "jsonrpc": "2.0",
                      "id": 3,
                      "method": "tools/call",
                      "params": {
                        "name": "authenticated_git",
                        "arguments": {
                          "action": "commit",
                          "message": "test: commit via cca_git mcp"
                        }
                      }
                    }
                    """;
            HttpResponse<String> callResp = http.send(
                    HttpRequest.newBuilder(URI.create(mcp.url()))
                            .header("Authorization", "Bearer " + mcp.token())
                            .header("Content-Type", "application/json")
                            .POST(HttpRequest.BodyPublishers.ofString(callPayload))
                            .build(),
                    HttpResponse.BodyHandlers.ofString()
            );
            assertThat(callResp.statusCode()).isEqualTo(200);
            JsonNode callJson = objectMapper.readTree(callResp.body());
            assertThat(callJson.path("result").path("isError").asBoolean()).isFalse();
            assertThat(callJson.path("result").path("content").get(0).path("text").asText())
                    .contains("test: commit via cca_git mcp");

            // Malformed JSON must return HTTP 400 rather than 500
            HttpResponse<String> badJson = http.send(
                    HttpRequest.newBuilder(URI.create(mcp.url()))
                            .header("Authorization", "Bearer " + mcp.token())
                            .header("Content-Type", "application/json")
                            .POST(HttpRequest.BodyPublishers.ofString("{invalid-json"))
                            .build(),
                    HttpResponse.BodyHandlers.ofString()
            );
            assertThat(badJson.statusCode()).isEqualTo(400);
        }
    }

    @Test
    void pushRedactsPatAndEncodedCredentialsFromSuccessOutput(@TempDir Path repoDir) throws Exception {
        Files.createDirectory(repoDir.resolve(".git"));
        AuthenticatedGitService service = new AuthenticatedGitService(null, workspaceFileService, objectMapper);
        String token = "ghp_success_echo_token_789";
        String encoded = Base64.getEncoder().encodeToString(("alice:" + token).getBytes(StandardCharsets.UTF_8));

        AuthenticatedGitService.GitRunner runner = (args, cwd, extraEnv) -> {
            if (args.size() >= 2 && "remote".equals(args.get(0))) {
                return new AuthenticatedGitService.GitRunResult(0, "https://github.com/acme/widgets.git\n", "");
            }
            return new AuthenticatedGitService.GitRunResult(0, "pushed ok auth=" + encoded, "debug " + token);
        };

        String out = service.runAuthenticatedGit(
                "alice",
                repoDir,
                new AuthenticatedGitService.AuthenticatedGitArgs(
                        "push", null, null, null, null, null, "main", null, null, null, null, null, null, null
                ),
                runner,
                (ownerId, provider) -> new GitBindingService.GitCredential("alice", token)
        );
        assertThat(out).doesNotContain(token);
        assertThat(out).doesNotContain(encoded);
        assertThat(out).contains("[已隐藏]");
    }
}
