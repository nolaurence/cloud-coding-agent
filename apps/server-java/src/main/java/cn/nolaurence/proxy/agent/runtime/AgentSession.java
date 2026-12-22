package cn.nolaurence.proxy.agent.runtime;

import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;

import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.function.Consumer;
import java.util.function.Function;

/**
 * 统一执行引擎会话接口（对齐 apps/server/src/agentRuntime.ts），由 Codex 与 DSH 引擎分别实现。
 */
public interface AgentSession extends AutoCloseable {

    record SessionStartOptions(
            String threadId,
            String ownerUserId,
            String runtime,
            String cwd,
            SettingsModels.ModelProviderConfig provider,
            SettingsModels.ModelRef model,
            String permissionMode,
            String agentMode,
            SettingsModels.AppSettings settings,
            Consumer<Map<String, Object>> eventSink,
            Function<RuntimeModels.PermissionRequest, CompletableFuture<String>> permissionHandler
    ) {
    }

    String threadId();

    String runtime();

    boolean isRunning();

    CompletableFuture<Void> sendTurn(String turnId, RuntimeModels.TurnInput input);

    default boolean supportsNativeSteer() {
        return false;
    }

    default CompletableFuture<Void> steerTurn(RuntimeModels.TurnInput input) {
        return CompletableFuture.failedFuture(new UnsupportedOperationException("当前引擎不支持原生实时插话"));
    }

    CompletableFuture<Void> interrupt();

    CompletableFuture<RuntimeModels.ContextCompactionResult> compact();

    void updateModel(SettingsModels.ModelRef model);

    void updatePermissionMode(String permissionMode);

    @Override
    void close();
}
