package cn.nolaurence.proxy.agent;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
class SpaRoutingTest {

    @TempDir
    static Path webDistDir;

    @DynamicPropertySource
    static void registerWebDist(DynamicPropertyRegistry registry) throws IOException {
        Files.writeString(webDistDir.resolve("index.html"), "<!doctype html><html><body>CCA SPA</body></html>", StandardCharsets.UTF_8);
        Path assets = webDistDir.resolve("assets");
        Files.createDirectories(assets);
        Files.writeString(assets.resolve("app.js"), "console.log('ok');", StandardCharsets.UTF_8);
        registry.add("cca.web-dist-dir", () -> webDistDir.toAbsolutePath().toString());
    }

    @Autowired
    private TestRestTemplate restTemplate;

    @Test
    void rootSpaRoutesAssetsAndApi404WorkProperly() {
        ResponseEntity<String> root = restTemplate.getForEntity("/", String.class);
        assertThat(root.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(root.getBody()).contains("CCA SPA");

        ResponseEntity<String> login = restTemplate.getForEntity("/login", String.class);
        assertThat(login.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(login.getBody()).contains("CCA SPA");

        ResponseEntity<String> nested = restTemplate.getForEntity("/settings/general", String.class);
        assertThat(nested.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(nested.getBody()).contains("CCA SPA");

        ResponseEntity<String> asset = restTemplate.getForEntity("/assets/app.js", String.class);
        assertThat(asset.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(asset.getBody()).contains("console.log('ok')");

        ResponseEntity<String> api404 = restTemplate.getForEntity("/api/nonexistent", String.class);
        assertThat(api404.getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
        assertThat(api404.getBody()).contains("not found");
    }
}
