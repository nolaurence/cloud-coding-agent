package cn.nolaurence.proxy.agent.runtime.render;

import cn.nolaurence.proxy.agent.persistence.entity.HtmlRenderEntity;
import cn.nolaurence.proxy.agent.persistence.mapper.HtmlRenderMapper;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.WebSocket;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 对应 apps/server/src/htmlRender.ts 与 packages/protocol/src/htmlRender.ts，
 * 管理可视化 HTML 页面预处理（Bootstrap 主题/高度自适应脚本注入、视口高度校验、本地工作区图片内联）、
 * 无头 Chromium 页面截图预检与响应式高度测量、持久化、票据签发校验及会话专属本地 cca_ui MCP Server。
 */
@Service
public class HtmlRenderService {

    private static final Logger log = LoggerFactory.getLogger(HtmlRenderService.class);

    public static final String CCA_UI_MCP_SERVER_NAME = "cca_ui";
    public static final String HTML_RENDER_TOOL_NAME = "html_render";
    public static final String HTML_PREVIEW_TOOL_NAME = "html_preview";

    public static final int HTML_RENDER_MIN_HEIGHT = 80;
    public static final int HTML_RENDER_MAX_HEIGHT = 2000;
    public static final int HTML_RENDER_MAX_FIT_HEIGHT = 20_000;
    public static final int HTML_RENDER_MAX_TITLE_LENGTH = 200;
    public static final int HTML_RENDER_COLUMN_WIDTH = 728;
    public static final List<Integer> HTML_RENDER_MEASURE_WIDTHS = List.of(360, 520, 728, 1000);

    public static final String HTML_SANDBOX_CSP = "sandbox allow-scripts allow-forms allow-popups allow-downloads";

    public static final String HTML_RENDER_SYSTEM_INSTRUCTIONS = String.join("\n",
            "## 可视化与生成式 UI（cca_ui）",
            "- 当用户请求图表、趋势对比、架构图、交互原型、仪表盘、对比卡片或可视化演示时，编写自包含 HTML（内联 <style> 与 <script>），可先用 `html_preview` 截图检查布局和控制台错误，再用 `html_render` 将成品直接内联展示在对话流中。",
            "- 不要为展示可视化页面启动本地开发服务器，也不要只把 HTML 写到磁盘而忽略 `html_render`。",
            "- 调用 `html_render` 后，页面已展示在最终回复上方，不要在正文里重复描述页面里已经展示的全部内容，只需补充关键结论或说明。",
            "- 如果用户明确要求导出可发送的图片文件（如 .png），生成文件并给出路径，不要改用 `html_render`。"
    );

    public static final String HTML_RENDER_THEME_GUIDE = String.join(" ",
            "Use theme CSS variables on :root instead of hardcoded light/dark colors:",
            "--background, --foreground, --muted, --muted-foreground, --card, --card-foreground, --popover, --secondary, --border, --input, --ring, --primary, --accent, --destructive, --warning, --success, --info, --code-background,",
            "--chart-1 to --chart-6, --radius, --font-sans, --font-mono.",
            "The host base stylesheet already sets background, text color, and fonts."
    );

    public static final String HTML_RENDER_LAYOUT_GUIDE = String.join(" ",
            "Frame width matches the reply column (~" + HTML_RENDER_COLUMN_WIDTH + "px desktop, ~360px mobile) on the thread background.",
            "Leave html, body, and the outer container without a page background, outer card border, banner title, or outer side padding.",
            "The host adds an 8px html gutter for focus rings and shadows; use fluid widths inside.",
            "Inner cards that need contrast should use var(--card), 16px padding, and var(--radius) border radius. Give charts explicit pixel heights.",
            "Let content determine height. Do not use vh/vb/vmax units or height:100% on html/body (rejected to prevent resize loops)."
    );

    private static final String PAGE_RULES =
            "Self-contained HTML with inline <style> and <script>. Local workspace images referenced by path are inlined as data URIs; remote URLs load directly.";

    private static final int MIB = 1024 * 1024;
    private static final int MAX_IMAGE_BYTES = 10 * MIB;
    private static final int MAX_PAGE_BYTES = 25 * MIB;
    private static final int MAX_INLINE_HTML_BYTES = 512 * 1024;
    private static final int MAX_MCP_REQUEST_BYTES = 2 * MIB;
    private static final int MIN_PREVIEW_WIDTH = 240;
    private static final int MAX_PREVIEW_WIDTH = 1600;
    private static final int MAX_CAPTURE_HEIGHT = 4000;
    private static final int MAX_CONSOLE_MESSAGES = 20;
    private static final int MAX_CONSOLE_TEXT_CHARS = 500;
    private static final long MEASURE_TIMEOUT_MS = 6_000L;
    private static final long PREVIEW_TIMEOUT_MS = 20_000L;

    private static final Pattern RENDER_ID_PATTERN = Pattern.compile("^[A-Za-z0-9_-]{8,128}$");
    private static final Pattern HTML_FILE_EXTENSION = Pattern.compile("\\.html?$", Pattern.CASE_INSENSITIVE);
    private static final Pattern HTML_DOCUMENT_START = Pattern.compile("^\\s*<(?:!doctype\\s+html|html)[\\s>]", Pattern.CASE_INSENSITIVE);

