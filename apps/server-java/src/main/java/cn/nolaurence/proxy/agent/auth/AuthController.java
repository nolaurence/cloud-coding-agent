package cn.nolaurence.proxy.agent.auth;

import cn.nolaurence.proxy.agent.config.ApiException;
import cn.nolaurence.proxy.agent.persistence.entity.UserEntity;
import cn.nolaurence.proxy.agent.protocol.model.AuthModels;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

@RestController
@RequestMapping("/api/auth")
public class AuthController {

    private final AuthService authService;

    public AuthController(AuthService authService) {
        this.authService = authService;
    }

    public record RegisterRequest(String username, String password, String inviteCode) {
    }

    public record LoginRequest(String username, String password) {
    }

    @GetMapping("/registration")
    public AuthModels.RegistrationPolicy registrationPolicy() {
        return authService.getPublicRegistrationPolicy();
    }

    @PostMapping("/register")
    public Map<String, Object> register(@RequestBody(required = false) RegisterRequest body) {
        if (body == null || isBlank(body.username()) || isBlank(body.password())) {
            throw ApiException.badRequest("用户名和密码必填");
        }
        UserEntity user = authService.registerUser(body.username(), body.password(), body.inviteCode());
        return Map.of(
                "token", authService.issueToken(user),
                "user", new AuthModels.AuthUser(user.getUsername(), user.getRole())
        );
    }

    @PostMapping("/login")
    public Map<String, Object> login(@RequestBody(required = false) LoginRequest body) {
        if (body == null || isBlank(body.username()) || isBlank(body.password())) {
            throw ApiException.badRequest("用户名和密码必填");
        }
        UserEntity user = authService.verifyUser(body.username(), body.password());
        if (user == null) {
            throw ApiException.unauthorized("用户名或密码错误");
        }
        return Map.of(
                "token", authService.issueToken(user),
                "user", new AuthModels.AuthUser(user.getUsername(), user.getRole())
        );
    }

    @GetMapping("/me")
    public Map<String, Object> me(@RequestHeader(value = "Authorization", required = false) String authorization) {
        AuthModels.AuthUser user = authService.requireAuth(authorization);
        return Map.of("user", user);
    }

    private static boolean isBlank(String s) {
        return s == null || s.isEmpty();
    }
}
