package cn.nolaurence.proxy.agent.persistence.entity;

import cn.nolaurence.proxy.agent.persistence.typehandler.AppSettingsTypeHandler;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import io.mybatis.provider.Entity;
import io.mybatis.provider.Style;

@Entity.Table(value = "settings", style = Style.LOWER_UNDERSCORE, autoResultMap = true)
public class SettingsEntity {
    @Entity.Column(value = "id", id = true)
    private int id;
    @Entity.Column(value = "data", typeHandler = AppSettingsTypeHandler.class)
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