    private static final Pattern CSS_SOURCE = Pattern.compile(
            "<!--[\\s\\S]*?(?:-->|$)|<style\\b[^>]*(?:>|$)([\\s\\S]*?)(?:</style\\s*>|$)|\\sstyle\\s*=\\s*(?:\"([^\"]*)(?:\"|$)|'([^']*)(?:'|$)|([^\\s>]+))",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern VIEWPORT_HEIGHT_UNIT = Pattern.compile(
            "(?<![\\w.+/]|[\\w-]-)(?:\\d+(?:\\.\\d+)?|\\.\\d+)[sld]?v(?:h|b|max)(?![\\w-])",
            Pattern.CASE_INSENSITIVE
    );

    private static final Map<String, String> IMAGE_MIME_TYPES = Map.of(
            "png", "image/png",
            "jpg", "image/jpeg",
            "jpeg", "image/jpeg",
            "gif", "image/gif",
            "webp", "image/webp",
            "avif", "image/avif",
            "svg", "image/svg+xml",
            "bmp", "image/bmp",
            "ico", "image/x-icon"
    );

    private static final Pattern HTML_COMMENT_OR_RAW = Pattern.compile(
            "<!--(?:-?>|[\\s\\S]*?(?:--!?>|$))|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)(?=[\\s/>])(?:[^\"'<>]|\"[^\"]*(?:\"|$)|'[^']*(?:'|$))*(?:>|$)[\\s\\S]*?(?:</\\1(?=[\\s/>])(?:[^\"'<>]|\"[^\"]*(?:\"|$)|'[^']*(?:'|$))*(?:>|$)|$)|<plaintext(?=[\\s/>])[\\s\\S]*$|<[a-z!/](?:[^\"'<>]|\"[^\"]*(?:\"|$)|'[^']*(?:'|$))*(?:>|$)",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern LOCAL_IMAGE_PATTERN = Pattern.compile(
            "([\"'`])((?:/(?!/)|[a-z]:[\\\\/])(?:(?!\\1)[^\\r\\n]){0,2048}?\\.(?:png|jpg|jpeg|gif|webp|avif|svg|bmp|ico))\\1"
                    + "|url\\(\\s*((?:/(?!/)|[a-z]:[\\\\/])[^\\s\"'`()]{0,2048}?\\.(?:png|jpg|jpeg|gif|webp|avif|svg|bmp|ico))\\s*\\)",
            Pattern.CASE_INSENSITIVE
    );

    private static final Pattern BLANK_NON_MARKUP = Pattern.compile(
            "<!--[\\s\\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\\b[\\s\\S]*?(?:</\\1\\s*>|$)|<plaintext\\b[\\s\\S]*$",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern TEMPLATE_TAG = Pattern.compile(
            "<(/?)template(?:\\s(?:[^\"'<>]|\"[^\"]*\"|'[^']*')*)?/?>",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern META_CHARSET = Pattern.compile("<meta\\s[^<>]*charset", Pattern.CASE_INSENSITIVE);
    private static final Pattern META_VIEWPORT = Pattern.compile(
            "<meta\\s(?:[^\"'<>]|\"[^\"]*\"|'[^']*')*name\\s*=\\s*[\"']?viewport",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern HEAD_OPEN = Pattern.compile("<head(?:\\s(?:[^\"'<>]|\"[^\"]*\"|'[^']*')*)?>", Pattern.CASE_INSENSITIVE);
    private static final Pattern HTML_OPEN = Pattern.compile("<html(?:\\s(?:[^\"'<>]|\"[^\"]*\"|'[^']*')*)?>", Pattern.CASE_INSENSITIVE);
    private static final Pattern DOCTYPE_OPEN = Pattern.compile("^\\s*<!doctype[^>]*>", Pattern.CASE_INSENSITIVE);

    private static final Map<String, String> DEFAULT_LIGHT_VARIABLES = createLightThemeVariables();
    private static final Map<String, String> DEFAULT_DARK_VARIABLES = createDarkThemeVariables();

    private static final String BASE_CSS =
            "html{box-sizing:border-box;padding:8px;background:var(--background);color:var(--foreground);font-family:var(--font-sans);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;scrollbar-width:none}"
                    + "html::-webkit-scrollbar{display:none}body{margin:0}code,kbd,pre,samp{font-family:var(--font-mono)}"
                    + ":where(:focus-visible){outline:2px solid var(--ring)}:focus-visible{outline-width:2px!important;outline-offset:-2px!important}"
                    + ":where(img:not(a[href] img,button img)){cursor:zoom-in}";

    private static final String CONTAINED_SCROLL_INTO_VIEW =
            "Element.prototype.scrollIntoView=function(v){var o=v!==null&&(typeof v===\"object\"||typeof v===\"function\")?v:{block:v===undefined||v===null||v?\"start\":\"end\"},B=o.block||\"start\",I=o.inline||\"nearest\",H=o.behavior||\"auto\",m=function(z){return parseFloat(z)||0;},g=getComputedStyle(this),r=this.getBoundingClientRect(),t=r.top-m(g.scrollMarginTop),b=r.bottom+m(g.scrollMarginBottom),l=r.left-m(g.scrollMarginLeft),R=r.right+m(g.scrollMarginRight),x=0,y=0,e=this,f=g.position===\"fixed\",d=function(a,z,lo,hi,k){var L=z-a>hi-lo;return k===\"start\"?a-lo:k===\"end\"?z-hi:k===\"center\"?(a+z-lo-hi)/2:a<lo&&z>hi?0:a<lo?L?z-hi:a-lo:z>hi?L?a-lo:z-hi:0;},w=function(top,left,c,s,go){var p=function(n){return m(s[\"scrollPadding\"+n]);},n=s.direction===\"rtl\"?c.clientWidth-c.scrollWidth:0,dy=d(t-y,b-y,top+p(\"Top\"),top+c.clientHeight-p(\"Bottom\"),B),dx=d(l-x,R-x,left+p(\"Left\"),left+c.clientWidth-p(\"Right\"),I);dy=Math.max(-c.scrollTop,Math.min(c.scrollHeight-c.clientHeight-c.scrollTop,dy));dx=Math.max(n-c.scrollLeft,Math.min(n+c.scrollWidth-c.clientWidth-c.scrollLeft,dx));if(dx||dy)go({left:dx,top:dy,behavior:H});x+=dx;y+=dy;},u=document.scrollingElement||document.documentElement;while(!f){e=e.parentElement||(e.getRootNode&&e.getRootNode().host);if(!e)break;if(e===u||e===document.documentElement)continue;var h=getComputedStyle(document.documentElement),s=getComputedStyle(e),c=e.getBoundingClientRect();if(e===document.body&&h.overflowX+h.overflowY===\"visiblevisible\")continue;if(/auto|scroll|hidden/.test(s.overflowX+s.overflowY))w(c.top+e.clientTop,c.left+e.clientLeft,e,s,e.scrollBy.bind(e));f=s.position===\"fixed\";}if(!f)w(0,0,u,getComputedStyle(u),window.scrollBy.bind(window));};";

    private static final String BOOTSTRAP_SCRIPT =
            "(function(){var s=document.getElementById(\"cca-theme\"),n=0,P=/[#&]cca-contain-scroll(?:&|$)/.test(location.hash);if(!s)return;"
                    + "var b=\"" + BASE_CSS + "\";"
                    + "function a(t){if(!t||typeof t!==\"object\"||!t.variables||typeof t.variables!==\"object\")return;var c=\":root{color-scheme:\"+(t.appearance===\"light\"?\"light\":\"dark\")+\";\";for(var k in t.variables){if(/^--[a-z0-9-]+$/.test(k))c+=k+\":\"+String(t.variables[k]).replace(/[;{}<>]/g,\"\")+\";\";}s.textContent=c+\"}\"+b;}"
                    + "try{var m=/[#&]cca-theme=([^&]*)/.exec(location.hash);if(m){a(JSON.parse(decodeURIComponent(m[1])));history.replaceState(history.state,\"\",location.pathname+location.search);}}catch(e){}"
                    + "window.addEventListener(\"message\",function(e){var d=e.data,p=d&&d.params;if(d&&d.jsonrpc===\"2.0\"&&d.method===\"ui/notifications/host-context-changed\"&&p&&p.styles)a({appearance:p.theme,variables:p.styles.variables});});"
                    + "document.addEventListener(\"click\",function(e){var l=e.isTrusted?e.composedPath().find(function(t){return t&&t.matches&&t.matches(\"a[href]\");}):null,u;if(!l)return;try{u=new URL(l.getAttribute(\"href\"),document.baseURI);}catch(x){return;}if(!/^https?:$/.test(u.protocol)||u.href.split(\"#\")[0]===location.href.split(\"#\")[0])return;if(window.parent!==window){e.preventDefault();window.parent.postMessage({jsonrpc:\"2.0\",id:\"cca-link-\"+(++n),method:\"ui/open-link\",params:{url:u.href,metaKey:e.metaKey,ctrlKey:e.ctrlKey}},\"*\");}else{l.setAttribute(\"target\",\"_blank\");l.setAttribute(\"rel\",\"noopener\");}},true);"
                    + "if(window.parent!==window){if(P){" + CONTAINED_SCROLL_INTO_VIEW + "}"
                    + "var h,o,z=function(){var r=document.documentElement,v=Math.ceil(r.scrollHeight>r.clientHeight?r.scrollHeight:r.getBoundingClientRect().height);if(v===h)return;h=v;window.parent.postMessage({jsonrpc:\"2.0\",method:\"ui/notifications/size-changed\",params:{height:v}},\"*\");};"
                    + "if(window.ResizeObserver){o=new ResizeObserver(z);o.observe(document.documentElement);}document.addEventListener(\"DOMContentLoaded\",function(){if(o&&document.body)o.observe(document.body);z();});window.addEventListener(\"load\",z);"
                    + "window.addEventListener(\"click\",function(e){var t=e.composedPath()[0],u;if(!e.isTrusted||e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||!t||t.tagName!==\"IMG\"||t.closest(\"a[href],button\"))return;u=t.currentSrc||t.src;if(u)setTimeout(function(){var g=[],i=-1;if(e.defaultPrevented)return;Array.prototype.forEach.call(document.images,function(m){var v=m.currentSrc||m.src;if(!v||m.closest(\"a[href],button\"))return;if(m===t)i=g.length;g.push({src:v,name:m.alt||m.title||\"\"});});window.parent.postMessage({jsonrpc:\"2.0\",method:\"cca/notifications/open-image\",params:{src:u,name:t.alt||t.title||\"\",images:g,index:i}},\"*\");});});}})();";

    private static final String PREVIEW_PAGE_URL = "http://cca-render.localhost/page.html";
    private static final Set<String> SUPPORTED_MCP_PROTOCOLS = Set.of("2025-11-25", "2025-06-18", "2025-03-26");

    private static final long TICKET_TTL_MS = 15L * 60 * 1000;
    private static final int MAX_TICKETS = 4096;
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final Semaphore PREVIEW_SLOTS = new Semaphore(2);

    private final HtmlRenderMapper mapper;
    private final ObjectMapper objectMapper;
    private final Map<String, TicketRecord> tickets = new ConcurrentHashMap<>();
    private final HttpClient httpClient = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3))
            .build();

    public record TicketRecord(String threadId, String renderId, String intent, long expiresAt) {
    }

    public record IssuedTicket(String ticket, String url, long expiresAt) {
    }

    public record PreparedHtmlRender(String html, List<String> missingImages) {
    }

    public record HtmlPreviewConsoleMessage(String level, String text) {
    }

    public record HtmlPreviewResult(
            int width,
            int contentHeight,
            int capturedHeight,
            List<HtmlPreviewConsoleMessage> consoleMessages,
            List<String> missingImages,
            String pngBase64
    ) {
    }

    public interface McpServerHandle extends AutoCloseable {
        String url();

        String token();

        @Override
        void close();
    }

    public HtmlRenderService(HtmlRenderMapper mapper, ObjectMapper objectMapper) {
        this.mapper = mapper;
        this.objectMapper = objectMapper;
    }

    public static boolean isValidRenderId(String id) {
        return id != null && RENDER_ID_PATTERN.matcher(id).matches();
    }

    public static int clampHtmlRenderHeight(double height) {
        if (!Double.isFinite(height)) {
            return 320;
        }
        int rounded = (int) Math.round(height);
        return Math.min(HTML_RENDER_MAX_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, rounded));
    }

    public String createRenderId() {
        return createRenderId("render");
    }

    public String createRenderId(String prefix) {
        byte[] raw = new byte[12];
        RANDOM.nextBytes(raw);
        return prefix + "_" + HexFormat.of().formatHex(raw);
    }

    public String saveHtmlRender(String threadId, String renderId, String html) {
        String id = isValidRenderId(renderId) ? renderId : createRenderId("render");
        mapper.upsert(new HtmlRenderEntity(threadId, id, html, System.currentTimeMillis()));
        return id;
    }

    public boolean hasHtmlRender(String threadId, String renderId) {
        return mapper.countById(threadId, renderId) > 0;
    }

    public String readHtmlRender(String threadId, String renderId) {
        HtmlRenderEntity entity = mapper.selectById(threadId, renderId);
        return entity != null ? entity.getHtml() : null;
    }

    public void copyThreadHtmlRenders(String sourceThreadId, String destThreadId) {
        List<HtmlRenderEntity> rows = mapper.selectByThreadId(sourceThreadId);
        for (HtmlRenderEntity row : rows) {
            mapper.upsert(new HtmlRenderEntity(destThreadId, row.getRenderId(), row.getHtml(), row.getCreatedAt()));
        }
    }

    public void deleteThreadHtmlRenders(String threadId) {
        mapper.deleteByThreadId(threadId);
    }

    public IssuedTicket issueTicket(String threadId, String renderId, String intent) {
        long now = System.currentTimeMillis();
        if (tickets.size() >= MAX_TICKETS) {
            tickets.entrySet().removeIf(e -> e.getValue().expiresAt() <= now);
        }
        byte[] raw = new byte[24];
        RANDOM.nextBytes(raw);
        String ticket = Base64.getUrlEncoder().withoutPadding().encodeToString(raw);
        long expiresAt = now + TICKET_TTL_MS;
        String effectiveIntent = "mcp-app".equals(intent) ? "mcp-app" : "html-render";
        tickets.put(ticket, new TicketRecord(threadId, renderId, effectiveIntent, expiresAt));
        String url = "/api/html-renders/" + URLEncoder.encode(renderId, StandardCharsets.UTF_8)
                + "?ticket=" + URLEncoder.encode(ticket, StandardCharsets.UTF_8);
        return new IssuedTicket(ticket, url, expiresAt);
    }

    public TicketRecord verifyTicket(String ticket, String renderId) {
        if (ticket == null || ticket.isBlank()) {
            return null;
        }
        TicketRecord record = tickets.get(ticket);
        if (record == null) {
            return null;
        }
        if (record.expiresAt() < System.currentTimeMillis()) {
            tickets.remove(ticket);
            return null;
        }
        return record.renderId().equals(renderId) ? record : null;
    }

    public String applyMcpAppBootstrap(String rawHtml) {
        String bootstrap = "<script>window.__CCA_MCP_APP__=true;</script>";
        int headIdx = rawHtml.toLowerCase(Locale.ROOT).indexOf("<head>");
        if (headIdx >= 0) {
            return rawHtml.substring(0, headIdx + 6) + bootstrap + rawHtml.substring(headIdx + 6);
        }
        return bootstrap + rawHtml;
    }

    // --- HTML Bootstrap, Viewport Validation & Local Image Inlining ---

    public static String injectHtmlRenderBootstrap(String html) {
        if (html.contains("id=\"cca-theme\"")) {
            return html;
        }
        String scan = blankNonMarkup(html);
        String markup = bootstrapMarkup(scan);

        Matcher headMatcher = HEAD_OPEN.matcher(scan);
        if (headMatcher.find()) {
            int at = headMatcher.end();
            return html.substring(0, at) + markup + html.substring(at);
        }
        Matcher htmlMatcher = HTML_OPEN.matcher(scan);
        if (htmlMatcher.find()) {
            int at = htmlMatcher.end();
            return html.substring(0, at) + "<head>" + markup + "</head>" + html.substring(at);
        }
        Matcher doctypeMatcher = DOCTYPE_OPEN.matcher(html);
        if (doctypeMatcher.find()) {
            int at = doctypeMatcher.end();
            return html.substring(0, at) + "<head>" + markup + "</head>" + html.substring(at);
        }
        return "<!doctype html><head>" + markup + "</head>" + html;
    }

    public static void rejectViewportHeight(String html) {
        Matcher m = CSS_SOURCE.matcher(html);
        while (m.find()) {
            String css = m.group(1);
            if (css == null) css = m.group(2);
            if (css == null) css = m.group(3);
            if (css == null) css = m.group(4);
            if (css == null || css.isEmpty()) {
                continue;
            }
            Matcher vh = VIEWPORT_HEIGHT_UNIT.matcher(css);
            if (vh.find()) {
                throw new IllegalArgumentException(
                        "页面使用了视口高度单位（" + vh.group() + "）。内联容器会自动跟随内容调整高度，使用 vh/vb/vmax 会导致无限增高循环；请改由内容撑开或使用固定像素高度。"
                );
            }
        }
    }

    public PreparedHtmlRender prepareHtmlRender(
            String html,
            String filePath,
            Path workspaceRoot,
            boolean allowMissingImages
    ) throws IOException {
        boolean hasHtml = html != null && !html.trim().isEmpty();
        boolean hasPath = filePath != null && !filePath.trim().isEmpty();
        if (hasHtml == hasPath) {
            throw new IllegalArgumentException("请仅传入 html 或 path 中的一项");
        }
        String rawHtml = hasPath
                ? readWorkspaceHtmlFile(filePath, workspaceRoot)
                : html;
        if (hasHtml && rawHtml.getBytes(StandardCharsets.UTF_8).length > MAX_INLINE_HTML_BYTES) {
            throw new IllegalArgumentException("内联 html 不能超过 512 KiB，较大页面请写入工作区 .html 文件并传 path");
        }
        rejectViewportHeight(rawHtml);
        String bootstrapped = injectHtmlRenderBootstrap(rawHtml);
        PreparedHtmlRender inlined = inlineLocalImages(bootstrapped, workspaceRoot);
        if (!allowMissingImages && !inlined.missingImages().isEmpty()) {
            throw new IllegalArgumentException(
                    "以下本地图片无法读取（需位于当前工作区且为有效图片）：" + String.join(", ", inlined.missingImages())
            );
        }
        return inlined;
    }

    public String readWorkspaceHtmlFile(String filePath, Path workspaceRoot) throws IOException {
        String trimmed = filePath == null ? "" : filePath.trim();
        if (trimmed.isEmpty()) {
            throw new IllegalArgumentException("HTML 文件路径不能为空");
        }
        if (workspaceRoot == null || !Files.exists(workspaceRoot)) {
            throw new IllegalArgumentException("工作区目录不存在");
        }
        Path realRoot = workspaceRoot.toRealPath();
        Path candidate = Path.of(trimmed);
        if (!candidate.isAbsolute()) {
            candidate = realRoot.resolve(candidate);
        }
        Path realPath;
        try {
            realPath = candidate.toRealPath();
        } catch (IOException ex) {
            throw new IllegalArgumentException("无法读取 HTML 文件：" + trimmed);
        }
        if (!isInsideRoot(realRoot, realPath)) {
            throw new IllegalArgumentException("HTML 文件必须位于当前工作区内");
        }
        if (!HTML_FILE_EXTENSION.matcher(realPath.getFileName().toString()).find()) {
            throw new IllegalArgumentException("仅支持读取 .html 或 .htm 文件");
        }
        if (!Files.isRegularFile(realPath)) {
            throw new IllegalArgumentException("不是普通文件：" + trimmed);
        }
        if (Files.size(realPath) > MAX_PAGE_BYTES) {
            throw new IllegalArgumentException("HTML 文件超过 25 MiB 上限");
        }
        String content = Files.readString(realPath, StandardCharsets.UTF_8);
        if (!HTML_DOCUMENT_START.matcher(content).find()) {
            throw new IllegalArgumentException("文件必须是以 <!doctype html> 或 <html> 开头的有效 HTML 文档");
        }
        return content;
    }

    private PreparedHtmlRender inlineLocalImages(String html, Path allowedRoot) throws IOException {
        List<ImageRef> refs = findLocalImages(html);
        if (refs.isEmpty()) {
            return new PreparedHtmlRender(html, List.of());
        }
        Path realRoot = (allowedRoot != null && Files.exists(allowedRoot)) ? allowedRoot.toRealPath() : null;
        Set<String> uniquePaths = new LinkedHashSet<>();
        for (ImageRef ref : refs) {
            uniquePaths.add(ref.rawPath());
        }
        Map<String, String> dataUris = new LinkedHashMap<>();
        List<String> missing = new ArrayList<>();
        long baseBytes = html.getBytes(StandardCharsets.UTF_8).length;
        long totalAddedBytes = 0L;

        for (String rawPath : uniquePaths) {
            if (realRoot == null) {
                missing.add(rawPath);
                continue;
            }
            String unescaped = unescapeWindowsPath(rawPath);
            Path realPath;
            try {
                realPath = Path.of(unescaped).toRealPath();
            } catch (Exception ex) {
                missing.add(rawPath);
                continue;
            }
            if (!isInsideRoot(realRoot, realPath) || !Files.isRegularFile(realPath)) {
                missing.add(rawPath);
                continue;
            }
            long size = Files.size(realPath);
            if (size > MAX_IMAGE_BYTES) {
                throw new IllegalArgumentException("本地图片过大（超过 10 MiB）：" + rawPath);
            }
            byte[] bytes = Files.readAllBytes(realPath);
            if (bytes.length > MAX_IMAGE_BYTES) {
                throw new IllegalArgumentException("本地图片过大（超过 10 MiB）：" + rawPath);
            }
            if (!isImageBytes(bytes)) {
                missing.add(rawPath);
                continue;
            }
            String dataUri = dataUriPrefix(rawPath) + Base64.getEncoder().encodeToString(bytes);
            totalAddedBytes += dataUri.length();
            if (baseBytes + totalAddedBytes > MAX_PAGE_BYTES) {
                throw new IllegalArgumentException("内联图片后页面超过 25 MiB 上限，请缩小图片体积");
            }
            dataUris.put(rawPath, dataUri);
        }

        StringBuilder sb = new StringBuilder(html.length() + (int) Math.min(totalAddedBytes, 4 * MIB));
        int cursor = 0;
        for (ImageRef ref : refs) {
            String dataUri = dataUris.get(ref.rawPath());
            if (dataUri == null) {
                continue;
            }
            sb.append(html, cursor, ref.start()).append(dataUri);
            cursor = ref.end();
        }
        sb.append(html.substring(cursor));
        String inlined = sb.toString();
        if (inlined.getBytes(StandardCharsets.UTF_8).length > MAX_PAGE_BYTES) {
            throw new IllegalArgumentException("页面超过 25 MiB 上限");
        }
        return new PreparedHtmlRender(inlined, missing);
    }

    private record ImageRef(int start, int end, String rawPath) {
    }

    private static List<ImageRef> findLocalImages(String html) {
        StringBuilder masked = new StringBuilder(html);
        Matcher commentMatcher = HTML_COMMENT_OR_RAW.matcher(html);
        while (commentMatcher.find()) {
            String group = commentMatcher.group();
            if (group.startsWith("<!--")) {
                for (int i = commentMatcher.start(); i < commentMatcher.end(); i++) {
                    char ch = masked.charAt(i);
                    if (ch != '\r' && ch != '\n') {
                        masked.setCharAt(i, ' ');
                    }
                }
            }
        }
        List<ImageRef> refs = new ArrayList<>();
        Matcher m = LOCAL_IMAGE_PATTERN.matcher(masked);
        while (m.find()) {
            int g = m.group(2) != null ? 2 : (m.group(3) != null ? 3 : -1);
            if (g > 0) {
                int s = m.start(g);
                int e = m.end(g);
                refs.add(new ImageRef(s, e, html.substring(s, e)));
            }
        }
        return refs;
    }

    private static boolean isInsideRoot(Path realRoot, Path realTarget) {
        return realTarget.equals(realRoot) || realTarget.startsWith(realRoot);
    }

    private static String unescapeWindowsPath(String ref) {
        if (ref.length() >= 2 && Character.isLetter(ref.charAt(0)) && ref.charAt(1) == ':') {
            return ref.replace("\\\\", "\\");
        }
        return ref;
    }

    private static String dataUriPrefix(String filePath) {
        int dot = filePath.lastIndexOf('.');
        String ext = dot >= 0 ? filePath.substring(dot + 1).toLowerCase(Locale.ROOT) : "";
        String mime = IMAGE_MIME_TYPES.getOrDefault(ext, "application/octet-stream");
        return "data:" + mime + ";base64,";
    }

    private static boolean isImageBytes(byte[] bytes) {
        if (bytes.length >= 4) {
            // PNG: 89 50 4E 47
            if ((bytes[0] & 0xFF) == 0x89 && bytes[1] == 'P' && bytes[2] == 'N' && bytes[3] == 'G') return true;
            // JPEG: FF D8 FF
            if ((bytes[0] & 0xFF) == 0xFF && (bytes[1] & 0xFF) == 0xD8 && (bytes[2] & 0xFF) == 0xFF) return true;
            // GIF8
            if (bytes[0] == 'G' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == '8') return true;
            // ICO: 00 00 01 00
            if (bytes[0] == 0 && bytes[1] == 0 && bytes[2] == 1 && bytes[3] == 0) return true;
        }
        if (bytes.length >= 10 && bytes[0] == 'B' && bytes[1] == 'M'
                && bytes[6] == 0 && bytes[7] == 0 && bytes[8] == 0 && bytes[9] == 0) {
            return true;
        }
        if (bytes.length >= 12) {
            if (bytes[0] == 'R' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == 'F'
                    && bytes[8] == 'W' && bytes[9] == 'E' && bytes[10] == 'B' && bytes[11] == 'P') {
                return true;
            }
            String box = new String(bytes, 4, 8, StandardCharsets.ISO_8859_1);
            if ("ftypavif".equals(box) || "ftypavis".equals(box) || "ftypmif1".equals(box)) {
                return true;
            }
        }
        String headText = new String(bytes, 0, Math.min(bytes.length, 4096), StandardCharsets.UTF_8);
        return hasSvgRoot(headText);
    }

    private static boolean hasSvgRoot(String text) {
        int at = 0;
        int len = text.length();
        while (at >= 0 && at < len) {
            while (at < len && Character.isWhitespace(text.charAt(at))) at++;
            if (at >= len) return false;
            if (text.startsWith("<?", at)) {
                int end = text.indexOf("?>", at + 2);
                at = end < 0 ? -1 : end + 2;
            } else if (text.startsWith("<!--", at)) {
                int end = text.indexOf("-->", at + 4);
                at = end < 0 ? -1 : end + 3;
            } else if (len - at >= 9 && text.substring(at, at + 9).equalsIgnoreCase("<!doctype")) {
                at = afterDoctype(text, at + 9);
            } else {
                if (len - at < 4 || !text.substring(at, at + 4).equals("<svg")) {
                    return false;
                }
                if (len - at == 4) return true;
                char next = text.charAt(at + 4);
                return next == ' ' || next == '\t' || next == '\r' || next == '\n' || next == '/' || next == '>';
            }
        }
        return false;
    }

    private static int afterDoctype(String text, int from) {
        boolean inSubset = false;
        int at = from;
        int len = text.length();
        while (at >= 0 && at < len) {
            char ch = text.charAt(at);
            if (ch == '"' || ch == '\'') {
                int next = text.indexOf(ch, at + 1);
                at = next < 0 ? -1 : next + 1;
            } else if (inSubset && text.startsWith("<!--", at)) {
                int next = text.indexOf("-->", at + 4);
                at = next < 0 ? -1 : next + 3;
            } else if (inSubset && text.startsWith("<?", at)) {
                int next = text.indexOf("?>", at + 2);
                at = next < 0 ? -1 : next + 2;
            } else if (ch == '>' && !inSubset) {
                return at + 1;
            } else {
                if (ch == '[') inSubset = true;
                else if (ch == ']') inSubset = false;
                at++;
            }
        }
        return -1;
    }

    private static String blankNonMarkup(String html) {
        StringBuilder scan = new StringBuilder(html);
        Matcher raw = BLANK_NON_MARKUP.matcher(html);
        while (raw.find()) {
            for (int i = raw.start(); i < raw.end(); i++) {
                scan.setCharAt(i, ' ');
            }
        }
        String intermediate = scan.toString();
        Matcher tmpl = TEMPLATE_TAG.matcher(intermediate);
        int depth = 0;
        int start = 0;
        while (tmpl.find()) {
            boolean closing = "/".equals(tmpl.group(1));
            if (!closing) {
                if (depth++ == 0) {
                    start = tmpl.start();
                }
            } else if (depth > 0 && --depth == 0) {
                for (int i = start; i < tmpl.end(); i++) {
                    scan.setCharAt(i, ' ');
                }
            }
        }
        if (depth > 0) {
            for (int i = start; i < scan.length(); i++) {
                scan.setCharAt(i, ' ');
            }
        }
        return scan.toString();
    }

    private static String bootstrapMarkup(String scan) {
        String headSlice = scan.substring(0, Math.min(4096, scan.length()));
        boolean hasCharset = META_CHARSET.matcher(headSlice).find();
        boolean hasViewport = META_VIEWPORT.matcher(scan).find();
        String defaultCss = rootRule("dark", DEFAULT_DARK_VARIABLES)
                + "@media (prefers-color-scheme: light){" + rootRule("light", DEFAULT_LIGHT_VARIABLES) + "}"
                + BASE_CSS;
        StringBuilder sb = new StringBuilder();
        if (!hasCharset) {
            sb.append("<meta charset=\"utf-8\">");
        }
        if (!hasViewport) {
            sb.append("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">");
        }
        sb.append("<style id=\"cca-theme\">").append(defaultCss).append("</style>");
        sb.append("<script>").append(BOOTSTRAP_SCRIPT).append("</script>");
        return sb.toString();
    }

    private static String rootRule(String appearance, Map<String, String> variables) {
        StringBuilder sb = new StringBuilder(":root{color-scheme:").append(appearance).append(';');
        variables.forEach((k, v) -> sb.append(k).append(':').append(v).append(';'));
        sb.append('}');
        return sb.toString();
    }

    private String themeFragment(String appearance) {
        try {
            Map<String, Object> theme = Map.of(
                    "appearance", appearance,
                    "variables", "light".equals(appearance) ? DEFAULT_LIGHT_VARIABLES : DEFAULT_DARK_VARIABLES
            );
            String json = objectMapper.writeValueAsString(theme);
            return "#cca-theme=" + URLEncoder.encode(json, StandardCharsets.UTF_8).replace("+", "%20");
        } catch (Exception ex) {
            return "";
        }
    }

    // --- Headless Chromium CDP Preview & Responsive Height Measurement ---

    public static String findChromiumExecutable() {
        for (String envKey : List.of("CCA_CHROMIUM_PATH", "CHROME_PATH", "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH", "BROWSER_EXECUTABLE_PATH")) {
            String val = System.getenv(envKey);
            if (val != null && !val.isBlank() && Files.isRegularFile(Path.of(val.trim()))) {
                return val.trim();
            }
        }
        String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
        List<String> candidates;
        if (os.contains("win")) {
            candidates = List.of(
                    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
                    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
                    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
                    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
            );
        } else if (os.contains("mac")) {
            candidates = List.of(
                    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                    "/Applications/Chromium.app/Contents/MacOS/Chromium",
                    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
            );
        } else {
            candidates = List.of(
                    "/usr/bin/chromium",
                    "/usr/bin/chromium-browser",
                    "/usr/bin/google-chrome",
                    "/usr/bin/google-chrome-stable"
            );
        }
        for (String candidate : candidates) {
            if (Files.isRegularFile(Path.of(candidate))) {
                return candidate;
            }
        }
        return null;
    }

    public HtmlPreviewResult previewHtmlPage(
            String html,
            String filePath,
            Path workspaceRoot,
            Integer requestedWidth,
            String requestedAppearance
    ) throws Exception {
        int width = Math.min(
                MAX_PREVIEW_WIDTH,
                Math.max(MIN_PREVIEW_WIDTH, requestedWidth != null ? requestedWidth : HTML_RENDER_COLUMN_WIDTH)
        );
        String appearance = "light".equals(requestedAppearance) ? "light" : "dark";
        PreparedHtmlRender prepared = prepareHtmlRender(html, filePath, workspaceRoot, true);
        String targetUrl = PREVIEW_PAGE_URL + themeFragment(appearance);

        String chromeBin = findChromiumExecutable();
        if (chromeBin == null) {
            throw new IllegalStateException("无法启动无头 Chromium 进行页面预览（请安装 Chromium 或设置 CCA_CHROMIUM_PATH）");
        }

        if (!PREVIEW_SLOTS.tryAcquire(PREVIEW_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
            throw new IllegalStateException("页面预览并发繁忙，请稍后重试");
        }
        try (CdpSession cdp = CdpSession.launch(chromeBin, prepared.html(), objectMapper, httpClient)) {
            cdp.setViewport(width, 800, appearance);
            cdp.navigateAndWaitLoad(targetUrl, PREVIEW_TIMEOUT_MS);
            int contentHeight = cdp.settleAndMeasureHeight();
            int capturedHeight = Math.min(MAX_CAPTURE_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, contentHeight));
            cdp.setViewport(width, capturedHeight, appearance);
            cdp.settleAndMeasureHeight();
            String pngBase64 = cdp.captureScreenshotPng(width, capturedHeight);
            return new HtmlPreviewResult(
                    width,
                    contentHeight,
                    capturedHeight,
                    cdp.consoleMessages(),
                    prepared.missingImages(),
                    pngBase64
            );
        } finally {
            PREVIEW_SLOTS.release();
        }
    }

    public List<List<Integer>> measureHtmlHeights(String preparedHtml) {
        String chromeBin = findChromiumExecutable();
        if (chromeBin == null) {
            return null;
        }
        CompletableFuture<List<List<Integer>>> task = CompletableFuture.supplyAsync(() -> {
            boolean acquired = false;
            try {
                acquired = PREVIEW_SLOTS.tryAcquire(MEASURE_TIMEOUT_MS, TimeUnit.MILLISECONDS);
                if (!acquired) {
                    return null;
                }
                try (CdpSession cdp = CdpSession.launch(chromeBin, preparedHtml, objectMapper, httpClient)) {
                    cdp.setViewport(HTML_RENDER_COLUMN_WIDTH, 800, "dark");
                    cdp.navigateAndWaitLoad(PREVIEW_PAGE_URL + themeFragment("dark"), MEASURE_TIMEOUT_MS);
                    List<List<Integer>> results = new ArrayList<>();
                    for (int width : HTML_RENDER_MEASURE_WIDTHS) {
                        cdp.setViewport(width, 800, "dark");
                        int measured = cdp.settleAndMeasureHeight();
                        results.add(List.of(width, clampHtmlRenderHeight(measured)));
                    }
                    results.sort(Comparator.comparingInt(pair -> pair.get(0)));
                    return results;
                }
            } catch (Exception ex) {
                log.debug("measureHtmlHeights skipped: {}", ex.getMessage());
                return null;
            } finally {
                if (acquired) {
                    PREVIEW_SLOTS.release();
                }
            }
        });
        try {
            return task.get(MEASURE_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (Exception ex) {
            task.cancel(true);
            return null;
        }
    }

    static boolean isSafePublicHttpUrl(String rawUrl) {
        try {
            URI uri = URI.create(rawUrl);
            String scheme = uri.getScheme();
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
                return false;
            }
            String host = uri.getHost();
            if (host == null || host.isBlank()) {
                return false;
            }
            String lowerHost = host.toLowerCase(Locale.ROOT);
            if ("localhost".equals(lowerHost) || lowerHost.endsWith(".localhost") || lowerHost.endsWith(".local")) {
                return false;
            }
            InetAddress[] addrs = InetAddress.getAllByName(host);
            if (addrs.length == 0) {
                return false;
            }
            for (InetAddress addr : addrs) {
                if (addr.isAnyLocalAddress()
                        || addr.isLoopbackAddress()
                        || addr.isLinkLocalAddress()
                        || addr.isSiteLocalAddress()
                        || addr.isMulticastAddress()) {
                    return false;
                }
                byte[] b = addr.getAddress();
                if (b.length == 4) {
                    int b0 = b[0] & 0xFF;
                    int b1 = b[1] & 0xFF;
                    // 0.0.0.0/8 or 100.64.0.0/10 (CGNAT) or 169.254.0.0/16
                    if (b0 == 0 || (b0 == 100 && (b1 >= 64 && b1 <= 127)) || (b0 == 169 && b1 == 254)) {
                        return false;
                    }
                } else if (addr instanceof Inet6Address && b.length == 16) {
                    int first = b[0] & 0xFE;
                    // fc00::/7 unique local IPv6
                    if (first == 0xFC) {
                        return false;
                    }
                }
            }
            return true;
        } catch (Exception ex) {
            return false;
        }
    }

    private static final class CdpSession implements AutoCloseable {
        private final Process process;
        private final Path userDataDir;
        private final ObjectMapper objectMapper;
        private final ExecutorService callbackExecutor;
        private final AtomicInteger nextId = new AtomicInteger(0);
        private final Map<Integer, CompletableFuture<JsonNode>> pending = new ConcurrentHashMap<>();
        private final List<HtmlPreviewConsoleMessage> consoleMessages = new CopyOnWriteArrayList<>();
        private volatile CompletableFuture<Void> loadFired = new CompletableFuture<>();
        private WebSocket webSocket;

        private CdpSession(Process process, Path userDataDir, ObjectMapper objectMapper, ExecutorService callbackExecutor) {
            this.process = process;
            this.userDataDir = userDataDir;
            this.objectMapper = objectMapper;
            this.callbackExecutor = callbackExecutor;
        }

        static CdpSession launch(String chromeBin, String preparedHtml, ObjectMapper objectMapper, HttpClient httpClient) throws Exception {
            int debugPort;
            try (ServerSocket ss = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
                debugPort = ss.getLocalPort();
            }
            Path userDataDir = Files.createTempDirectory("cca-html-preview-");
            ExecutorService executor = Executors.newCachedThreadPool(r -> {
                Thread t = new Thread(r, "cca-cdp-worker");
                t.setDaemon(true);
                return t;
            });
            ProcessBuilder pb = new ProcessBuilder(
                    chromeBin,
                    "--headless",
                    "--no-sandbox",
                    "--disable-setuid-sandbox",
                    "--disable-dev-shm-usage",
                    "--disable-gpu",
                    "--disable-extensions",
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--remote-debugging-address=127.0.0.1",
                    "--remote-debugging-port=" + debugPort,
                    "--user-data-dir=" + userDataDir.toAbsolutePath(),
                    "about:blank"
            );
            pb.redirectErrorStream(true);
            Process proc = pb.start();
            // Drain stdout/stderr so pipe buffer never blocks Chromium
            executor.submit(() -> {
                try (InputStream is = proc.getInputStream()) {
                    is.transferTo(OutputStream.nullOutputStream());
                } catch (IOException ignored) {
                }
            });

            CdpSession session = new CdpSession(proc, userDataDir, objectMapper, executor);
            try {
                String wsUrl = waitForPageWsUrl(debugPort, objectMapper, httpClient);
                session.connectWebSocket(wsUrl, preparedHtml, httpClient);
                session.call("Page.enable", Map.of());
                session.call("Runtime.enable", Map.of());
                session.call("Log.enable", Map.of());
                session.call("Fetch.enable", Map.of("patterns", List.of(Map.of("urlPattern", "*"))));
                return session;
            } catch (Exception ex) {
                session.close();
                throw ex;
            }
        }

        private static String waitForPageWsUrl(int debugPort, ObjectMapper objectMapper, HttpClient httpClient) throws Exception {
            URI listUri = URI.create("http://127.0.0.1:" + debugPort + "/json/list");
            long deadline = System.currentTimeMillis() + 6_000L;
            while (System.currentTimeMillis() < deadline) {
                try {
                    HttpRequest req = HttpRequest.newBuilder(listUri).timeout(Duration.ofSeconds(1)).GET().build();
                    HttpResponse<String> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString());
                    if (resp.statusCode() == 200) {
                        JsonNode arr = objectMapper.readTree(resp.body());
                        if (arr.isArray()) {
                            for (JsonNode target : arr) {
                                if ("page".equals(target.path("type").asText())) {
                                    String ws = target.path("webSocketDebuggerUrl").asText("");
                                    if (!ws.isEmpty()) {
                                        return ws;
                                    }
                                }
                            }
                        }
                    }
                } catch (Exception ignored) {
                    // wait for Chromium debug server
                }
                Thread.sleep(80);
            }
            throw new IllegalStateException("连接无头 Chromium 调试端口超时");
        }

        private void connectWebSocket(String wsUrl, String preparedHtml, HttpClient httpClient) throws Exception {
            String htmlBase64 = Base64.getEncoder().encodeToString(preparedHtml.getBytes(StandardCharsets.UTF_8));
            this.webSocket = httpClient.newWebSocketBuilder()
                    .connectTimeout(Duration.ofSeconds(5))
                    .buildAsync(URI.create(wsUrl), new WebSocket.Listener() {
                        private final StringBuilder buffer = new StringBuilder();

                        @Override
                        public CompletionStage<?> onText(WebSocket ws, CharSequence data, boolean last) {
                            buffer.append(data);
                            if (last) {
                                String payload = buffer.toString();
                                buffer.setLength(0);
                                handleCdpFrame(payload, htmlBase64);
                            }
                            ws.request(1);
                            return null;
                        }
                    })
                    .get(5, TimeUnit.SECONDS);
        }

        private void handleCdpFrame(String payload, String htmlBase64) {
            try {
                JsonNode msg = objectMapper.readTree(payload);
                if (msg.has("id") && msg.get("id").isInt()) {
                    CompletableFuture<JsonNode> fut = pending.remove(msg.get("id").asInt());
                    if (fut != null) {
                        if (msg.has("error")) {
                            fut.completeExceptionally(new IllegalStateException(msg.path("error").path("message").asText("CDP error")));
                        } else {
                            fut.complete(msg.path("result"));
                        }
                    }
                    return;
                }
                String method = msg.path("method").asText("");
                JsonNode params = msg.path("params");
                switch (method) {
                    case "Page.loadEventFired" -> loadFired.complete(null);
                    case "Fetch.requestPaused" -> {
                        String requestId = params.path("requestId").asText("");
                        String requestUrl = params.path("request").path("url").asText("");
                        callbackExecutor.submit(() -> handleInterceptedRequest(requestId, requestUrl, htmlBase64));
                    }
                    case "Runtime.consoleAPICalled" -> {
                        if (consoleMessages.size() < MAX_CONSOLE_MESSAGES) {
                            String level = mapConsoleLevel(params.path("type").asText("log"));
                            StringBuilder sb = new StringBuilder();
                            for (JsonNode arg : params.path("args")) {
                                if (!sb.isEmpty()) sb.append(' ');
                                sb.append(arg.has("value") ? arg.path("value").asText() : arg.path("description").asText(arg.toString()));
                            }
                            consoleMessages.add(new HtmlPreviewConsoleMessage(level, clipConsole(sb.toString())));
                        }
                    }
                    case "Runtime.exceptionThrown" -> {
                        if (consoleMessages.size() < MAX_CONSOLE_MESSAGES) {
                            JsonNode details = params.path("exceptionDetails");
                            String text = details.path("exception").path("description")
                                    .asText(details.path("text").asText("Uncaught Error"));
                            consoleMessages.add(new HtmlPreviewConsoleMessage("error", clipConsole(text)));
                        }
                    }
                    case "Log.entryAdded" -> {
                        if (consoleMessages.size() < MAX_CONSOLE_MESSAGES) {
                            JsonNode entry = params.path("entry");
                            String level = mapConsoleLevel(entry.path("level").asText("info"));
                            String text = entry.path("text").asText("");
                            if (!text.isEmpty()) {
                                consoleMessages.add(new HtmlPreviewConsoleMessage(level, clipConsole(text)));
                            }
                        }
                    }
                    default -> {
                    }
                }
            } catch (Exception ignored) {
            }
        }

        private void handleInterceptedRequest(String requestId, String requestUrl, String htmlBase64) {
            try {
                if (requestUrl.startsWith(PREVIEW_PAGE_URL)) {
                    call("Fetch.fulfillRequest", Map.of(
                            "requestId", requestId,
                            "responseCode", 200,
                            "responseHeaders", List.of(Map.of("name", "Content-Type", "value", "text/html; charset=utf-8")),
                            "body", htmlBase64
                    ));
                    return;
                }
                String lower = requestUrl.toLowerCase(Locale.ROOT);
                if (lower.startsWith("data:") || lower.startsWith("blob:") || isSafePublicHttpUrl(requestUrl)) {
                    call("Fetch.continueRequest", Map.of("requestId", requestId));
                } else {
                    call("Fetch.failRequest", Map.of("requestId", requestId, "errorReason", "BlockedByClient"));
                }
            } catch (Exception ignored) {
            }
        }

        void setViewport(int width, int height, String appearance) throws Exception {
            call("Emulation.setDeviceMetricsOverride", Map.of(
                    "width", width,
                    "height", height,
                    "deviceScaleFactor", 1,
                    "mobile", false
            ));
            call("Emulation.setEmulatedMedia", Map.of(
                    "features", List.of(Map.of("name", "prefers-color-scheme", "value", appearance))
            ));
        }

        void navigateAndWaitLoad(String url, long timeoutMs) throws Exception {
            this.loadFired = new CompletableFuture<>();
            call("Page.navigate", Map.of("url", url));
            loadFired.get(timeoutMs, TimeUnit.MILLISECONDS);
        }

        int settleAndMeasureHeight() throws Exception {
            String expr = "(async () => {"
                    + "try { if (document.fonts && document.fonts.ready) await document.fonts.ready; } catch (e) {}"
                    + "await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));"
                    + "const root = document.documentElement;"
                    + "const raw = root.scrollHeight > root.clientHeight ? root.scrollHeight : root.getBoundingClientRect().height;"
                    + "return Number.isFinite(raw) && raw > 0 ? Math.ceil(raw) : 320;"
                    + "})()";
            JsonNode res = call("Runtime.evaluate", Map.of(
                    "expression", expr,
                    "awaitPromise", true,
                    "returnByValue", true
            ));
            double val = res.path("result").path("value").asDouble(320);
            int height = Double.isFinite(val) && val > 0 ? (int) Math.ceil(val) : 320;
            return Math.max(HTML_RENDER_MIN_HEIGHT, Math.min(HTML_RENDER_MAX_FIT_HEIGHT, height));
        }

        String captureScreenshotPng(int width, int height) throws Exception {
            JsonNode res = call("Page.captureScreenshot", Map.of(
                    "format", "png",
                    "clip", Map.of("x", 0, "y", 0, "width", width, "height", height, "scale", 1)
            ));
            return res.path("data").asText("");
        }

        List<HtmlPreviewConsoleMessage> consoleMessages() {
            return List.copyOf(consoleMessages);
        }

        private synchronized CompletableFuture<JsonNode> sendAsync(String method, Map<String, Object> params) throws Exception {
            int id = nextId.incrementAndGet();
            CompletableFuture<JsonNode> fut = new CompletableFuture<>();
            pending.put(id, fut);
            String json = objectMapper.writeValueAsString(Map.of("id", id, "method", method, "params", params));
            webSocket.sendText(json, true).get(5, TimeUnit.SECONDS);
            return fut;
        }

        private JsonNode call(String method, Map<String, Object> params) throws Exception {
            return sendAsync(method, params).get(10, TimeUnit.SECONDS);
        }

        @Override
        public void close() {
            for (CompletableFuture<JsonNode> fut : pending.values()) {
                fut.cancel(true);
            }
            pending.clear();
            if (webSocket != null) {
                try {
                    webSocket.abort();
                } catch (Exception ignored) {
                }
            }
            if (process.isAlive()) {
                process.destroyForcibly();
                try {
                    process.waitFor(2, TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
            callbackExecutor.shutdownNow();
            deleteDirectoryQuietly(userDataDir);
        }
    }

    private static String clipConsole(String text) {
        if (text == null || text.length() <= MAX_CONSOLE_TEXT_CHARS) {
            return text != null ? text : "";
        }
        return text.substring(0, MAX_CONSOLE_TEXT_CHARS) + "…";
    }

    private static String mapConsoleLevel(String type) {
        if ("error".equalsIgnoreCase(type) || "assert".equalsIgnoreCase(type)) return "error";
        if ("warning".equalsIgnoreCase(type) || "warn".equalsIgnoreCase(type)) return "warning";
        if ("info".equalsIgnoreCase(type)) return "info";
        return "log";
    }

    private static void deleteDirectoryQuietly(Path dir) {
        if (dir == null || !Files.exists(dir)) {
            return;
        }
        try {
            Files.walkFileTree(dir, new SimpleFileVisitor<>() {
                @Override
                public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
                    Files.deleteIfExists(file);
                    return FileVisitResult.CONTINUE;
                }

                @Override
                public FileVisitResult postVisitDirectory(Path d, IOException exc) throws IOException {
                    Files.deleteIfExists(d);
                    return FileVisitResult.CONTINUE;
                }
            });
        } catch (IOException ignored) {
        }
    }

    // --- Built-in Streamable HTTP MCP Server for Codex & DSH ---

    /**
     * 启动会话专属本地 cca_ui MCP Server（带 Bearer Token 鉴权、完整 Schema、Bootstrap 注入与无头预览）。
     */
    public McpServerHandle startHtmlRenderMcpServer(
            String threadId,
            Path cwd,
            BooleanSupplier allowPathReadSupplier
    ) throws IOException {
        byte[] tokenBytes = new byte[32];
        RANDOM.nextBytes(tokenBytes);
        String token = HexFormat.of().formatHex(tokenBytes);
        return createMcpServerInternal(threadId, cwd, token, allowPathReadSupplier != null ? allowPathReadSupplier : () -> true);
    }

    /**
     * 兼容旧签名（无强制 Bearer 校验，默认允许工作区内读取）。
     */
    public HttpServer startLocalMcpServer(String threadId) throws IOException {
        InternalMcpHandle handle = createMcpServerInternal(threadId, Path.of(".").toAbsolutePath().normalize(), null, () -> true);
        return handle.server;
    }

    private InternalMcpHandle createMcpServerInternal(
            String threadId,
            Path cwd,
            String requiredToken,
            BooleanSupplier allowPathReadSupplier
    ) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        ExecutorService executor = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "cca-ui-mcp-" + threadId);
            t.setDaemon(true);
            return t;
        });
        server.setExecutor(executor);
        server.createContext("/mcp", exchange -> handleMcpExchange(exchange, threadId, cwd, requiredToken, allowPathReadSupplier));
        server.start();
        String url = "http://127.0.0.1:" + server.getAddress().getPort() + "/mcp";
        return new InternalMcpHandle(server, executor, url, requiredToken != null ? requiredToken : "");
    }

    private void handleMcpExchange(
            HttpExchange exchange,
            String threadId,
            Path cwd,
            String requiredToken,
            BooleanSupplier allowPathReadSupplier
    ) throws IOException {
        try {
            if (requiredToken != null && !requiredToken.isEmpty()) {
                String auth = exchange.getRequestHeaders().getFirst("Authorization");
                if (!("Bearer " + requiredToken).equals(auth)) {
                    exchange.sendResponseHeaders(401, -1);
                    return;
                }
            }
            String reqPath = exchange.getRequestURI() != null ? exchange.getRequestURI().getPath() : "";
            if (!"/mcp".equals(reqPath) || !"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
                exchange.sendResponseHeaders(405, -1);
                return;
            }
            byte[] body = readBoundedBody(exchange.getRequestBody(), MAX_MCP_REQUEST_BYTES);
            if (body == null) {
                exchange.sendResponseHeaders(413, -1);
                return;
            }
            JsonNode req = objectMapper.readTree(body);
            JsonNode idNode = req.get("id");
            // JSON-RPC 通知帧（如 notifications/initialized）无 id，按 Streamable HTTP MCP 规范返回 202 空响应
            if (idNode == null || idNode.isNull()) {
                exchange.sendResponseHeaders(202, -1);
                return;
            }

            String method = req.path("method").asText("");
            JsonNode params = req.path("params");
            switch (method) {
                case "initialize" -> {
                    String requested = params.path("protocolVersion").asText("");
                    String negotiated = SUPPORTED_MCP_PROTOCOLS.contains(requested) ? requested : "2025-03-26";
                    sendJsonRpcResult(exchange, idNode, Map.of(
                            "protocolVersion", negotiated,
                            "capabilities", Map.of("tools", Map.of()),
                            "serverInfo", Map.of("name", "cca-ui", "version", "1.0.0")
                    ));
                }
                case "ping" -> sendJsonRpcResult(exchange, idNode, Map.of());
                case "tools/list" -> sendJsonRpcResult(exchange, idNode, Map.of("tools", buildMcpToolsSchema()));
                case "tools/call" -> handleMcpToolCall(exchange, idNode, params, threadId, cwd, allowPathReadSupplier.getAsBoolean());
                default -> sendJsonRpcError(exchange, idNode, -32601, "Method not found: " + method);
            }
        } catch (Exception ex) {
            log.warn("cca_ui MCP request handling failed for thread {}: {}", threadId, ex.getMessage());
            byte[] err = objectMapper.writeValueAsBytes(Map.of(
                    "jsonrpc", "2.0",
                    "error", Map.of("code", -32603, "message", ex.getMessage() != null ? ex.getMessage() : "Internal error")
            ));
            exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
            exchange.sendResponseHeaders(500, err.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(err);
            }
        } finally {
            exchange.close();
        }
    }

    private void handleMcpToolCall(
            HttpExchange exchange,
            JsonNode idNode,
            JsonNode params,
            String threadId,
            Path cwd,
            boolean allowPathRead
    ) throws IOException {
        String toolName = params.path("name").asText("");
        JsonNode args = params.path("arguments");
        if (args == null || !args.isObject()) {
            args = objectMapper.createObjectNode();
        }
        try {
            String pathArg = args.has("path") && args.get("path").isTextual() ? args.get("path").asText() : null;
            if (pathArg != null && !pathArg.trim().isEmpty() && !allowPathRead) {
                throw new IllegalArgumentException("当前权限模式不允许通过 path 读取文件，请改为直接传入内联 html");
            }
            String htmlArg = args.has("html") && args.get("html").isTextual() ? args.get("html").asText() : null;

            if (HTML_PREVIEW_TOOL_NAME.equals(toolName)) {
                Integer width = args.has("width") && args.get("width").isNumber() ? args.get("width").asInt() : null;
                String appearance = args.has("appearance") && args.get("appearance").isTextual()
                        ? args.get("appearance").asText() : null;
                HtmlPreviewResult preview = previewHtmlPage(htmlArg, pathArg, cwd, width, appearance);
                Map<String, Object> summary = new LinkedHashMap<>();
                summary.put("width", preview.width());
                summary.put("contentHeight", preview.contentHeight());
                summary.put("capturedHeight", preview.capturedHeight());
                summary.put("consoleMessages", preview.consoleMessages());
                if (preview.missingImages() != null && !preview.missingImages().isEmpty()) {
                    summary.put("missingImages", preview.missingImages());
                }
                sendJsonRpcResult(exchange, idNode, Map.of(
                        "isError", false,
                        "content", List.of(
                                Map.of("type", "text", "text", objectMapper.writeValueAsString(summary)),
                                Map.of("type", "image", "mimeType", "image/png", "data", preview.pngBase64())
                        )
                ));
                return;
            }

            if (HTML_RENDER_TOOL_NAME.equals(toolName)) {
                String rawTitle = args.has("title") && args.get("title").isTextual() ? args.get("title").asText().trim() : "";
                if (rawTitle.length() > HTML_RENDER_MAX_TITLE_LENGTH) {
                    rawTitle = rawTitle.substring(0, HTML_RENDER_MAX_TITLE_LENGTH);
                }
                if (rawTitle.isEmpty()) {
                    throw new IllegalArgumentException("title 不能为空");
                }
                JsonNode heightNode = args.get("height");
                if (heightNode == null || !heightNode.isNumber() || !Double.isFinite(heightNode.asDouble())) {
                    throw new IllegalArgumentException("height 必须是有效数字");
                }
                int clampedHeight = clampHtmlRenderHeight(heightNode.asDouble());

                PreparedHtmlRender prepared = prepareHtmlRender(htmlArg, pathArg, cwd, false);
                String renderId = saveHtmlRender(threadId, null, prepared.html());
                List<List<Integer>> heights = measureHtmlHeights(prepared.html());

                Map<String, Object> htmlRenderRef = new LinkedHashMap<>();
                htmlRenderRef.put("id", renderId);
                htmlRenderRef.put("title", rawTitle);
                htmlRenderRef.put("height", clampedHeight);
                if (heights != null && !heights.isEmpty()) {
                    htmlRenderRef.put("heights", heights);
                }

                Map<String, Object> envelope = new LinkedHashMap<>();
                envelope.put("htmlRender", htmlRenderRef);
                envelope.put("message", "页面已内联展示在最终回复上方。无需在正文中重复描述页面内容，只需补充关键说明或结论。");

                sendJsonRpcResult(exchange, idNode, Map.of(
                        "isError", false,
                        "content", List.of(Map.of("type", "text", "text", objectMapper.writeValueAsString(envelope)))
                ));
                return;
            }

            sendJsonRpcResult(exchange, idNode, Map.of(
                    "isError", true,
                    "content", List.of(Map.of("type", "text", "text", "未知 UI 工具：" + toolName))
            ));
        } catch (Exception ex) {
            String errMsg = ex.getMessage() != null && !ex.getMessage().isBlank() ? ex.getMessage() : "页面渲染工具执行失败";
            sendJsonRpcResult(exchange, idNode, Map.of(
                    "isError", true,
                    "content", List.of(Map.of("type", "text", "text", errMsg))
            ));
        }
    }

    private ArrayNode buildMcpToolsSchema() {
        ArrayNode tools = objectMapper.createArrayNode();

        // 1. html_preview
        ObjectNode preview = tools.addObject();
        preview.put("name", HTML_PREVIEW_TOOL_NAME);
        preview.put("description", "Preview an HTML page in headless Chromium before calling " + HTML_RENDER_TOOL_NAME
                + ". Returns PNG screenshot, measured contentHeight, and console errors/logs. "
                + PAGE_RULES + " Theme and layout rules are specified in " + HTML_RENDER_TOOL_NAME + ".");
        ObjectNode previewSchema = preview.putObject("inputSchema");
        previewSchema.put("type", "object");
        ObjectNode previewProps = previewSchema.putObject("properties");
        previewProps.putObject("html").put("type", "string").put("description", "Inline HTML document string.");
        previewProps.putObject("path").put("type", "string").put("description", "Workspace path to a .html file.");
        previewProps.putObject("width")
                .put("type", "integer")
                .put("minimum", MIN_PREVIEW_WIDTH)
                .put("maximum", MAX_PREVIEW_WIDTH)
                .put("description", "Viewport width in CSS pixels (" + MIN_PREVIEW_WIDTH + "-" + MAX_PREVIEW_WIDTH + ", default " + HTML_RENDER_COLUMN_WIDTH + ").");
        ObjectNode appearanceProp = previewProps.putObject("appearance");
        appearanceProp.put("type", "string");
        appearanceProp.putArray("enum").add("dark").add("light");
        appearanceProp.put("description", "Theme appearance for screenshot preview (default dark).");
        previewSchema.put("additionalProperties", false);
        preview.putObject("annotations")
                .put("title", "Preview HTML")
                .put("readOnlyHint", true)
                .put("destructiveHint", false)
                .put("idempotentHint", true)
                .put("openWorldHint", true);

        // 2. html_render
        ObjectNode render = tools.addObject();
        render.put("name", HTML_RENDER_TOOL_NAME);
        render.put("description", "Render a finished interactive HTML page (chart, diagram, dashboard, mockup, comparison card) inline in this thread above your final reply. Do not announce or restate the full page in text. Frame auto-fits up to "
                + HTML_RENDER_MAX_FIT_HEIGHT + "px. " + HTML_RENDER_LAYOUT_GUIDE + " " + HTML_RENDER_THEME_GUIDE);
        ObjectNode renderSchema = render.putObject("inputSchema");
        renderSchema.put("type", "object");
        ObjectNode renderProps = renderSchema.putObject("properties");
        renderProps.putObject("html").put("type", "string").put("description", "Inline HTML document string.");
        renderProps.putObject("path").put("type", "string").put("description", "Workspace path to a .html file.");
        renderProps.putObject("title")
                .put("type", "string")
                .put("minLength", 1)
                .put("maxLength", HTML_RENDER_MAX_TITLE_LENGTH)
                .put("description", "Short human-readable title for the rendered visual.");
        renderProps.putObject("height")
                .put("type", "integer")
                .put("minimum", HTML_RENDER_MIN_HEIGHT)
                .put("maximum", HTML_RENDER_MAX_HEIGHT)
                .put("description", "Initial frame height in CSS pixels (" + HTML_RENDER_MIN_HEIGHT + "-" + HTML_RENDER_MAX_HEIGHT + "). Use contentHeight from " + HTML_PREVIEW_TOOL_NAME + " when available.");
        renderSchema.putArray("required").add("title").add("height");
        renderSchema.put("additionalProperties", false);
        render.putObject("annotations")
                .put("title", "Render HTML")
                .put("readOnlyHint", true)
                .put("destructiveHint", false)
                .put("idempotentHint", false)
                .put("openWorldHint", true);

        return tools;
    }

    private void sendJsonRpcResult(HttpExchange exchange, JsonNode idNode, Object result) throws IOException {
        Map<String, Object> resp = new LinkedHashMap<>();
        resp.put("jsonrpc", "2.0");
        resp.put("id", idNode);
        resp.put("result", result);
        byte[] out = objectMapper.writeValueAsBytes(resp);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.sendResponseHeaders(200, out.length);
        try (OutputStream os = exchange.getResponseBody()) {
            os.write(out);
        }
    }

    private void sendJsonRpcError(HttpExchange exchange, JsonNode idNode, int code, String message) throws IOException {
        Map<String, Object> resp = new LinkedHashMap<>();
        resp.put("jsonrpc", "2.0");
        resp.put("id", idNode);
        resp.put("error", Map.of("code", code, "message", message));
        byte[] out = objectMapper.writeValueAsBytes(resp);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.sendResponseHeaders(200, out.length);
        try (OutputStream os = exchange.getResponseBody()) {
            os.write(out);
        }
    }

    private static byte[] readBoundedBody(InputStream is, int maxBytes) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int total = 0;
        int n;
        while ((n = is.read(buf)) >= 0) {
            total += n;
            if (total > maxBytes) {
                return null;
            }
            baos.write(buf, 0, n);
        }
        return baos.toByteArray();
    }

