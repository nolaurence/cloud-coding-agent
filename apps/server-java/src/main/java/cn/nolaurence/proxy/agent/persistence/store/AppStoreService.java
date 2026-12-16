package cn.nolaurence.proxy.agent.persistence.store;

import cn.nolaurence.proxy.agent.auth.AuthService;
import cn.nolaurence.proxy.agent.persistence.entity.ProjectEntity;
import cn.nolaurence.proxy.agent.persistence.entity.SettingsEntity;
import cn.nolaurence.proxy.agent.persistence.entity.ThreadEntity;
import cn.nolaurence.proxy.agent.persistence.entity.ThreadShareEntity;
import cn.nolaurence.proxy.agent.persistence.mapper.ProjectMapper;
import cn.nolaurence.proxy.agent.persistence.mapper.SettingsMapper;
import cn.nolaurence.proxy.agent.persistence.mapper.ThreadMapper;
import cn.nolaurence.proxy.agent.persistence.mapper.ThreadShareMapper;
import cn.nolaurence.proxy.agent.protocol.model.ProtocolUtils;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import jakarta.annotation.PostConstruct;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * 核心应用状态存储（对应 apps/server/src/store.ts），纯 MySQL + MyBatis 持久化，内存做读缓存。
 */
@Service
public class AppStoreService {

    private static final int SETTINGS_ROW_ID = 1;

    private final SettingsMapper settingsMapper;
    private final ProjectMapper projectMapper;
    private final ThreadMapper threadMapper;
    private final ThreadShareMapper threadShareMapper;
    private final AuthService authService;

    private volatile SettingsModels.AppSettings settings = SettingsModels.AppSettings.defaultSettings();
    private final List<WorkspaceModels.Project> projects = new CopyOnWriteArrayList<>();
    private final List<WorkspaceModels.ThreadMeta> threads = new CopyOnWriteArrayList<>();
    private final Map<String, WorkspaceModels.ThreadShareRecord> shares = new ConcurrentHashMap<>();

    public AppStoreService(
            SettingsMapper settingsMapper,
            ProjectMapper projectMapper,
            ThreadMapper threadMapper,
            ThreadShareMapper threadShareMapper,
            AuthService authService
    ) {
        this.settingsMapper = settingsMapper;
        this.projectMapper = projectMapper;
        this.threadMapper = threadMapper;
        this.threadShareMapper = threadShareMapper;
        this.authService = authService;
    }

    @PostConstruct
    public synchronized void init() {
        String bootstrapAdmin = authService.getBootstrapAdminUsername();
        projectMapper.migrateNullOwner(bootstrapAdmin);

        SettingsEntity settingsRow = settingsMapper.selectById(SETTINGS_ROW_ID);
        if (settingsRow != null && settingsRow.getData() != null) {
            this.settings = normalizeAppSettings(settingsRow.getData());
        } else {
            this.settings = SettingsModels.AppSettings.defaultSettings();
        }

        projects.clear();
        for (ProjectEntity entity : projectMapper.selectAll()) {
            String owner = (entity.getOwnerId() == null || entity.getOwnerId().isBlank())
                    ? bootstrapAdmin
                    : entity.getOwnerId();
            projects.add(new WorkspaceModels.Project(entity.getId(), entity.getName(), entity.getPath(), owner));
        }

        threads.clear();
        for (ThreadEntity entity : threadMapper.selectAll()) {
            if (entity.getData() != null) {
                threads.add(entity.getData());
            }
        }

        shares.clear();
        for (ThreadShareEntity share : threadShareMapper.selectAll()) {
            if (share.getData() != null) {
                shares.put(share.getThreadId(), share.getData());
            }
        }

        if (settings.getDefaultModel() != null && "copilot".equals(settings.getDefaultModel().providerId())) {
            SettingsModels.AppSettings updated = settings.copy();
            updated.setDefaultModel(null);
            saveSettings(updated);
        }

        migrateLegacyConnectors(bootstrapAdmin);
        normalizeStoredReasoningEfforts(ProtocolUtils.flattenModels(settings, List.of()));
    }

    private void migrateLegacyConnectors(String bootstrapAdmin) {
        List<SettingsModels.ConnectorConfig> current = settings.getConnectors();
        if (current == null || current.isEmpty()) {
            return;
        }
        boolean changed = false;
        List<SettingsModels.ConnectorConfig> migrated = new ArrayList<>(current.size());
        for (SettingsModels.ConnectorConfig c : current) {
            String owner = c.ownerId();
            if (owner == null || owner.isBlank()) {
                owner = findProject(c.projectId())
                        .map(WorkspaceModels.Project::ownerId)
                        .filter(id -> id != null && !id.isBlank())
                        .orElse(bootstrapAdmin);
            }
            List<String> cleanedAllowed = c.allowedUserIds() == null
                    ? List.of()
                    : c.allowedUserIds().stream()
                            .filter(Objects::nonNull)
                            .map(String::trim)
                            .filter(s -> !s.isEmpty())
                            .distinct()
                            .toList();
            if (!Objects.equals(owner, c.ownerId()) || !Objects.equals(cleanedAllowed, c.allowedUserIds())) {
                changed = true;
                migrated.add(new SettingsModels.ConnectorConfig(
                        c.id(),
                        c.name(),
                        c.platform(),
                        c.enabled(),
                        Boolean.TRUE.equals(c.preRelease()),
                        c.appId(),
                        c.appSecret(),
                        c.projectId(),
                        c.model(),
                        cleanedAllowed,
                        owner
                ));
            } else {
                migrated.add(c);
            }
        }
        if (changed) {
            SettingsModels.AppSettings updated = settings.copy();
            updated.setConnectors(migrated);
            saveSettings(updated);
        }
    }

