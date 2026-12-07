package cn.nolaurence.proxy.agent.config;

import jakarta.annotation.PostConstruct;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

/**
 * 对应原 apps/server/src/env.ts 的运行时目录与引导配置。
 */
@Component
@ConfigurationProperties(prefix = "cca")
public class CcaProperties {

    private String dataDir = "";
    private String workspaceRoot = "";
    private String webDistDir = "../web/dist";
    private String novncRoot = "/usr/share/novnc";
    private String adminUsername = "admin";
    private String adminPassword = "admin123";
    private String adminPasswordConfigured = "";
    private boolean registrationInviteRequired = false;

    private Path resolvedDataDir;
    private Path resolvedWorkspaceRoot;

    @PostConstruct
    public void initDirectories() throws IOException {
        this.resolvedDataDir = (dataDir != null && !dataDir.isBlank())
                ? Paths.get(dataDir.trim()).toAbsolutePath().normalize()
                : Paths.get(System.getProperty("user.home"), ".cloud-coding-agent").toAbsolutePath().normalize();

        this.resolvedWorkspaceRoot = (workspaceRoot != null && !workspaceRoot.isBlank())
                ? Paths.get(workspaceRoot.trim()).toAbsolutePath().normalize()
                : this.resolvedDataDir.resolve("workspace").toAbsolutePath().normalize();

        Files.createDirectories(resolvedDataDir);
        Files.createDirectories(skillsDir());
        Files.createDirectories(pluginsDir());
        Files.createDirectories(pluginDataDir());
        Files.createDirectories(copilotHome());
        Files.createDirectories(resolvedWorkspaceRoot);
        Files.createDirectories(uploadsDir());
        Files.createDirectories(htmlRendersDir());
    }

    public Path dataDirPath() {
        return resolvedDataDir;
    }

    public Path workspaceRootPath() {
        return resolvedWorkspaceRoot;
    }

    public Path secretKeyFile() {
        return resolvedDataDir.resolve("secret.key");
    }

    public Path skillsDir() {
        return resolvedDataDir.resolve("skills");
    }

    public Path pluginsDir() {
        return resolvedDataDir.resolve("agent-plugins");
    }

    public Path pluginDataDir() {
        return resolvedDataDir.resolve("agent-plugin-data");
    }

    public Path copilotHome() {
        return resolvedDataDir.resolve("copilot-home");
    }

    public Path uploadsDir() {
        return resolvedDataDir.resolve("uploads");
    }

    public Path htmlRendersDir() {
        return resolvedDataDir.resolve("html-renders");
    }

    public Path webDistPath() {
        return Paths.get(webDistDir).toAbsolutePath().normalize();
    }

    public Path novncRootPath() {
        return Paths.get(novncRoot).toAbsolutePath().normalize();
    }

    public String getDataDir() {
        return dataDir;
    }

    public void setDataDir(String dataDir) {
        this.dataDir = dataDir;
    }

    public String getWorkspaceRoot() {
        return workspaceRoot;
    }

    public void setWorkspaceRoot(String workspaceRoot) {
        this.workspaceRoot = workspaceRoot;
    }

    public String getWebDistDir() {
        return webDistDir;
    }

    public void setWebDistDir(String webDistDir) {
        this.webDistDir = webDistDir;
    }

    public String getNovncRoot() {
        return novncRoot;
    }

    public void setNovncRoot(String novncRoot) {
        this.novncRoot = novncRoot;
    }

    public String getAdminUsername() {
        return adminUsername;
    }

    public void setAdminUsername(String adminUsername) {
        this.adminUsername = adminUsername;
    }

    public String getAdminPassword() {
        return adminPassword;
    }

    public void setAdminPassword(String adminPassword) {
        this.adminPassword = adminPassword;
    }

    public String getAdminPasswordConfigured() {
        return adminPasswordConfigured;
    }

    public void setAdminPasswordConfigured(String adminPasswordConfigured) {
        this.adminPasswordConfigured = adminPasswordConfigured;
    }

    public boolean isRegistrationInviteRequired() {
        return registrationInviteRequired;
    }

    public void setRegistrationInviteRequired(boolean registrationInviteRequired) {
        this.registrationInviteRequired = registrationInviteRequired;
    }
}
