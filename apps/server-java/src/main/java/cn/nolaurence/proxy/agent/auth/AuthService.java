package cn.nolaurence.proxy.agent.auth;

import cn.nolaurence.proxy.agent.config.ApiException;
import cn.nolaurence.proxy.agent.config.CcaProperties;
import cn.nolaurence.proxy.agent.persistence.entity.RegistrationSettingsEntity;
import cn.nolaurence.proxy.agent.persistence.entity.UserEntity;
import cn.nolaurence.proxy.agent.persistence.mapper.RegistrationSettingsMapper;
import cn.nolaurence.proxy.agent.persistence.mapper.UserMapper;
import cn.nolaurence.proxy.agent.protocol.model.AuthModels;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import org.bouncycastle.crypto.generators.SCrypt;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.regex.Pattern;

/**
 * 认证、用户角色与邀请码管理服务，与原 apps/server/src/auth.ts 保持密码哈希与 Token 字节级兼容。
 */
@Service
public class AuthService {

    private static final Logger log = LoggerFactory.getLogger(AuthService.class);
    private static final long TOKEN_TTL_MS = 30L * 24 * 60 * 60 * 1000;
    private static final int REGISTRATION_SETTINGS_ID = 1;
    private static final int SCRYPT_N = 16384;
    private static final int SCRYPT_R = 8;
    private static final int SCRYPT_P = 1;
    private static final int SCRYPT_KEY_LEN = 64;
    private static final Pattern USERNAME_PATTERN = Pattern.compile("^[\\w.-]{3,32}$");
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final HexFormat HEX = HexFormat.of();

    private final UserMapper userMapper;
    private final RegistrationSettingsMapper registrationSettingsMapper;
    private final CcaProperties properties;
    private final ObjectMapper objectMapper;

    private final List<UserEntity> users = new CopyOnWriteArrayList<>();
    private volatile AuthModels.RegistrationSettingsJson registrationSettings =
            new AuthModels.RegistrationSettingsJson(false, List.of());
    private volatile String bootstrapAdminUsername = "admin";
    private volatile byte[] secretKey;

    public AuthService(
            UserMapper userMapper,
            RegistrationSettingsMapper registrationSettingsMapper,
            CcaProperties properties,
            ObjectMapper objectMapper
    ) {
        this.userMapper = userMapper;
        this.registrationSettingsMapper = registrationSettingsMapper;
        this.properties = properties;
        this.objectMapper = objectMapper;
    }

    @PostConstruct
    public synchronized void init() throws IOException {
        this.secretKey = loadOrGenerateSecret();

        users.clear();
        users.addAll(userMapper.selectAll());

        RegistrationSettingsEntity regRow = registrationSettingsMapper.selectById(REGISTRATION_SETTINGS_ID);
        if (regRow != null && regRow.getData() != null) {
            this.registrationSettings = regRow.getData();
        } else {
            this.registrationSettings = new AuthModels.RegistrationSettingsJson(false, new ArrayList<>());
            registrationSettingsMapper.upsert(new RegistrationSettingsEntity(REGISTRATION_SETTINGS_ID, this.registrationSettings));
        }

        if (properties.isRegistrationInviteRequired() && !this.registrationSettings.isInviteRequired()) {
            this.registrationSettings.setInviteRequired(true);
            registrationSettingsMapper.upsert(new RegistrationSettingsEntity(REGISTRATION_SETTINGS_ID, this.registrationSettings));
        }

        String configuredAdmin = properties.getAdminUsername() != null && !properties.getAdminUsername().isBlank()
                ? properties.getAdminUsername().trim()
                : "admin";
        String adminPassword = properties.getAdminPassword() != null && !properties.getAdminPassword().isEmpty()
                ? properties.getAdminPassword()
                : "admin123";

        UserEntity existing = findUser(configuredAdmin);
        this.bootstrapAdminUsername = existing != null ? existing.getUsername() : configuredAdmin;
        if (existing == null) {
            String salt = randomHex(16);
            UserEntity admin = new UserEntity(
                    configuredAdmin,
                    "admin",
                    hashPassword(adminPassword, salt),
                    salt,
                    System.currentTimeMillis()
            );
            userMapper.upsert(admin);
            users.add(admin);
            log.info("[cca] admin account created: {}", configuredAdmin);
        } else if (!"admin".equals(existing.getRole())) {
            existing.setRole("admin");
            userMapper.upsert(existing);
        }

        if (properties.getAdminPasswordConfigured() == null || properties.getAdminPasswordConfigured().isEmpty()) {
            log.warn("[cca] ADMIN_PASSWORD 未设置,管理员使用默认密码 admin123,请尽快通过环境变量修改");
        }
    }

