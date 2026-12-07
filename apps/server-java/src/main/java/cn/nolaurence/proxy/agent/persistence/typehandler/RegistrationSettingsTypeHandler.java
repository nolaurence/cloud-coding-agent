package cn.nolaurence.proxy.agent.persistence.typehandler;

import cn.nolaurence.proxy.agent.protocol.model.AuthModels;
import org.apache.ibatis.type.MappedTypes;

@MappedTypes(AuthModels.RegistrationSettingsJson.class)
public class RegistrationSettingsTypeHandler extends JacksonJsonTypeHandler<AuthModels.RegistrationSettingsJson> {
    public RegistrationSettingsTypeHandler() {
        super(AuthModels.RegistrationSettingsJson.class);
    }
}
