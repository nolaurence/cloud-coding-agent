package cn.nolaurence.proxy.agent.git;

import cn.nolaurence.proxy.agent.config.CcaProperties;
import cn.nolaurence.proxy.agent.protocol.model.FileGitModels;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Service;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 对应 apps/server/src/gitBindings.ts，兼容 v1 AES-256-GCM 加密的 GitHub/Gitee PAT 绑定存储。
 */
@Service
public class GitBindingService {

    private static final SecureRandom RANDOM = new SecureRandom();
    private static final TypeReference<Map<String, Map<String, StoredBinding>>> STORAGE_TYPE = new TypeReference<>() {};

    private final CcaProperties properties;
    private final ObjectMapper objectMapper;
    private final HttpClient httpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();

    public record GitCredential(String username, String token) {
    }

    public record StoredBinding(
            String provider,
            String username,
            String avatarUrl,
            String profileUrl,
            long connectedAt,
            String encryptedToken
    ) {
        public FileGitModels.GitBinding toPublic() {
            return new FileGitModels.GitBinding(provider, username, avatarUrl, profileUrl, connectedAt);
        }
    }

    public GitBindingService(CcaProperties properties, ObjectMapper objectMapper) {
        this.properties = properties;
        this.objectMapper = objectMapper;
    }

    public synchronized List<FileGitModels.GitBinding> listBindings(String ownerId) {
        Map<String, StoredBinding> userMap = loadAll().get(ownerId);
        if (userMap == null) {
            return List.of();
        }
        List<FileGitModels.GitBinding> out = new ArrayList<>();
        for (StoredBinding binding : userMap.values()) {
            if (binding != null) {
                out.add(binding.toPublic());
            }
        }
        return out;
    }

    public synchronized GitCredential getCredential(String ownerId, String provider) {
        assertProvider(provider);
        Map<String, StoredBinding> userMap = loadAll().get(ownerId);
        if (userMap == null || !userMap.containsKey(provider)) {
            return null;
        }
        StoredBinding stored = userMap.get(provider);
        return new GitCredential(stored.username(), decrypt(stored.encryptedToken(), ownerId, provider));
    }

    public synchronized FileGitModels.GitBinding bindProvider(String ownerId, String provider, String token) {
        assertProvider(provider);
        String trimmed = token == null ? "" : token.trim();
        if (trimmed.isEmpty() || trimmed.length() > 512) {
            throw new IllegalArgumentException("访问令牌无效");
        }
        String endpoint = "github".equals(provider)
                ? "https://api.github.com/user"
                : "https://gitee.com/api/v5/user";
        String authHeader = "github".equals(provider) ? "Bearer " + trimmed : "token " + trimmed;
        String accept = "github".equals(provider) ? "application/vnd.github+json" : "application/json";

        HttpRequest request = HttpRequest.newBuilder(URI.create(endpoint))
                .timeout(Duration.ofSeconds(10))
                .header("Authorization", authHeader)
                .header("Accept", accept)
                .header("User-Agent", "cloud-coding-agent")
                .GET()
                .build();
        try {
            HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            if (response.statusCode() < 200 || response.statusCode() >= 300) {
                throw new IllegalArgumentException(("github".equals(provider) ? "GitHub" : "Gitee")
                        + " 令牌验证失败 (" + response.statusCode() + ")");
            }
            JsonNode profile = objectMapper.readTree(response.body());
            String username = profile.path("login").asText("");
            if (username.isEmpty()) {
                username = profile.path("name").asText("");
            }
            if (username.isEmpty()) {
                throw new IllegalArgumentException("平台未返回用户信息");
            }
            String avatarUrl = profile.has("avatar_url") && profile.get("avatar_url").isTextual()
                    ? profile.get("avatar_url").asText() : null;
            String profileUrl = profile.has("html_url") && profile.get("html_url").isTextual()
                    ? profile.get("html_url").asText()
                    : ("github".equals(provider) ? "https://github.com/" + username : "https://gitee.com/" + username);

            StoredBinding stored = new StoredBinding(
                    provider,
                    username,
                    avatarUrl,
                    profileUrl,
                    System.currentTimeMillis(),
                    encrypt(trimmed, ownerId, provider)
            );
            Map<String, Map<String, StoredBinding>> all = loadAll();
            all.computeIfAbsent(ownerId, k -> new LinkedHashMap<>()).put(provider, stored);
            saveAll(all);
            return stored.toPublic();
        } catch (IllegalArgumentException ex) {
            throw ex;
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("验证令牌中断");
        } catch (IOException ex) {
            throw new IllegalStateException("验证令牌网络异常: " + ex.getMessage());
        }
    }

