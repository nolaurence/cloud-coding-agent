package cn.nolaurence.proxy.agent.persistence.entity;

import cn.nolaurence.proxy.agent.persistence.typehandler.RegistrationSettingsTypeHandler;
import cn.nolaurence.proxy.agent.protocol.model.AuthModels;
import io.mybatis.provider.Entity;
import io.mybatis.provider.Style;

@Entity.Table(value = "registration_settings", style = Style.LOWER_UNDERSCORE, autoResultMap = true)
public class RegistrationSettingsEntity {
    @Entity.Column(value = "id", id = true)
    private int id;
    @Entity.Column(value = "data", typeHandler = RegistrationSettingsTypeHandler.class)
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
