package cn.nolaurence.proxy.agent.auth;

import cn.nolaurence.proxy.agent.config.ApiException;
import cn.nolaurence.proxy.agent.protocol.model.AuthModels;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.util.List;

@RestController
public class AdminController {

    private final AuthService authService;
    private final ApplicationEventPublisher eventPublisher;

    public AdminController(AuthService authService, ApplicationEventPublisher eventPublisher) {
        this.authService = authService;
        this.eventPublisher = eventPublisher;
    }

    public record RolePatchBody(String role) {
    }

    public record RegistrationPutBody(Boolean inviteRequired) {
    }

    @GetMapping("/api/admin/users")
    public List<AuthModels.AdminUser> getUsers(@RequestHeader(value = "Authorization", required = false) String auth) {
        authService.requireAdmin(auth);
        return authService.listUsers();
    }

    @PatchMapping("/api/admin/users/{username}/role")
    public AuthModels.AdminUser patchRole(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String username,
            @RequestBody(required = false) RolePatchBody body
    ) {
        AuthModels.AuthUser actor = authService.requireAdmin(auth);
        if (body == null || (!"admin".equals(body.role()) && !"user".equals(body.role()))) {
            throw ApiException.badRequest("用户角色无效");
        }
        AuthModels.AdminUser updated = authService.setUserRole(actor.username(), username, body.role());
        eventPublisher.publishEvent(new UserRoleChangedEvent(updated.username(), updated.role()));
        return updated;
    }

    @GetMapping("/api/admin/registration")
    public AuthModels.AdminRegistrationState getRegistration(@RequestHeader(value = "Authorization", required = false) String auth) {
        authService.requireAdmin(auth);
        return authService.getAdminRegistrationState();
    }

    @PutMapping("/api/admin/registration")
    public AuthModels.AdminRegistrationState putRegistration(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestBody(required = false) RegistrationPutBody body
    ) {
        authService.requireAdmin(auth);
        if (body == null || body.inviteRequired() == null) {
            throw ApiException.badRequest("邀请码设置无效");
        }
        return authService.setInviteRequired(body.inviteRequired());
    }

    @PostMapping("/api/admin/invites")
    public AuthModels.CreatedInvite postInvite(@RequestHeader(value = "Authorization", required = false) String auth) {
        AuthModels.AuthUser actor = authService.requireAdmin(auth);
        return authService.createInvite(actor.username());
    }

    @DeleteMapping("/api/admin/invites/{id}")
    public ResponseEntity<Void> deleteInvite(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String id
    ) {
        authService.requireAdmin(auth);
        authService.revokeInvite(id);
        return ResponseEntity.noContent().build();
    }
}
