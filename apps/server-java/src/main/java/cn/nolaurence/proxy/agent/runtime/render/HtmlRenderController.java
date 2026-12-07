package cn.nolaurence.proxy.agent.runtime.render;

import cn.nolaurence.proxy.agent.auth.AuthService;
import cn.nolaurence.proxy.agent.config.ApiException;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.AuthModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.ThreadShareService;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.nio.charset.StandardCharsets;

@RestController
public class HtmlRenderController {

    private final AuthService authService;
    private final AppStoreService store;
    private final ThreadShareService shareService;
    private final HtmlRenderService htmlRenderService;

    public HtmlRenderController(
            AuthService authService,
            AppStoreService store,
            ThreadShareService shareService,
            HtmlRenderService htmlRenderService
    ) {
        this.authService = authService;
        this.store = store;
        this.shareService = shareService;
        this.htmlRenderService = htmlRenderService;
    }

    public record TicketRequest(String threadId, String shareToken, String renderIntent) {
    }

    @PostMapping("/api/html-renders/{id}/ticket")
    public HtmlRenderService.IssuedTicket issueTicket(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestHeader(value = "X-Thread-Share-Token", required = false) String headerShareToken,
            @PathVariable String id,
            @RequestBody(required = false) TicketRequest body
    ) {
        AuthModels.AuthUser user = authService.requireAuth(auth);
        if (!HtmlRenderService.isValidRenderId(id)) {
            throw ApiException.badRequest("渲染页面标识无效");
        }
        String threadId = body != null && body.threadId() != null ? body.threadId().trim() : "";
        if (threadId.isEmpty()) {
            throw ApiException.badRequest("缺少会话标识");
        }
        WorkspaceModels.ThreadMeta thread = store.findThread(threadId).orElse(null);
        String shareToken = headerShareToken != null ? headerShareToken : (body != null ? body.shareToken() : null);
        boolean shareValid = shareToken != null && shareService.inspectByToken(shareToken) != null
                && threadId.equals(shareService.inspectByToken(shareToken).threadId());
        if (thread == null || (store.getThreadAccess(user.username(), thread) == null && !shareValid)) {
            throw ApiException.forbidden("无权访问该可视化页面");
        }
        if (!htmlRenderService.hasHtmlRender(threadId, id)) {
            throw ApiException.notFound("可视化页面不存在或已清理");
        }
        return htmlRenderService.issueTicket(threadId, id, body != null ? body.renderIntent() : null);
    }

    @GetMapping("/api/html-renders/{id}")
    public ResponseEntity<byte[]> renderHtml(
            @PathVariable String id,
            @RequestParam(value = "ticket", required = false) String ticket
    ) {
        if (!HtmlRenderService.isValidRenderId(id) || ticket == null || ticket.isBlank()) {
            throw ApiException.badRequest("渲染链接无效");
        }
        HtmlRenderService.TicketRecord record = htmlRenderService.verifyTicket(ticket, id);
        if (record == null) {
            throw ApiException.unauthorized("渲染链接已失效，请刷新重试");
        }
        String stored = htmlRenderService.readHtmlRender(record.threadId(), record.renderId());
        if (stored == null) {
            throw ApiException.notFound("可视化页面不存在");
        }
        String html = "mcp-app".equals(record.intent()) ? htmlRenderService.applyMcpAppBootstrap(stored) : stored;
        return ResponseEntity.ok()
                .header("Content-Security-Policy", HtmlRenderService.HTML_SANDBOX_CSP)
                .header("X-Content-Type-Options", "nosniff")
                .header(HttpHeaders.CACHE_CONTROL, "private, max-age=300")
                .contentType(new MediaType("text", "html", StandardCharsets.UTF_8))
                .body(html.getBytes(StandardCharsets.UTF_8));
    }
}
