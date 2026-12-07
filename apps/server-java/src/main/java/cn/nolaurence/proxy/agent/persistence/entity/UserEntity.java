package cn.nolaurence.proxy.agent.persistence.entity;

public class UserEntity {
    private String username;
    private String role;
    private String passwordHash;
    private String salt;
    private long createdAt;

    public UserEntity() {
    }

    public UserEntity(String username, String role, String passwordHash, String salt, long createdAt) {
        this.username = username;
        this.role = role;
        this.passwordHash = passwordHash;
        this.salt = salt;
        this.createdAt = createdAt;
    }

    public String getUsername() { return username; }
    public void setUsername(String username) { this.username = username; }
    public String getRole() { return role; }
    public void setRole(String role) { this.role = role; }
    public String getPasswordHash() { return passwordHash; }
    public void setPasswordHash(String passwordHash) { this.passwordHash = passwordHash; }
    public String getSalt() { return salt; }
    public void setSalt(String salt) { this.salt = salt; }
    public long getCreatedAt() { return createdAt; }
    public void setCreatedAt(long createdAt) { this.createdAt = createdAt; }
}