    public String getBootstrapAdminUsername() {
        return bootstrapAdminUsername;
    }

    public AuthModels.AuthUser authenticateHeader(String authorizationHeader) {
        if (authorizationHeader == null || !authorizationHeader.startsWith("Bearer ")) {
            return null;
        }
        AuthModels.TokenPayload payload = verifyToken(authorizationHeader.substring(7));
        return payload == null ? null : new AuthModels.AuthUser(payload.username(), payload.role());
    }

    public AuthModels.AuthUser requireAuth(String authorizationHeader) {
        AuthModels.AuthUser user = authenticateHeader(authorizationHeader);
        if (user == null) {
            throw ApiException.unauthorized("未授权");
        }
        return user;
    }

    public AuthModels.AuthUser requireAdmin(String authorizationHeader) {
        AuthModels.AuthUser user = requireAuth(authorizationHeader);
        if (!"admin".equals(user.role())) {
            throw ApiException.forbidden("仅管理员可以执行此操作");
        }
        return user;
    }

    public AuthModels.RegistrationPolicy getPublicRegistrationPolicy() {
        return new AuthModels.RegistrationPolicy(registrationSettings.isInviteRequired());
    }

    public AuthModels.AdminRegistrationState getAdminRegistrationState() {
        List<AuthModels.InviteSummary> activeInvites = registrationSettings.getInvites().stream()
                .filter(invite -> invite.revokedAt() == null)
                .sorted(Comparator.comparingLong(AuthModels.StoredInvite::createdAt).reversed())
                .map(AuthService::toInviteSummary)
                .toList();
        return new AuthModels.AdminRegistrationState(registrationSettings.isInviteRequired(), activeInvites);
    }

    public synchronized AuthModels.AdminRegistrationState setInviteRequired(boolean inviteRequired) {
        if (!inviteRequired && properties.isRegistrationInviteRequired()) {
            throw ApiException.badRequest("当前部署强制使用邀请码注册");
        }
        if (registrationSettings.isInviteRequired() != inviteRequired) {
            registrationSettings.setInviteRequired(inviteRequired);
            registrationSettingsMapper.upsert(new RegistrationSettingsEntity(REGISTRATION_SETTINGS_ID, registrationSettings));
        }
        return getAdminRegistrationState();
    }

    public synchronized AuthModels.CreatedInvite createInvite(String actorUsername) {
        UserEntity actor = findUser(actorUsername);
        if (actor == null || !"admin".equals(actor.getRole())) {
            throw ApiException.forbidden("仅管理员可以创建邀请码");
        }
        byte[] raw = new byte[32];
        RANDOM.nextBytes(raw);
        String code = Base64.getUrlEncoder().withoutPadding().encodeToString(raw);
        String hint = code.substring(0, 4) + "..." + code.substring(code.length() - 4);
        AuthModels.StoredInvite stored = new AuthModels.StoredInvite(
                UUID.randomUUID().toString(),
                sha256Hex(code),
                hint,
                actor.getUsername(),
                System.currentTimeMillis(),
                null
        );
        registrationSettings.getInvites().add(stored);
        registrationSettingsMapper.upsert(new RegistrationSettingsEntity(REGISTRATION_SETTINGS_ID, registrationSettings));
        return new AuthModels.CreatedInvite(stored.id(), stored.hint(), stored.createdBy(), stored.createdAt(), code);
    }

