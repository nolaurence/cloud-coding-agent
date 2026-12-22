package cn.nolaurence.proxy.agent.hub;

import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.RuntimeResourceService;
import cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService;
import cn.nolaurence.proxy.agent.runtime.ThreadShareService;
import cn.nolaurence.proxy.agent.runtime.dsh.DshEngineService;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Component;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

/**
 * M3 WebSocket 指令处理器：会话全生命周期、执行轮次、权限审批、分享、轨迹加载与资源监控（23 个指令）。
 */
@Component
public class ThreadWsHandler implements WsCommandHandler {

    private static final Set<String> TYPES = Set.of(
            "thread.create",
            "thread.delete",
            "thread.rename",
            "thread.fork",
            "thread.setPinned",
            "thread.setArchived",
            "thread.setModel",
            "thread.setAgentMode",
            "thread.setPermissionMode",
            "thread.overview.update",
            "thread.subscribe",
            "thread.unsubscribe",
            "thread.trajectory.load",
            "runtime.resources",
            "turn.start",
            "turn.steer",
            "turn.queue.remove",
            "turn.interrupt",
            "thread.compact",
            "permission.respond",
            "thread.share.get",
            "thread.share.create",
            "thread.share.revoke",
            "thread.share.preview",
            "thread.share.redeem"
    );

    private final AppStoreService store;
    private final ThreadCoordinatorService coordinator;
    private final ThreadShareService shareService;
    private final DshEngineService dshEngine;
    private final RuntimeResourceService resourceService;
    private final ObjectMapper objectMapper;

    public ThreadWsHandler(
            AppStoreService store,
            ThreadCoordinatorService coordinator,
            ThreadShareService shareService,
            DshEngineService dshEngine,
            RuntimeResourceService resourceService,
            ObjectMapper objectMapper
    ) {
        this.store = store;
        this.coordinator = coordinator;
        this.shareService = shareService;
        this.dshEngine = dshEngine;
        this.resourceService = resourceService;
        this.objectMapper = objectMapper;
    }

    @Override
    public Set<String> supportedTypes() {
        return TYPES;
    }

