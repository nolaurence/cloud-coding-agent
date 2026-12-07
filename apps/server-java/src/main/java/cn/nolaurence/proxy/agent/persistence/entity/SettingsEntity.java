package cn.nolaurence.proxy.agent.persistence.entity;

import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;

public class SettingsEntity {
    private int id;
    private SettingsModels.AppSettings data;

    public SettingsEntity() {
    }

    public SettingsEntity(int id, SettingsModels.AppSettings data) {
        this.id = id;
        this.data = data;
    }

    public int getId() { return id; }
    public void setId(int id) { this.id = id; }
    public SettingsModels.AppSettings getData() { return data; }
    public void setData(SettingsModels.AppSettings data) { this.data = data; }
}
