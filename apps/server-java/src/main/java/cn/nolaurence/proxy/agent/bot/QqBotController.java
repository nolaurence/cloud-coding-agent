package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.auth.AuthService;
import cn.nolaurence.proxy.agent.config.ApiException;
import cn.nolaurence.proxy.agent.protocol.model.AuthModels;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * 面向所有已登录用户的 QQ 个人助手会话只读/协同管理 API（私聊按人分线程、群聊按群分线程，全员可见）。
 */
@RestController
public class QqBotController {

    private final AuthService authService;
    private final QqBotService qqBotService;
    private final ScheduledExecutorService heartbeatScheduler = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "qq-bot-sse-ping");
        t.setDaemon(true);
        return t;
    });

    public QqBotController(AuthService authService, QqBotService qqBotService) {
        this.authService = authService;
        this.qqBotService = qqBotService;
    }

    public record RenameThreadPayload(String title) {
    }

    @GetMapping("/api/qq/threads")
    public Map<String, Object> listThreads(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestParam(value = "kind", required = false) String kind,
            @RequestParam(value = "q", required = false) String query
    ) {
        authService.requireAuth(auth);
        List<QqBotService.QqThreadDto> threads = qqBotService.listThreads(kind, query);
        Map<String, Object> res = new LinkedHashMap<>();
        res.put("threads", threads);
        res.put("runningThreadIds", qqBotService.getRunningThreadIds());
        res.put("connectors", qqBotService.listQqConnectors());
        return res;
    }

    @GetMapping("/api/qq/threads/{id}")
    public Map<String, Object> getThreadDetail(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String id
    ) {
        authService.requireAuth(auth);
        QqBotService.QqThreadDto thread = qqBotService.getThread(id);
        if (thread == null) {
            throw ApiException.notFound("QQ 会话不存在");
        }
        Map<String, Object> res = new LinkedHashMap<>();
        res.put("thread", thread);
        res.put("messages", qqBotService.listThreadMessages(thread.id()));
        res.put("memoryStats", qqBotService.getThreadMemoryStats(thread.id()));
        return res;
    }

    @PatchMapping("/api/qq/threads/{id}")
    public Map<String, Object> renameThread(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String id,
            @RequestBody(required = false) RenameThreadPayload body
    ) {
        authService.requireAuth(auth);
        if (body == null || body.title() == null || body.title().isBlank()) {
            throw ApiException.badRequest("会话名称不能为空");
        }
        try {
            QqBotService.QqThreadDto updated = qqBotService.renameThread(id, body.title());
            if (updated == null) {
                throw ApiException.notFound("QQ 会话不存在");
            }
            return Map.of("thread", updated);
        } catch (IllegalArgumentException ex) {
            throw ApiException.badRequest(ex.getMessage());
        }
    }

    @DeleteMapping("/api/qq/threads/{id}")
    public ResponseEntity<Void> deleteThread(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @PathVariable String id
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        if (!"admin".equalsIgnoreCase(user.role())) {
            throw ApiException.forbidden("仅管理员可删除 QQ 会话");
        }
        if (!qqBotService.deleteThread(id)) {
            throw ApiException.notFound("QQ 会话不存在");
        }
        return ResponseEntity.noContent().build();
    }

    @GetMapping(value = "/api/qq/events", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public ResponseEntity<SseEmitter> liveEvents(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestParam(value = "token", required = false) String queryToken
    ) {
        String effectiveHeader = auth != null ? auth : (queryToken != null ? "Bearer " + queryToken : null);
        authService.requireAuth(effectiveHeader);

        SseEmitter emitter = new SseEmitter(0L);
        sendSse(emitter, "connected", Map.of("ok", true));

        Runnable unsubscribe = qqBotService.subscribeLive(event -> {
            String eventName = String.valueOf(event.getOrDefault("type", "message"));
            sendSse(emitter, eventName, event);
        });
        ScheduledFuture<?> ping = heartbeatScheduler.scheduleAtFixedRate(() -> {
            try {
                emitter.send(SseEmitter.event().comment("ping"));
            } catch (IOException ex) {
                emitter.complete();
            }
        }, 25, 25, TimeUnit.SECONDS);

        Runnable cleanup = () -> {
            ping.cancel(false);
            unsubscribe.run();
        };
        emitter.onCompletion(cleanup);
        emitter.onTimeout(cleanup);
        emitter.onError(ex -> cleanup.run());
        return ResponseEntity.ok()
                .header("Cache-Control", "no-cache, no-transform")
                .header("X-Accel-Buffering", "no")
                .header("Connection", "keep-alive")
                .contentType(MediaType.TEXT_EVENT_STREAM)
                .body(emitter);
    }

    private static void sendSse(SseEmitter emitter, String eventName, Object data) {
        try {
            emitter.send(SseEmitter.event().name(eventName).data(data, MediaType.APPLICATION_JSON));
        } catch (IOException ignored) {
            // client closed
        }
    }
}