    private record InternalMcpHandle(
            HttpServer server,
            ExecutorService executor,
            String url,
            String token
    ) implements McpServerHandle {
        @Override
        public void close() {
            try {
                server.stop(0);
            } catch (Exception ignored) {
            }
            executor.shutdownNow();
        }
    }

    private static Map<String, String> createLightThemeVariables() {
        Map<String, String> m = new LinkedHashMap<>();
        m.put("--background", "#ffffff");
        m.put("--foreground", "#0f1115");
        m.put("--muted", "#f4f5f7");
        m.put("--muted-foreground", "#61666b");
        m.put("--card", "#ffffff");
        m.put("--card-foreground", "#0f1115");
        m.put("--popover", "#ffffff");
        m.put("--popover-foreground", "#0f1115");
        m.put("--secondary", "#f4f5f7");
        m.put("--secondary-foreground", "#171717");
        m.put("--border", "#e4e4e7");
        m.put("--input", "#e4e4e7");
        m.put("--ring", "#3b82f6");
        m.put("--primary", "#171717");
        m.put("--primary-foreground", "#fafafa");
        m.put("--accent", "#4176e6");
        m.put("--accent-foreground", "#ffffff");
        m.put("--accent-surface", "#edf3fe");
        m.put("--accent-surface-foreground", "#1d4ed8");
        m.put("--destructive", "#dc2626");
        m.put("--destructive-foreground", "#ffffff");
        m.put("--destructive-surface", "#fef2f2");
        m.put("--warning", "#d97706");
        m.put("--warning-foreground", "#ffffff");
        m.put("--warning-surface", "#fffbeb");
        m.put("--success", "#10b981");
        m.put("--success-foreground", "#047857");
        m.put("--info", "#3b82f6");
        m.put("--info-foreground", "#1d4ed8");
        m.put("--code-background", "#f9fafb");
        m.put("--code-foreground", "#0f1115");
        m.put("--chart-1", "#4176e6");
        m.put("--chart-2", "#0d9488");
        m.put("--chart-3", "#d97706");
        m.put("--chart-4", "#9333ea");
        m.put("--chart-5", "#e11d48");
        m.put("--chart-6", "#65a30d");
        m.put("--radius", "0.625rem");
        m.put("--font-sans", "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", system-ui, sans-serif");
        m.put("--font-mono", "\"SF Mono\", \"JetBrains Mono\", Menlo, Consolas, \"Liberation Mono\", monospace");
        return Map.copyOf(m);
    }

    private static Map<String, String> createDarkThemeVariables() {
        Map<String, String> m = new LinkedHashMap<>();
        m.put("--background", "#151517");
        m.put("--foreground", "#f9fafb");
        m.put("--muted", "#2b2b2b");
        m.put("--muted-foreground", "#adb2b8");
        m.put("--card", "#242424");
        m.put("--card-foreground", "#f9fafb");
        m.put("--popover", "#242424");
        m.put("--popover-foreground", "#f9fafb");
        m.put("--secondary", "#2b2b2b");
        m.put("--secondary-foreground", "#f9fafb");
        m.put("--border", "#343434");
        m.put("--input", "#3a3a3a");
        m.put("--ring", "#7aaaff");
        m.put("--primary", "#ededed");
        m.put("--primary-foreground", "#171717");
        m.put("--accent", "#7aaaff");
        m.put("--accent-foreground", "#0f1115");
        m.put("--accent-surface", "#253147");
        m.put("--accent-surface-foreground", "#93c5fd");
        m.put("--destructive", "#ef4444");
        m.put("--destructive-foreground", "#ffffff");
        m.put("--destructive-surface", "#3b1d1d");
        m.put("--warning", "#f59e0b");
        m.put("--warning-foreground", "#0f1115");
        m.put("--warning-surface", "#3b2c13");
        m.put("--success", "#10b981");
        m.put("--success-foreground", "#34d399");
        m.put("--info", "#3b82f6");
        m.put("--info-foreground", "#60a5fa");
        m.put("--code-background", "#1b1b1c");
        m.put("--code-foreground", "#f9fafb");
        m.put("--chart-1", "#7aaaff");
        m.put("--chart-2", "#2dd4bf");
        m.put("--chart-3", "#fbbf24");
        m.put("--chart-4", "#c084fc");
        m.put("--chart-5", "#fb7185");
        m.put("--chart-6", "#a3e635");
        m.put("--radius", "0.625rem");
        m.put("--font-sans", "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", system-ui, sans-serif");
        m.put("--font-mono", "\"SF Mono\", \"JetBrains Mono\", Menlo, Consolas, \"Liberation Mono\", monospace");
        return Map.copyOf(m);
    }
}