    public synchronized void revokeInvite(String inviteId) {
        List<AuthModels.StoredInvite> list = registrationSettings.getInvites();
        for (int i = 0; i < list.size(); i++) {
            AuthModels.StoredInvite candidate = list.get(i);
            if (candidate.id().equals(inviteId) && candidate.revokedAt() == null) {
                list.set(i, new AuthModels.StoredInvite(
                        candidate.id(),
                        candidate.codeHash(),
                        candidate.hint(),
                        candidate.createdBy(),
                        candidate.createdAt(),
                        System.currentTimeMillis()
                ));
                registrationSettingsMapper.upsert(new RegistrationSettingsEntity(REGISTRATION_SETTINGS_ID, registrationSettings));
                return;
            }
        }
        throw ApiException.notFound("邀请码不存在或已撤销");
    }

    public List<AuthModels.AdminUser> listUsers() {
        return users.stream()
                .map(this::toAdminUser)
                .sorted(Comparator.comparingLong(AuthModels.AdminUser::createdAt)
                        .thenComparing(AuthModels.AdminUser::username))
                .toList();
    }

    public synchronized AuthModels.AdminUser setUserRole(String actorUsername, String targetUsername, String role) {
        if (!"admin".equals(role) && !"user".equals(role)) {
            throw ApiException.badRequest("用户角色无效");
        }
        UserEntity actor = findUser(actorUsername);
        if (actor == null || !"admin".equals(actor.getRole())) {
            throw ApiException.forbidden("仅管理员可以修改用户角色");
        }
        UserEntity target = findUser(targetUsername);
        if (target == null) {
            throw ApiException.badRequest("用户不存在");
        }
        if (isProtectedUser(target)) {
            throw ApiException.badRequest("受保护的初始管理员账号不能修改");
        }
        if (actor.getUsername().equals(target.getUsername())) {
            throw ApiException.badRequest("不能修改自己的角色");
        }
        if (role.equals(target.getRole())) {
            return toAdminUser(target);
        }
        if ("admin".equals(target.getRole()) && "user".equals(role)) {
            long adminCount = users.stream().filter(u -> "admin".equals(u.getRole())).count();
            if (adminCount <= 1) {
                throw ApiException.badRequest("系统至少需要保留一名管理员");
            }
        }
        target.setRole(role);
        userMapper.upsert(target);
        return toAdminUser(target);
    }

    public synchronized UserEntity registerUser(String username, String password, String inviteCode) {
        String name = username == null ? "" : username.trim();
        if (!USERNAME_PATTERN.matcher(name).matches()) {
            throw ApiException.badRequest("用户名需为 3-32 位字母、数字、点、中划线或下划线");
        }
        if (password == null || password.length() < 6) {
            throw ApiException.badRequest("密码至少 6 位");
        }
        if (findUser(name) != null) {
            throw ApiException.badRequest("用户名已存在");
        }
        if (registrationSettings.isInviteRequired()) {
            if (inviteCode == null || !matchesActiveInvite(inviteCode.trim())) {
                throw ApiException.badRequest("邀请码无效或已撤销");
            }
        }

        String salt = randomHex(16);
        UserEntity user = new UserEntity(
                name,
                "user",
                hashPassword(password, salt),
                salt,
                System.currentTimeMillis()
        );
        userMapper.upsert(user);
        users.add(user);
        return user;
    }

    public UserEntity verifyUser(String username, String password) {
        if (username == null || password == null) {
            return null;
        }
        UserEntity user = findUser(username);
        if (user == null) {
            return null;
        }
        String candidateHex = hashPassword(password, user.getSalt());
        byte[] candidate = HEX.parseHex(candidateHex);
        byte[] expected = HEX.parseHex(user.getPasswordHash().trim());
        return MessageDigest.isEqual(candidate, expected) ? user : null;
    }

    public String issueToken(UserEntity user) {
        AuthModels.TokenPayload payload = new AuthModels.TokenPayload(
                user.getUsername(),
                user.getRole(),
                System.currentTimeMillis() + TOKEN_TTL_MS
        );
        try {
            byte[] json = objectMapper.writeValueAsBytes(payload);
            String body = Base64.getUrlEncoder().withoutPadding().encodeToString(json);
            return body + "." + sign(body);
        } catch (IOException e) {
            throw new IllegalStateException("签发 Token 失败", e);
        }
    }

