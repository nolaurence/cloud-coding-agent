package cn.nolaurence.proxy.agent.persistence.typehandler;

import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import org.apache.ibatis.type.MappedTypes;

@MappedTypes(SettingsModels.AppSettings.class)
public class AppSettingsTypeHandler extends JacksonJsonTypeHandler<SettingsModels.AppSettings> {
    public AppSettingsTypeHandler() {
        super(SettingsModels.AppSettings.class);
    }
}
