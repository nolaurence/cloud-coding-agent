package cn.nolaurence.proxy.agent.protocol.model;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;

import java.util.ArrayList;
import java.util.List;

/**
 * 认证、用户管理与注册邀请码协议模型，严格对齐 packages/protocol/src/index.ts。
 */
public final class AuthModels {

    private AuthModels() {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record AuthUser(String username, String role) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record AdminUser(
            String username,
            String role,
            long createdAt,
            @JsonProperty("protected") boolean protectedUser
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record RegistrationPolicy(boolean inviteRequired) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record InviteSummary(
            String id,
            String hint,
            String createdBy,
            long createdAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record AdminRegistrationState(
            boolean inviteRequired,
            List<InviteSummary> invites
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record CreatedInvite(
            String id,
            String hint,
            String createdBy,
            long createdAt,
            String code
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record StoredInvite(
            String id,
            String codeHash,
            String hint,
            String createdBy,
            long createdAt,
            Long revokedAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public static class RegistrationSettingsJson {
        private boolean inviteRequired;
        private List<StoredInvite> invites = new ArrayList<>();

        public RegistrationSettingsJson() {
        }

        public RegistrationSettingsJson(boolean inviteRequired, List<StoredInvite> invites) {
            this.inviteRequired = inviteRequired;
            this.invites = invites != null ? new ArrayList<>(invites) : new ArrayList<>();
        }

        public boolean isInviteRequired() {
            return inviteRequired;
        }

        public void setInviteRequired(boolean inviteRequired) {
            this.inviteRequired = inviteRequired;
        }

        public List<StoredInvite> getInvites() {
            return invites;
        }

        public void setInvites(List<StoredInvite> invites) {
            this.invites = invites != null ? new ArrayList<>(invites) : new ArrayList<>();
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record TokenPayload(String username, String role, long exp) {
    }
}