    public AuthModels.TokenPayload verifyToken(String token) {
        if (token == null || token.isBlank()) {
            return null;
        }
        int dot = token.lastIndexOf('.');
        if (dot <= 0) {
            return null;
        }
        String body = token.substring(0, dot);
        String signature = token.substring(dot + 1);
        String expected = sign(body);
        if (!MessageDigest.isEqual(signature.getBytes(StandardCharsets.UTF_8), expected.getBytes(StandardCharsets.UTF_8))) {
            return null;
        }
        try {
            byte[] decoded = Base64.getUrlDecoder().decode(body);
            AuthModels.TokenPayload payload = objectMapper.readValue(decoded, AuthModels.TokenPayload.class);
            if (payload.username() == null || payload.exp() < System.currentTimeMillis()) {
                return null;
            }
            UserEntity current = users.stream()
                    .filter(u -> u.getUsername().equals(payload.username()))
                    .findFirst()
                    .orElse(null);
            if (current == null) {
                return null;
            }
            return new AuthModels.TokenPayload(current.getUsername(), current.getRole(), payload.exp());
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * 与 Node.js crypto.scryptSync(password, salt, 64).toString("hex") 字节级兼容。
     */
    public static String hashPassword(String password, String salt) {
        byte[] derived = SCrypt.generate(
                password.getBytes(StandardCharsets.UTF_8),
                salt.getBytes(StandardCharsets.UTF_8),
                SCRYPT_N,
                SCRYPT_R,
                SCRYPT_P,
                SCRYPT_KEY_LEN
        );
        return HEX.formatHex(derived);
    }

    private byte[] loadOrGenerateSecret() throws IOException {
        Path secretFile = properties.secretKeyFile();
        if (Files.isRegularFile(secretFile)) {
            String raw = Files.readString(secretFile, StandardCharsets.UTF_8).trim();
            if (!raw.isEmpty() && raw.length() % 2 == 0) {
                try {
                    return HEX.parseHex(raw);
                } catch (IllegalArgumentException ignored) {
                    // 文件损坏时重新生成
                }
            }
        }
        byte[] generated = new byte[32];
        RANDOM.nextBytes(generated);
        Files.writeString(secretFile, HEX.formatHex(generated), StandardCharsets.UTF_8);
        return generated;
    }

    private String sign(String data) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secretKey, "HmacSHA256"));
            byte[] digest = mac.doFinal(data.getBytes(StandardCharsets.UTF_8));
            return Base64.getUrlEncoder().withoutPadding().encodeToString(digest);
        } catch (Exception e) {
            throw new IllegalStateException("HMAC-SHA256 签名失败", e);
        }
    }

    private boolean matchesActiveInvite(String code) {
        byte[] candidate = HEX.parseHex(sha256Hex(code));
        for (AuthModels.StoredInvite invite : registrationSettings.getInvites()) {
            if (invite.revokedAt() != null) {
                continue;
            }
            byte[] expected = HEX.parseHex(invite.codeHash().toLowerCase(Locale.ROOT));
            if (MessageDigest.isEqual(candidate, expected)) {
                return true;
            }
        }
        return false;
    }

    private UserEntity findUser(String username) {
        if (username == null) {
            return null;
        }
        String normalized = username.trim().toLowerCase(Locale.ROOT);
        for (UserEntity user : users) {
            if (user.getUsername().toLowerCase(Locale.ROOT).equals(normalized)) {
                return user;
            }
        }
        return null;
    }

    private boolean isProtectedUser(UserEntity user) {
        return user.getUsername().equalsIgnoreCase(bootstrapAdminUsername);
    }

    private AuthModels.AdminUser toAdminUser(UserEntity user) {
        return new AuthModels.AdminUser(
                user.getUsername(),
                user.getRole(),
                user.getCreatedAt(),
                isProtectedUser(user)
        );
    }

    private static AuthModels.InviteSummary toInviteSummary(AuthModels.StoredInvite invite) {
        return new AuthModels.InviteSummary(invite.id(), invite.hint(), invite.createdBy(), invite.createdAt());
    }

    private static String randomHex(int byteLength) {
        byte[] bytes = new byte[byteLength];
        RANDOM.nextBytes(bytes);
        return HEX.formatHex(bytes);
    }

    private static String sha256Hex(String input) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            return HEX.formatHex(md.digest(input.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) {
            throw new IllegalStateException("SHA-256 计算失败", e);
        }
    }
}