    public SettingsModels.AppSettings getSettings() {
        return settings;
    }

    public synchronized void saveSettings(SettingsModels.AppSettings next) {
        SettingsModels.AppSettings normalized = normalizeAppSettings(next);
        settingsMapper.upsert(new SettingsEntity(SETTINGS_ROW_ID, normalized));
        this.settings = normalized;
    }

    public List<WorkspaceModels.Project> listProjects() {
        return List.copyOf(projects);
    }

    public Optional<WorkspaceModels.Project> findProject(String projectId) {
        return projects.stream().filter(p -> p.id().equals(projectId)).findFirst();
    }

    public synchronized void addProject(WorkspaceModels.Project project) {
        projectMapper.upsert(ProjectEntity.fromProject(project));
        projects.removeIf(p -> p.id().equals(project.id()));
        projects.add(project);
    }

    public synchronized void removeProject(String projectId) {
        projectMapper.deleteById(projectId);
        projects.removeIf(p -> p.id().equals(projectId));
    }

    public List<WorkspaceModels.ThreadMeta> listThreads() {
        return List.copyOf(threads);
    }

    public Optional<WorkspaceModels.ThreadMeta> findThread(String threadId) {
        return threads.stream().filter(t -> t.getId().equals(threadId)).findFirst();
    }

    public synchronized void saveThread(WorkspaceModels.ThreadMeta thread) {
        threadMapper.upsert(new ThreadEntity(thread.getId(), thread));
        threads.removeIf(t -> t.getId().equals(thread.getId()));
        threads.add(thread);
    }

    public synchronized void removeThread(String threadId) {
        threadMapper.deleteById(threadId);
        threads.removeIf(t -> t.getId().equals(threadId));
        threadShareMapper.deleteByThreadId(threadId);
        shares.remove(threadId);
    }

    public WorkspaceModels.ThreadShareRecord findShare(String threadId) {
        return shares.get(threadId);
    }

    public void putShareCache(WorkspaceModels.ThreadShareRecord record) {
        shares.put(record.threadId(), record);
    }

    public void removeShareCache(String threadId) {
        shares.remove(threadId);
    }

    public String getThreadAccess(String username, WorkspaceModels.ThreadMeta thread) {
        if (thread == null || username == null) {
            return null;
        }
        if (username.equals(thread.getUserId())) {
            return "owner";
        }
        WorkspaceModels.ThreadShareRecord share = shares.get(thread.getId());
        if (share != null && share.members() != null && share.members().containsKey(username)) {
            return share.mode();
        }
        return null;
    }

    @Transactional
    public synchronized boolean normalizeStoredReasoningEfforts(List<SettingsModels.ModelOption> modelOptions) {
        boolean changed = false;
        SettingsModels.ModelRef currentDefault = settings.getDefaultModel();
        if (currentDefault != null) {
            SettingsModels.ModelRef normalizedDefault = ProtocolUtils.normalizeModelRefReasoning(currentDefault, modelOptions);
            if (!Objects.equals(normalizedDefault, currentDefault)) {
                SettingsModels.AppSettings updated = settings.copy();
                updated.setDefaultModel(normalizedDefault);
                saveSettings(updated);
                changed = true;
            }
        }

        List<WorkspaceModels.ThreadMeta> updatedThreads = new ArrayList<>();
        for (WorkspaceModels.ThreadMeta thread : threads) {
            if (thread.getModel() == null) {
                continue;
            }
            SettingsModels.ModelRef normalized = ProtocolUtils.normalizeModelRefReasoning(thread.getModel(), modelOptions);
            if (!Objects.equals(normalized, thread.getModel())) {
                thread.setModel(normalized);
                updatedThreads.add(thread);
                changed = true;
            }
        }
        for (WorkspaceModels.ThreadMeta thread : updatedThreads) {
            threadMapper.upsert(new ThreadEntity(thread.getId(), thread));
        }
        return changed;
    }

    private static SettingsModels.AppSettings normalizeAppSettings(SettingsModels.AppSettings raw) {
        SettingsModels.AppSettings normalized = raw == null ? SettingsModels.AppSettings.defaultSettings() : raw.copy();
        if (normalized.getImageGenerationEnabled() == null) {
            normalized.setImageGenerationEnabled(Boolean.TRUE);
        }
        return normalized;
    }
}
