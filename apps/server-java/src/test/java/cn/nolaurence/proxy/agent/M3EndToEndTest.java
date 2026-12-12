package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.RuntimeResourceService;
import cn.nolaurence.proxy.agent.runtime.RuntimeStateSnapshotService;
import cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService;
import cn.nolaurence.proxy.agent.runtime.ThreadEventStoreService;
import cn.nolaurence.proxy.agent.runtime.ThreadShareService;
import cn.nolaurence.proxy.agent.runtime.dsh.DshEngineService;
import cn.nolaurence.proxy.agent.runtime.gateway.LlmGatewayService;
import cn.nolaurence.proxy.agent.runtime.plugins.PluginService;
import cn.nolaurence.proxy.agent.runtime.plugins.SkillService;
import cn.nolaurence.proxy.agent.workspace.WorkspaceProjectService;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;

import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest
@ActiveProfiles("test")
class M3EndToEndTest {

    @Autowired private WorkspaceProjectService workspaceProjectService;
    @Autowired private ThreadCoordinatorService coordinator;
    @Autowired private ThreadEventStoreService eventStore;
    @Autowired private ThreadShareService shareService;
    @Autowired private RuntimeStateSnapshotService snapshotService;
    @Autowired private DshEngineService dshEngine;
    @Autowired private RuntimeResourceService resourceService;
    @Autowired private LlmGatewayService llmGatewayService;
    @Autowired private SkillService skillService;
    @Autowired private PluginService pluginService;
    @Autowired private AppStoreService store;

