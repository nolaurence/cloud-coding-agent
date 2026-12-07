package cn.nolaurence.proxy.agent.persistence.entity;

import cn.nolaurence.proxy.agent.protocol.model.AuthModels;

public class RegistrationSettingsEntity {
    private int id;
    private AuthModels.RegistrationSettingsJson data;

    public RegistrationSettingsEntity() {
    }

    public RegistrationSettingsEntity(int id, AuthModels.RegistrationSettingsJson data) {
        this.id = id;
        this.data = data;
    }

    public int getId() { return id; }
    public void setId(int id) { this.id = id; }
    public AuthModels.RegistrationSettingsJson getData() { return data; }
    public void setData(AuthModels.RegistrationSettingsJson data) { this.data = data; }
}
