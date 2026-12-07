package cn.nolaurence.proxy.agent.persistence.entity;

import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;

public class ProjectEntity {
    private String id;
    private String name;
    private String path;
    private String ownerId;

    public ProjectEntity() {
    }

    public ProjectEntity(String id, String name, String path, String ownerId) {
        this.id = id;
        this.name = name;
        this.path = path;
        this.ownerId = ownerId;
    }

    public WorkspaceModels.Project toProject() {
        return new WorkspaceModels.Project(id, name, path, ownerId);
    }

    public static ProjectEntity fromProject(WorkspaceModels.Project project) {
        return new ProjectEntity(project.id(), project.name(), project.path(), project.ownerId());
    }

    public String getId() { return id; }
    public void setId(String id) { this.id = id; }
    public String getName() { return name; }
    public void setName(String name) { this.name = name; }
    public String getPath() { return path; }
    public void setPath(String path) { this.path = path; }
    public String getOwnerId() { return ownerId; }
    public void setOwnerId(String ownerId) { this.ownerId = ownerId; }
}
