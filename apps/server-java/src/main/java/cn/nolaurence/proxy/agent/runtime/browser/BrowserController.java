package cn.nolaurence.proxy.agent.runtime.browser;

import cn.nolaurence.proxy.agent.auth.AuthService;
import cn.nolaurence.proxy.agent.config.ApiException;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.AuthModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

@RestController
public class BrowserController {

    private final AuthService authService;
    private final AppStoreService store;
    private final BrowserPoolService browserPool;

    public BrowserController(AuthService authService, AppStoreService store, BrowserPoolService browserPool) {
        this.authService = authService;
        this.store = store;
        this.browserPool = browserPool;
    }

    public record TicketBody(String threadId) {
    }

    @GetMapping("/api/browser/status")
    public Map<String, Object> status(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestParam(value = "threadId", required = false) String threadId,
            @RequestParam(value = "retry", required = false) String retry
    ) {
        WorkspaceModels.ThreadMeta thread = requireOwnerThread(auth, threadId);
        BrowserPoolService.BrowserSlot slot = browserPool.forThread(thread.getId());
        slot.ensureStarting("1".equals(retry));
        return slot.toStatusMap();
    }

    @PostMapping("/api/browser/ticket")
    public Map<String, Object> ticket(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestBody(required = false) TicketBody body
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        WorkspaceModels.ThreadMeta thread = requireOwnerThread(auth, body != null ? body.threadId() : null);
        BrowserPoolService.BrowserSlot slot = browserPool.forThread(thread.getId());
        slot.start();
        String ticket = browserPool.issueTicket(thread.getId(), user.username());
        return Map.of("ticket", ticket, "backend", "novnc");
    }

    private WorkspaceModels.ThreadMeta requireOwnerThread(String auth, String threadId) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        WorkspaceModels.ThreadMeta thread = threadId != null ? store.findThread(threadId).orElse(null) : null;
        if (thread == null || !"owner".equals(store.getThreadAccess(user.username(), thread))) {
            throw ApiException.forbidden("只有会话所有者可以查看 Agent 浏览器");
        }
        return thread;
    }
}