    @Override
    public Object handle(WsClientSession conn, String type, JsonNode msg, AgentWebSocketHub hub) throws Exception {
        String username = conn.getUser().username();
        return switch (type) {
            case "thread.create" -> {
                WorkspaceModels.Project project = hub.requireOwnedProject(conn, msg.path("projectId").asText(""));
                SettingsModels.ModelRef model = msg.has("model") && !msg.get("model").isNull()
                        ? objectMapper.treeToValue(msg.get("model"), SettingsModels.ModelRef.class) : null;
                WorkspaceModels.ThreadMeta created = coordinator.createThread(
                        username,
                        project,
                        textOrNull(msg, "runtime"),
                        model,
                        textOrNull(msg, "agentMode"),
                        textOrNull(msg, "permissionMode")
                );
                if (msg.has("initialTurn") && msg.get("initialTurn").isObject()) {
                    RuntimeModels.TurnInput initialTurn = objectMapper.treeToValue(msg.get("initialTurn"), RuntimeModels.TurnInput.class);
                    conn.threadSubscriptions().put(created.getId(), "owner");
                    coordinator.startTurn(created, username, initialTurn);
                    Map<String, Object> result = objectMapper.convertValue(
                            created.withViewMetadata("owner", null),
                            new TypeReference<LinkedHashMap<String, Object>>() {}
                    );
                    result.put("initialTurnAccepted", true);
                    yield result;
                }
                yield created.withViewMetadata("owner", null);
            }
            case "thread.delete" -> {
                WorkspaceModels.ThreadMeta thread = requireOwnerThread(username, msg.path("threadId").asText(""));
                coordinator.deleteThreadCompletely(thread.getId());
                yield null;
            }
            case "thread.rename" -> {
                WorkspaceModels.ThreadMeta thread = requireOwnerThread(username, msg.path("threadId").asText(""));
                yield coordinator.renameThread(thread, msg.path("title").asText("")).withViewMetadata("owner", null);
            }
            case "thread.fork" -> {
                WorkspaceModels.ThreadMeta thread = requireReadableThread(username, msg.path("threadId").asText(""));
                yield coordinator.forkThread(thread, username).withViewMetadata("owner", null);
            }
            case "thread.setPinned" -> {
                WorkspaceModels.ThreadMeta thread = requireOwnerThread(username, msg.path("threadId").asText(""));
                boolean pinned = msg.path("pinned").asBoolean(false);
                thread.setPinnedAt(pinned ? System.currentTimeMillis() : null);
                thread.setUpdatedAt(System.currentTimeMillis());
                store.saveThread(thread);
                hub.broadcastShell();
                yield thread.withViewMetadata("owner", null);
            }
            case "thread.setArchived" -> {
                WorkspaceModels.ThreadMeta thread = requireOwnerThread(username, msg.path("threadId").asText(""));
                boolean archived = msg.path("archived").asBoolean(false);
                if (archived && coordinator.isRunning(thread.getId())) {
                    throw new IllegalArgumentException("当前会话正在运行中，请先停止后再归档");
                }
                thread.setArchived(archived);
                thread.setArchivedAt(archived ? System.currentTimeMillis() : null);
                thread.setUpdatedAt(System.currentTimeMillis());
                store.saveThread(thread);
                hub.broadcastShell();
                yield thread.withViewMetadata("owner", null);
            }
            case "thread.setModel" -> {
                WorkspaceModels.ThreadMeta thread = requireOwnerThread(username, msg.path("threadId").asText(""));
                SettingsModels.ModelRef model = objectMapper.treeToValue(msg.get("model"), SettingsModels.ModelRef.class);
                thread.setModel(model);
                if (model != null && model.providerId() != null) {
                    thread.setModelProviderId(model.providerId());
                }
                thread.setUpdatedAt(System.currentTimeMillis());
                store.saveThread(thread);
                coordinator.updateActiveSessionModel(thread.getId(), model);
                hub.broadcastShell();
                yield thread.withViewMetadata("owner", null);
            }
            case "thread.setAgentMode" -> {
                WorkspaceModels.ThreadMeta thread = requireOwnerThread(username, msg.path("threadId").asText(""));
                String mode = msg.path("agentMode").asText("standard");
                if ("ultra".equals(mode)) {
                    throw new IllegalArgumentException("暂不支持 Ultra 子代理模式");
                }
                thread.setAgentMode(mode);
                store.saveThread(thread);
                hub.broadcastShell();
                yield thread.withViewMetadata("owner", null);
            }
            case "thread.setPermissionMode" -> {
                WorkspaceModels.ThreadMeta thread = requireOwnerThread(username, msg.path("threadId").asText(""));
                String mode = msg.path("permissionMode").asText("auto");
                thread.setPermissionMode(mode);
                store.saveThread(thread);
                coordinator.updateActiveSessionPermission(thread.getId(), mode);
                hub.broadcastShell();
                yield thread.withViewMetadata("owner", null);
            }
            case "thread.overview.update" -> {
                WorkspaceModels.ThreadMeta thread = requireOwnerThread(username, msg.path("threadId").asText(""));
                WorkspaceModels.ThreadOverviewAnnotations overview = objectMapper.treeToValue(
                        msg.get("overview"), WorkspaceModels.ThreadOverviewAnnotations.class
                );
                thread.setOverview(overview);
                thread.setUpdatedAt(System.currentTimeMillis());
                store.saveThread(thread);
                hub.broadcastShell();
                yield thread.withViewMetadata("owner", null);
            }
            case "thread.subscribe" -> {
                WorkspaceModels.ThreadMeta thread = requireReadableThread(username, msg.path("threadId").asText(""));
                conn.threadSubscriptions().put(thread.getId(), store.getThreadAccess(username, thread));
                hub.sendDirect(conn, Map.of("type", "thread.event", "threadId", thread.getId(), "event", coordinator.buildSnapshot(thread.getId())));
                yield null;
            }
            case "thread.unsubscribe" -> {
                conn.threadSubscriptions().remove(msg.path("threadId").asText(""));
                yield null;
            }
            case "thread.trajectory.load" -> {
                WorkspaceModels.ThreadMeta thread = requireReadableThread(username, msg.path("threadId").asText(""));
                Long beforeSeq = msg.has("beforeSeq") && msg.get("beforeSeq").isNumber() ? msg.get("beforeSeq").asLong() : null;
                Long afterSeq = msg.has("afterSeq") && msg.get("afterSeq").isNumber() ? msg.get("afterSeq").asLong() : null;
                Integer limit = msg.has("limit") && msg.get("limit").isInt() ? msg.get("limit").asInt() : null;
                yield dshEngine.readTrajectoryPage(thread.getId(), beforeSeq, afterSeq, limit, textOrNull(msg, "knownRevision"));
            }
            case "runtime.resources" -> {
                requireReadableThread(username, msg.path("threadId").asText(""));
                yield resourceService.sample();
            }
            case "turn.start" -> {
                WorkspaceModels.ThreadMeta thread = requireWritableThread(username, msg.path("threadId").asText(""));
                RuntimeModels.TurnInput input = objectMapper.treeToValue(msg, RuntimeModels.TurnInput.class);
                coordinator.startTurn(thread, username, input, textOrNull(msg, "mode"));
                yield null;
            }
            case "turn.steer" -> {
                WorkspaceModels.ThreadMeta thread = requireWritableThread(username, msg.path("threadId").asText(""));
                RuntimeModels.TurnInput input = objectMapper.treeToValue(msg, RuntimeModels.TurnInput.class);
                coordinator.steerTurn(thread, username, input, textOrNull(msg, "queueItemId"));
                yield null;
            }
            case "turn.queue.remove" -> {
                WorkspaceModels.ThreadMeta thread = requireWritableThread(username, msg.path("threadId").asText(""));
                coordinator.removeQueuedTurn(thread.getId(), textOrNull(msg, "itemId"));
                yield null;
            }
            case "turn.interrupt" -> {
                WorkspaceModels.ThreadMeta thread = requireWritableThread(username, msg.path("threadId").asText(""));
                coordinator.interruptTurn(thread.getId());
                yield null;
            }
            case "thread.compact" -> {
                WorkspaceModels.ThreadMeta thread = requireWritableThread(username, msg.path("threadId").asText(""));
                yield coordinator.compactThread(thread.getId());
            }
            case "permission.respond" -> {
                WorkspaceModels.ThreadMeta thread = requireOwnerThread(username, msg.path("threadId").asText(""));
                coordinator.respondPermission(thread.getId(), msg.path("requestId").asText(""), msg.path("decision").asText(""));
                yield null;
            }
            case "thread.share.get" -> {
                WorkspaceModels.ThreadMeta thread = requireOwnerThread(username, msg.path("threadId").asText(""));
                yield shareService.getShareSummary(thread.getId());
            }
            case "thread.share.create" -> {
                WorkspaceModels.ThreadMeta thread = requireOwnerThread(username, msg.path("threadId").asText(""));
                RuntimeModels.CreatedThreadShare created = shareService.createShare(thread.getId(), msg.path("mode").asText("readonly"), username);
                hub.broadcastShell();
                yield created;
            }
            case "thread.share.revoke" -> {
                WorkspaceModels.ThreadMeta thread = requireOwnerThread(username, msg.path("threadId").asText(""));
                RuntimeModels.ThreadShareSummary summary = shareService.revokeShare(thread.getId());
                hub.broadcastShell();
                yield summary;
            }
            case "thread.share.preview" -> {
                WorkspaceModels.ThreadShareRecord share = shareService.inspectByToken(msg.path("token").asText(""));
                if (share == null) {
                    throw new IllegalArgumentException("分享链接无效或已撤销");
                }
                WorkspaceModels.ThreadMeta thread = store.findThread(share.threadId())
                        .orElseThrow(() -> new IllegalArgumentException("会话不存在"));
                yield new RuntimeModels.ThreadSharePreview(thread.withViewMetadata(share.mode(), Boolean.TRUE), share.mode());
            }
            case "thread.share.redeem" -> {
                WorkspaceModels.ThreadShareRecord share = shareService.redeemShare(msg.path("token").asText(""), username);
                WorkspaceModels.ThreadMeta thread = store.findThread(share.threadId())
                        .orElseThrow(() -> new IllegalArgumentException("会话不存在"));
                hub.broadcastShell();
                yield thread.withViewMetadata(share.mode(), Boolean.TRUE);
            }
            default -> throw new IllegalArgumentException("不支持的指令: " + type);
        };
    }

