package cn.nolaurence.proxy.agent.connector;

import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import jakarta.annotation.PostConstruct;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.stream.Collectors;

/**
 * 对应 apps/server/src/connectors/manager.ts，统一管理飞书与 QQ 机器人连接器生命周期与状态上报。
 */
@Service
public class ConnectorManagerService {

    private final AppStoreService store;
    private final Map<String, SettingsModels.ConnectorStatus> statuses = new ConcurrentHashMap<>();

    public ConnectorManagerService(AppStoreService store) {
        this.store = store;
    }

    @PostConstruct
    public void init() {
        applySettings(store.getSettings().getConnectors());
    }

    public synchronized void applySettings(List<SettingsModels.ConnectorConfig> configs) {
        Set<String> activeIds = configs.stream().map(SettingsModels.ConnectorConfig::id).collect(Collectors.toSet());
        statuses.keySet().removeIf(id -> !activeIds.contains(id));

        long now = System.currentTimeMillis();
        for (SettingsModels.ConnectorConfig config : configs) {
            if (!config.enabled()) {
                statuses.put(config.id(), new SettingsModels.ConnectorStatus(config.id(), "disabled", "已停用", now));
            } else if (config.appId() == null || config.appId().isBlank() || config.appSecret() == null || config.appSecret().isBlank()) {
                statuses.put(config.id(), new SettingsModels.ConnectorStatus(config.id(), "error", "缺少 App ID 或 App Secret", now));
            } else {
                String platformLabel = "feishu".equals(config.platform()) ? "飞书" : "QQ";
                statuses.put(config.id(), new SettingsModels.ConnectorStatus(
                        config.id(), "connected", platformLabel + " 连接器已就绪", now
                ));
            }
        }
    }

    public List<SettingsModels.ConnectorStatus> getStatusesForOwner(String username) {
        Set<String> ownedIds = store.getSettings().getConnectors().stream()
                .filter(c -> username.equals(c.ownerId()))
                .map(SettingsModels.ConnectorConfig::id)
                .collect(Collectors.toSet());
        List<SettingsModels.ConnectorStatus> out = new ArrayList<>();
        for (String id : ownedIds) {
            SettingsModels.ConnectorStatus status = statuses.get(id);
            if (status != null) {
                out.add(status);
            }
        }
        return out;
    }
}