    @Test
    void threadsSharesSnapshotsGatewaySkillsAndPluginsWork() throws Exception {
        WorkspaceModels.Project project = workspaceProjectService.createUserWorkspace("admin", "M3 Workspace");

        // 1. Thread create -> rename -> event append -> fork -> trajectory -> snapshot
        WorkspaceModels.ThreadMeta thread = coordinator.createThread("admin", project, "dsh", null, "standard", "auto");
        coordinator.renameThread(thread, "Java Backend Design");
        eventStore.appendEvent(thread.getId(), "user.message",
                new RuntimeModels.ChatMessage("m1", "user", "hello", "admin", null, null, false, "turn-1", System.currentTimeMillis()));

        Map<String, Object> snap = coordinator.buildSnapshot(thread.getId());
        assertThat(snap.get("kind")).isEqualTo("snapshot");
        assertThat((List<?>) snap.get("messages")).hasSize(1);

        RuntimeModels.DshTrajectoryPage page = dshEngine.readTrajectoryPage(thread.getId(), null, null, 50, null);
        assertThat(page.events()).extracting(RuntimeModels.DshTrajectoryEvent::type)
                .containsExactly("turn/start", "user/message");

        WorkspaceModels.ThreadMeta forked = coordinator.forkThread(thread, "admin");
        assertThat(forked.getTitle()).contains("（分叉）");
        assertThat(eventStore.readEvents(forked.getId())).hasSize(1);

        // 2. Thread share create -> inspect -> redeem -> revoke
        RuntimeModels.CreatedThreadShare createdShare = shareService.createShare(thread.getId(), "collaborate", "admin");
        assertThat(createdShare.active()).isTrue();
        WorkspaceModels.ThreadShareRecord redeemed = shareService.redeemShare(createdShare.token(), "bob");
        assertThat(redeemed.members()).containsKey("bob");
        assertThat(store.getThreadAccess("bob", thread)).isEqualTo("collaborate");
        shareService.revokeShare(thread.getId());
        assertThat(store.getThreadAccess("bob", thread)).isNull();

        // 3. ZIP runtime state snapshot round-trip
        Path srcDir = Files.createTempDirectory("cca-snap-src");
        Path dstDir = Files.createTempDirectory("cca-snap-dst");
        Files.writeString(srcDir.resolve("state.json"), "{\"ok\":true}", StandardCharsets.UTF_8);
        snapshotService.saveState(thread.getId(), "dsh", "native-99", project.path(), srcDir);
        var loadedState = snapshotService.readState(thread.getId());
        assertThat(loadedState).isNotNull();
        int unpacked = snapshotService.unpackDirectory(loadedState.getSnapshot(), dstDir);
        assertThat(unpacked).isEqualTo(1);
        assertThat(Files.readString(dstDir.resolve("state.json"))).isEqualTo("{\"ok\":true}");

        // 4. Local LLM gateway streaming proxy
        HttpServer mockUpstream = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        mockUpstream.createContext("/v1/chat/completions", ex -> {
            String auth = ex.getRequestHeaders().getFirst("Authorization");
            byte[] resp = ("{\"ok\":true,\"auth\":\"" + auth + "\"}").getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "application/json");
            ex.sendResponseHeaders(200, resp.length);
            try (OutputStream out = ex.getResponseBody()) {
                out.write(resp);
            }
        });
        mockUpstream.start();
        try {
            SettingsModels.ModelProviderConfig provider = new SettingsModels.ModelProviderConfig(
                    "p1", "Mock", "openai", "http://127.0.0.1:" + mockUpstream.getAddress().getPort(),
                    "sk-real-upstream", "completions", null, List.of()
            );
            try (LlmGatewayService.GatewayHandle gw = llmGatewayService.startGateway(provider)) {
                HttpRequest req = HttpRequest.newBuilder(URI.create(gw.baseUrl() + "/v1/chat/completions"))
                        .header("Authorization", "Bearer " + gw.token())
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString("{}"))
                        .build();
                HttpResponse<String> resp = HttpClient.newHttpClient().send(req, HttpResponse.BodyHandlers.ofString());
                assertThat(resp.statusCode()).isEqualTo(200);
                assertThat(resp.body()).contains("Bearer sk-real-upstream");
            }
        } finally {
            mockUpstream.stop(0);
        }

        // 5. Runtime resources + Skills + Plugins
        assertThat(resourceService.sample().cpuCores()).isGreaterThan(0);

        SettingsModels.SkillInfo savedSkill = skillService.saveSkill("demo-skill", "Demo description", "# Instructions");
        assertThat(savedSkill.name()).isEqualTo("demo-skill");
        assertThat(skillService.listSkills()).anyMatch(s -> "demo-skill".equals(s.name()));
        skillService.deleteSkill("demo-skill");

        assertThat(pluginService.listMarketplaces()).anyMatch(m -> "builtin".equals(m.id()));
        var mkt = pluginService.addMarketplace("https://example.com/plugins.json");
        pluginService.removeMarketplace(mkt.id());

        java.nio.file.Path tempPlugin = java.nio.file.Files.createTempDirectory("cca-windbg-plugin-");
        java.nio.file.Files.writeString(
                tempPlugin.resolve("plugin.json"),
                "{\"name\":\"windbg\",\"version\":\"1.0.0\",\"description\":\"WinDbg skills\"}"
        );
        java.nio.file.Path pluginSkillDir = tempPlugin.resolve("skills").resolve("windbg-analyze");
        java.nio.file.Files.createDirectories(pluginSkillDir);
        java.nio.file.Files.writeString(
                pluginSkillDir.resolve("SKILL.md"),
                "---\nname: windbg-analyze\ndescription: Crash dump analysis\n---\n\n# WinDbg Analyze"
        );
        pluginService.installPlugin(tempPlugin.toString(), null);
        assertThat(skillService.listSkills())
                .anyMatch(s -> "windbg-analyze".equals(s.name()) && "windbg".equals(s.plugin()) && !s.builtin());
        pluginService.setPluginEnabled("windbg", false);
        assertThat(skillService.listSkills()).noneMatch(s -> "windbg-analyze".equals(s.name()));
        pluginService.uninstallPlugin("windbg");

        // Cleanup
        coordinator.deleteThreadCompletely(forked.getId());
        coordinator.deleteThreadCompletely(thread.getId());
        store.removeProject(project.id());
    }
}