    public synchronized void unbindProvider(String ownerId, String provider) {
        assertProvider(provider);
        Map<String, Map<String, StoredBinding>> all = loadAll();
        Map<String, StoredBinding> userMap = all.get(ownerId);
        if (userMap == null || !userMap.containsKey(provider)) {
            return;
        }
        userMap.remove(provider);
        if (userMap.isEmpty()) {
            all.remove(ownerId);
        }
        saveAll(all);
    }

    private Path bindingsFile() {
        return properties.dataDirPath().resolve("git-bindings.json");
    }

    private Map<String, Map<String, StoredBinding>> loadAll() {
        Path file = bindingsFile();
        if (!Files.isRegularFile(file)) {
            return new LinkedHashMap<>();
        }
        try {
            Map<String, Map<String, StoredBinding>> loaded = objectMapper.readValue(Files.readString(file), STORAGE_TYPE);
            return loaded != null ? new LinkedHashMap<>(loaded) : new LinkedHashMap<>();
        } catch (Exception ignored) {
            return new LinkedHashMap<>();
        }
    }

    private void saveAll(Map<String, Map<String, StoredBinding>> all) {
        Path file = bindingsFile();
        Path tmp = file.resolveSibling(file.getFileName() + ".tmp");
        try {
            Files.writeString(tmp, objectMapper.writerWithDefaultPrettyPrinter().writeValueAsString(all), StandardCharsets.UTF_8);
            Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException ex) {
            throw new IllegalStateException("保存 Git 绑定失败: " + ex.getMessage(), ex);
        }
    }

    private byte[] deriveKey() {
        try {
            byte[] secretFileBytes = Files.readAllBytes(properties.secretKeyFile());
            return MessageDigest.getInstance("SHA-256").digest(secretFileBytes);
        } catch (Exception ex) {
            throw new IllegalStateException("读取加密密钥失败", ex);
        }
    }

    private String encrypt(String token, String ownerId, String provider) {
        try {
            byte[] key = deriveKey();
            byte[] iv = new byte[12];
            RANDOM.nextBytes(iv);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
            cipher.updateAAD((ownerId + "\0" + provider).getBytes(StandardCharsets.UTF_8));
            byte[] cipherAndTag = cipher.doFinal(token.getBytes(StandardCharsets.UTF_8));
            int cipherLen = cipherAndTag.length - 16;
            byte[] combined = new byte[12 + 16 + cipherLen];
            System.arraycopy(iv, 0, combined, 0, 12);
            System.arraycopy(cipherAndTag, cipherLen, combined, 12, 16);
            System.arraycopy(cipherAndTag, 0, combined, 28, cipherLen);
            return "v1." + Base64.getUrlEncoder().withoutPadding().encodeToString(combined);
        } catch (Exception ex) {
            throw new IllegalStateException("加密 Git 凭据失败", ex);
        }
    }

    private String decrypt(String value, String ownerId, String provider) {
        boolean versioned = value != null && value.startsWith("v1.");
        byte[] payload = Base64.getUrlDecoder().decode(versioned ? value.substring(3) : (value == null ? "" : value));
        if (payload.length < 29) {
            throw new IllegalArgumentException("绑定凭据已损坏,请重新绑定账号");
        }
        try {
            byte[] key = deriveKey();
            byte[] iv = new byte[12];
            byte[] tag = new byte[16];
            byte[] ciphertext = new byte[payload.length - 28];
            System.arraycopy(payload, 0, iv, 0, 12);
            System.arraycopy(payload, 12, tag, 0, 16);
            System.arraycopy(payload, 28, ciphertext, 0, ciphertext.length);

            byte[] cipherPlusTag = new byte[ciphertext.length + 16];
            System.arraycopy(ciphertext, 0, cipherPlusTag, 0, ciphertext.length);
            System.arraycopy(tag, 0, cipherPlusTag, ciphertext.length, 16);

            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
            if (versioned) {
                cipher.updateAAD((ownerId + "\0" + provider).getBytes(StandardCharsets.UTF_8));
            }
            return new String(cipher.doFinal(cipherPlusTag), StandardCharsets.UTF_8);
        } catch (Exception ex) {
            throw new IllegalArgumentException("绑定凭据已损坏,请重新绑定账号");
        }
    }

    private static void assertProvider(String provider) {
        if (!"github".equals(provider) && !"gitee".equals(provider)) {
            throw new IllegalArgumentException("不支持的代码托管平台");
        }
    }
}