    private WorkspaceModels.ThreadMeta requireOwnerThread(String username, String threadId) {
        WorkspaceModels.ThreadMeta thread = store.findThread(threadId)
                .orElseThrow(() -> new IllegalArgumentException("会话不存在"));
        if (!username.equals(thread.getUserId())) {
            throw new IllegalArgumentException("只有会话所有者可以执行此操作");
        }
        return thread;
    }

    private WorkspaceModels.ThreadMeta requireReadableThread(String username, String threadId) {
        WorkspaceModels.ThreadMeta thread = store.findThread(threadId)
                .orElseThrow(() -> new IllegalArgumentException("会话不存在"));
        if (store.getThreadAccess(username, thread) == null) {
            throw new IllegalArgumentException("无权访问该会话");
        }
        return thread;
    }

    private WorkspaceModels.ThreadMeta requireWritableThread(String username, String threadId) {
        WorkspaceModels.ThreadMeta thread = store.findThread(threadId)
                .orElseThrow(() -> new IllegalArgumentException("会话不存在"));
        String access = store.getThreadAccess(username, thread);
        if (!"owner".equals(access) && !"collaborate".equals(access)) {
            throw new IllegalArgumentException("当前会话为只读模式，无权发送消息");
        }
        return thread;
    }

    private static String textOrNull(JsonNode node, String field) {
        JsonNode child = node.get(field);
        return child != null && child.isTextual() ? child.asText() : null;
    }
}
