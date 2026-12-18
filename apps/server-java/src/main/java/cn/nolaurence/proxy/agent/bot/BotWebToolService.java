package cn.nolaurence.proxy.agent.bot;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 对应 apps/server/src/bot/botWebTools.ts：
 * 为个人助手提供轻量联网搜索（Tavily / Brave / SearXNG / Bing RSS / DuckDuckGo）与带 SSRF 防护的网页正文抓取。
 */
@Service
public class BotWebToolService {

    private static final Logger log = LoggerFactory.getLogger(BotWebToolService.class);

    private static final int DEFAULT_MAX_RESULTS = 6;
    private static final int MAX_RESULTS_LIMIT = 10;
    private static final int DEFAULT_FETCH_MAX_CHARS = 10_000;
    private static final int MAX_FETCH_CHARS = 24_000;
    private static final int MAX_FETCH_BYTES = 2 * 1024 * 1024;
    private static final Duration SEARCH_TIMEOUT = Duration.ofSeconds(10);
    private static final Duration FETCH_TIMEOUT = Duration.ofSeconds(12);
    private static final String USER_AGENT =
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    private static final Pattern ITEM_PATTERN = Pattern.compile("<item>([\\s\\S]*?)</item>", Pattern.CASE_INSENSITIVE);
    private static final Pattern TITLE_PATTERN = Pattern.compile("<title[^>]*>([\\s\\S]*?)</title>", Pattern.CASE_INSENSITIVE);
    private static final Pattern LINK_PATTERN = Pattern.compile("<link>([\\s\\S]*?)</link>", Pattern.CASE_INSENSITIVE);
    private static final Pattern DESC_PATTERN = Pattern.compile("<description>([\\s\\S]*?)</description>", Pattern.CASE_INSENSITIVE);
    private static final Pattern DDG_LINK_PATTERN = Pattern.compile(
            "<a[^>]+class=\"[^\"]*result__a[^\"]*\"[^>]+href=\"([^\"]+)\"[^>]*>([\\s\\S]*?)</a>",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern DDG_SNIPPET_PATTERN = Pattern.compile(
            "<(?:a|div|span)[^>]+class=\"[^\"]*result__snippet[^\"]*\"[^>]*>([\\s\\S]*?)</(?:a|div|span)>",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern UDDG_PATTERN = Pattern.compile("[?&]uddg=([^&]+)");
    private static final Pattern HEX_ENTITY_PATTERN = Pattern.compile("&#x([0-9a-fA-F]+);");
    private static final Pattern DEC_ENTITY_PATTERN = Pattern.compile("&#([0-9]+);");
    private static final Pattern CDATA_PATTERN = Pattern.compile("^<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>$");

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebSearchResultItem(String title, String url, String snippet) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebSearchResponse(String provider, String query, List<WebSearchResultItem> results) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebFetchResponse(String url, String title, String content, boolean truncated) {
    }

    private final ObjectMapper objectMapper;
    private final HttpClient httpClient;

    public BotWebToolService(ObjectMapper objectMapper) {
        this.objectMapper = objectMapper;
        this.httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(8))
                .followRedirects(HttpClient.Redirect.NORMAL)
                .build();
    }

    public WebSearchResponse webSearch(String rawQuery, Integer requestedMaxResults) throws Exception {
        String query = rawQuery != null ? rawQuery.trim() : "";
        if (query.isEmpty()) {
            throw new IllegalArgumentException("搜索关键词不能为空");
        }
        int maxResults = requestedMaxResults != null
                ? Math.max(1, Math.min(requestedMaxResults, MAX_RESULTS_LIMIT))
                : DEFAULT_MAX_RESULTS;

        String tavilyKey = envTrim("TAVILY_API_KEY");
        if (!tavilyKey.isEmpty()) {
            try {
                return searchWithTavily(query, maxResults, tavilyKey);
            } catch (Exception ex) {
                log.debug("[cca-bot-web] Tavily search failed, falling back: {}", ex.getMessage());
            }
        }

        String braveKey = envTrim("BRAVE_API_KEY");
        if (!braveKey.isEmpty()) {
            try {
                return searchWithBrave(query, maxResults, braveKey);
            } catch (Exception ex) {
                log.debug("[cca-bot-web] Brave search failed, falling back: {}", ex.getMessage());
            }
        }

        String searxngUrl = envTrim("SEARXNG_URL");
        if (!searxngUrl.isEmpty()) {
            try {
                return searchWithSearxng(query, maxResults, searxngUrl);
            } catch (Exception ex) {
                log.debug("[cca-bot-web] SearXNG search failed, falling back: {}", ex.getMessage());
            }
        }

        // 零配置兜底：优先 cn.bing.com RSS（国内云主机直连稳定）-> www.bing.com RSS -> DuckDuckGo HTML
        Exception lastError = null;
        for (String bingHost : List.of("https://cn.bing.com", "https://www.bing.com")) {
            try {
                WebSearchResponse bing = searchWithBingRss(bingHost, query, maxResults);
                if (!bing.results().isEmpty()) {
                    return bing;
                }
            } catch (Exception ex) {
                lastError = ex;
                log.debug("[cca-bot-web] Bing RSS ({}) failed: {}", bingHost, ex.getMessage());
            }
        }

        try {
            return searchWithDuckDuckGo(query, maxResults);
        } catch (Exception ex) {
            if (lastError != null) {
                throw new IllegalStateException("联网搜索暂时不可用: " + ex.getMessage(), ex);
            }
            throw ex;
        }
    }

    public WebFetchResponse webFetch(String rawUrl, Integer requestedMaxChars) throws Exception {
        URI uri = assertSafePublicUrl(rawUrl);
        int maxChars = requestedMaxChars != null
                ? Math.max(500, Math.min(requestedMaxChars, MAX_FETCH_CHARS))
                : DEFAULT_FETCH_MAX_CHARS;

        HttpRequest request = HttpRequest.newBuilder(uri)
                .timeout(FETCH_TIMEOUT)
                .header("User-Agent", USER_AGENT)
                .header("Accept", "text/html, text/plain, application/json;q=0.9, */*;q=0.5")
                .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
                .GET()
                .build();

        HttpResponse<InputStream> response = httpClient.send(request, HttpResponse.BodyHandlers.ofInputStream());
        if (response.uri() != null && !response.uri().equals(uri)) {
            assertSafePublicUrl(response.uri().toString());
        }
        int status = response.statusCode();
        if (status < 200 || status >= 300) {
            try (InputStream ignored = response.body()) {
                // drain
            }
            throw new IllegalStateException("抓取网页失败 (HTTP " + status + ")");
        }

        String contentType = response.headers().firstValue("content-type").orElse("").toLowerCase(Locale.ROOT);
        if (!contentType.isEmpty()
                && !contentType.contains("text/")
                && !contentType.contains("json")
                && !contentType.contains("xml")
                && !contentType.contains("javascript")) {
            try (InputStream ignored = response.body()) {
                // drain
            }
            throw new IllegalArgumentException("暂不支持直接读取该文件类型 (" + contentType + ")");
        }

        String rawBody = readLimitedUtf8(response.body(), MAX_FETCH_BYTES);
        String title = null;
        String text;
        if (contentType.contains("html") || lstripSafe(rawBody).startsWith("<")) {
            ExtractedHtml extracted = extractReadableTextFromHtml(rawBody);
            title = extracted.title();
            text = extracted.text();
        } else {
            text = rawBody.trim();
        }

        boolean truncated = text.length() > maxChars;
        String finalContent = truncated ? text.substring(0, maxChars) : text;
        String finalUrl = response.uri() != null ? response.uri().toString() : uri.toString();
        return new WebFetchResponse(finalUrl, title, finalContent, truncated);
    }

    private WebSearchResponse searchWithTavily(String query, int maxResults, String apiKey) throws Exception {
        String body = objectMapper.writeValueAsString(Map.of(
                "api_key", apiKey,
                "query", query,
                "max_results", maxResults,
                "search_depth", "basic"
        ));
        HttpRequest req = HttpRequest.newBuilder(URI.create("https://api.tavily.com/search"))
                .timeout(SEARCH_TIMEOUT)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8))
                .build();
        HttpResponse<String> res = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (res.statusCode() < 200 || res.statusCode() >= 300) {
            throw new IllegalStateException("Tavily HTTP " + res.statusCode());
        }
        JsonNode root = objectMapper.readTree(res.body());
        List<WebSearchResultItem> items = new ArrayList<>();
        for (JsonNode n : root.path("results")) {
            String title = n.path("title").asText("").trim();
            String url = n.path("url").asText("").trim();
            String snippet = clip(n.path("content").asText("").replaceAll("\\s+", " ").trim(), 320);
            if (!title.isEmpty() && !url.isEmpty()) {
                items.add(new WebSearchResultItem(title, url, snippet));
                if (items.size() >= maxResults) {
                    break;
                }
            }
        }
        return new WebSearchResponse("tavily", query, items);
    }

    private WebSearchResponse searchWithBrave(String query, int maxResults, String apiKey) throws Exception {
        String url = "https://api.search.brave.com/res/v1/web/search?q="
                + URLEncoder.encode(query, StandardCharsets.UTF_8) + "&count=" + maxResults;
        HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                .timeout(SEARCH_TIMEOUT)
                .header("Accept", "application/json")
                .header("X-Subscription-Token", apiKey)
                .GET()
                .build();
        HttpResponse<String> res = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (res.statusCode() < 200 || res.statusCode() >= 300) {
            throw new IllegalStateException("Brave HTTP " + res.statusCode());
        }
        JsonNode root = objectMapper.readTree(res.body());
        List<WebSearchResultItem> items = new ArrayList<>();
        for (JsonNode n : root.path("web").path("results")) {
            String title = n.path("title").asText("").trim();
            String itemUrl = n.path("url").asText("").trim();
            String snippet = clip(stripTags(n.path("description").asText("")), 320);
            if (!title.isEmpty() && !itemUrl.isEmpty()) {
                items.add(new WebSearchResultItem(title, itemUrl, snippet));
                if (items.size() >= maxResults) {
                    break;
                }
            }
        }
        return new WebSearchResponse("brave", query, items);
    }

    private WebSearchResponse searchWithSearxng(String query, int maxResults, String baseUrl) throws Exception {
        String rootUrl = baseUrl.replaceAll("/+$", "");
        String url = rootUrl + "/search?q=" + URLEncoder.encode(query, StandardCharsets.UTF_8) + "&format=json";
        HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                .timeout(SEARCH_TIMEOUT)
                .header("Accept", "application/json")
                .GET()
                .build();
        HttpResponse<String> res = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (res.statusCode() < 200 || res.statusCode() >= 300) {
            throw new IllegalStateException("SearXNG HTTP " + res.statusCode());
        }
        JsonNode root = objectMapper.readTree(res.body());
        List<WebSearchResultItem> items = new ArrayList<>();
        for (JsonNode n : root.path("results")) {
            String title = n.path("title").asText("").trim();
            String itemUrl = n.path("url").asText("").trim();
            String snippet = clip(stripTags(n.path("content").asText("")), 320);
            if (!title.isEmpty() && !itemUrl.isEmpty()) {
                items.add(new WebSearchResultItem(title, itemUrl, snippet));
                if (items.size() >= maxResults) {
                    break;
                }
            }
        }
        return new WebSearchResponse("searxng", query, items);
    }

    private WebSearchResponse searchWithBingRss(String hostBase, String query, int maxResults) throws Exception {
        String url = hostBase + "/search?format=rss&q="
                + URLEncoder.encode(query, StandardCharsets.UTF_8) + "&count=" + maxResults;
        HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                .timeout(SEARCH_TIMEOUT)
                .header("User-Agent", USER_AGENT)
                .header("Accept", "application/rss+xml, application/xml, text/xml")
                .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
                .GET()
                .build();
        HttpResponse<String> res = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (res.statusCode() < 200 || res.statusCode() >= 300) {
            throw new IllegalStateException("Bing RSS HTTP " + res.statusCode());
        }
        return new WebSearchResponse("bing", query, parseBingRssXml(res.body(), maxResults));
    }

    private WebSearchResponse searchWithDuckDuckGo(String query, int maxResults) throws Exception {
        String url = "https://html.duckduckgo.com/html/?q=" + URLEncoder.encode(query, StandardCharsets.UTF_8);
        HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                .timeout(SEARCH_TIMEOUT)
                .header("User-Agent", USER_AGENT)
                .header("Accept", "text/html")
                .GET()
                .build();
        HttpResponse<String> res = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (res.statusCode() < 200 || res.statusCode() >= 300) {
            throw new IllegalStateException("DuckDuckGo HTTP " + res.statusCode());
        }
        return new WebSearchResponse("duckduckgo", query, parseDuckDuckGoHtml(res.body(), maxResults));
    }

    public static List<WebSearchResultItem> parseBingRssXml(String xml, int maxResults) {
        if (xml == null || xml.isBlank()) {
            return List.of();
        }
        List<WebSearchResultItem> results = new ArrayList<>();
        Matcher itemMatcher = ITEM_PATTERN.matcher(xml);
        while (itemMatcher.find() && results.size() < maxResults) {
            String block = itemMatcher.group(1);
            String title = stripTags(unwrapCdata(firstGroup(TITLE_PATTERN, block)));
            String link = stripTags(unwrapCdata(firstGroup(LINK_PATTERN, block)));
            String desc = stripTags(unwrapCdata(firstGroup(DESC_PATTERN, block)));
            if (title.isEmpty() || link.isEmpty() || !link.matches("(?i)^https?://.*")) {
                continue;
            }
            results.add(new WebSearchResultItem(title, link, clip(desc, 320)));
        }
        return results;
    }

    public static List<WebSearchResultItem> parseDuckDuckGoHtml(String html, int maxResults) {
        if (html == null || html.isBlank()) {
            return List.of();
        }
        List<String> snippets = new ArrayList<>();
        Matcher snippetMatcher = DDG_SNIPPET_PATTERN.matcher(html);
        while (snippetMatcher.find()) {
            snippets.add(stripTags(snippetMatcher.group(1)));
        }
        List<WebSearchResultItem> results = new ArrayList<>();
        Matcher linkMatcher = DDG_LINK_PATTERN.matcher(html);
        int idx = 0;
        while (linkMatcher.find() && results.size() < maxResults) {
            String href = decodeHtmlEntities(linkMatcher.group(1)).trim();
            Matcher uddg = UDDG_PATTERN.matcher(href);
            if (uddg.find()) {
                try {
                    href = URLDecoder.decode(uddg.group(1), StandardCharsets.UTF_8);
                } catch (Exception ignored) {
                    // keep original
                }
            }
            String title = stripTags(linkMatcher.group(2));
            String snippet = idx < snippets.size() ? clip(snippets.get(idx), 320) : "";
            idx++;
            if (title.isEmpty() || !href.matches("(?i)^https?://.*")) {
                continue;
            }
            results.add(new WebSearchResultItem(title, href, snippet));
        }
        return results;
    }

    public static URI assertSafePublicUrl(String rawUrl) throws Exception {
        if (rawUrl == null || rawUrl.isBlank()) {
            throw new IllegalArgumentException("URL 不能为空");
        }
        URI uri;
        try {
            uri = URI.create(rawUrl.trim());
        } catch (Exception ex) {
            throw new IllegalArgumentException("URL 格式无效");
        }
        String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase(Locale.ROOT) : "";
        if (!"http".equals(scheme) && !"https".equals(scheme)) {
            throw new IllegalArgumentException("仅支持 HTTP/HTTPS 链接");
        }
        if (uri.getUserInfo() != null && !uri.getUserInfo().isEmpty()) {
            throw new IllegalArgumentException("链接不能包含账号密码");
        }
        String host = uri.getHost();
        if (host == null || host.isBlank()) {
            throw new IllegalArgumentException("URL 缺少域名");
        }
        String normalizedHost = host.replaceAll("^\\[|\\]$", "").toLowerCase(Locale.ROOT);
        if ("localhost".equals(normalizedHost)
                || normalizedHost.endsWith(".local")
                || normalizedHost.endsWith(".internal")) {
            throw new IllegalArgumentException("不允许访问本地或内网地址");
        }
        InetAddress[] addresses = InetAddress.getAllByName(normalizedHost);
        if (addresses.length == 0) {
            throw new IllegalArgumentException("域名无法解析");
        }
        boolean isIpLiteral = normalizedHost.matches("^[0-9.]+$") || normalizedHost.contains(":");
        for (InetAddress addr : addresses) {
            if (isBlockedAddress(addr, !isIpLiteral)) {
                throw new IllegalArgumentException("不允许访问非公网地址");
            }
        }
        return uri;
    }

    static boolean isBlockedAddress(InetAddress addr, boolean allowFakeIp) {
        if (addr.isAnyLocalAddress()
                || addr.isLoopbackAddress()
                || addr.isLinkLocalAddress()
                || addr.isSiteLocalAddress()
                || addr.isMulticastAddress()) {
            return true;
        }
        if (addr instanceof Inet4Address) {
            byte[] b = addr.getAddress();
            int a = b[0] & 0xFF;
            int c = b[1] & 0xFF;
            if (allowFakeIp && a == 198 && (c == 18 || c == 19)) {
                return false;
            }
            return a == 0
                    || a == 10
                    || a == 127
                    || (a == 169 && c == 254)
                    || (a == 172 && c >= 16 && c <= 31)
                    || (a == 192 && c == 168)
                    || (a == 100 && c >= 64 && c <= 127)
                    || a >= 224
                    || (a == 198 && (c == 18 || c == 19));
        }
        if (addr instanceof Inet6Address) {
            byte[] b = addr.getAddress();
            int first = b[0] & 0xFF;
            // fc00::/7 (ULA)
            if ((first & 0xFE) == 0xFC) {
                return true;
            }
        }
        return false;
    }

    private record ExtractedHtml(String title, String text) {
    }

    static ExtractedHtml extractReadableTextFromHtml(String html) {
        String titleRaw = firstGroup(TITLE_PATTERN, html);
        String title = titleRaw.isEmpty() ? null : clip(stripTags(titleRaw), 200);
        String cleaned = html
                .replaceAll("(?is)<head\\b[^>]*>[\\s\\S]*?</head>", " ")
                .replaceAll("(?is)<script\\b[^>]*>[\\s\\S]*?</script>", " ")
                .replaceAll("(?is)<style\\b[^>]*>[\\s\\S]*?</style>", " ")
                .replaceAll("(?is)<noscript\\b[^>]*>[\\s\\S]*?</noscript>", " ")
                .replaceAll("(?is)<svg\\b[^>]*>[\\s\\S]*?</svg>", " ")
                .replaceAll("(?i)<(?:br|p|div|li|tr|h[1-6]|section|article)\\b[^>]*>", "\n")
                .replaceAll("<[^>]+>", " ");
        String text = decodeHtmlEntities(cleaned)
                .replaceAll("[ \\t\\r]+", " ")
                .replaceAll("\\n[ \\t]+", "\n")
                .replaceAll("\\n{3,}", "\n\n")
                .trim();
        return new ExtractedHtml(title, text);
    }

    private static String readLimitedUtf8(InputStream in, int maxBytes) throws Exception {
        try (InputStream stream = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int total = 0;
            int read;
            while ((read = stream.read(buf)) != -1) {
                int allowed = Math.min(read, maxBytes - total);
                if (allowed > 0) {
                    out.write(buf, 0, allowed);
                    total += allowed;
                }
                if (total >= maxBytes) {
                    break;
                }
            }
            return out.toString(StandardCharsets.UTF_8);
        }
    }

    private static String firstGroup(Pattern pattern, String input) {
        if (input == null) {
            return "";
        }
        Matcher m = pattern.matcher(input);
        return m.find() ? m.group(1) : "";
    }

    private static String unwrapCdata(String raw) {
        if (raw == null) {
            return "";
        }
        String trimmed = raw.trim();
        Matcher m = CDATA_PATTERN.matcher(trimmed);
        return m.matches() ? m.group(1) : trimmed;
    }

    static String stripTags(String html) {
        if (html == null || html.isEmpty()) {
            return "";
        }
        return decodeHtmlEntities(html.replaceAll("<[^>]+>", " "))
                .replaceAll("\\s+", " ")
                .trim();
    }

    static String decodeHtmlEntities(String input) {
        if (input == null || input.isEmpty()) {
            return "";
        }
        String s = input
                .replace("&amp;", "&")
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\"")
                .replace("&#39;", "'")
                .replace("&apos;", "'")
                .replace("&nbsp;", " ");

        Matcher hex = HEX_ENTITY_PATTERN.matcher(s);
        StringBuilder sb = new StringBuilder();
        while (hex.find()) {
            try {
                int cp = Integer.parseInt(hex.group(1), 16);
                hex.appendReplacement(sb, Matcher.quoteReplacement(new String(Character.toChars(cp))));
            } catch (Exception ignored) {
                hex.appendReplacement(sb, "");
            }
        }
        hex.appendTail(sb);

        Matcher dec = DEC_ENTITY_PATTERN.matcher(sb.toString());
        StringBuilder sb2 = new StringBuilder();
        while (dec.find()) {
            try {
                int cp = Integer.parseInt(dec.group(1), 10);
                dec.appendReplacement(sb2, Matcher.quoteReplacement(new String(Character.toChars(cp))));
            } catch (Exception ignored) {
                dec.appendReplacement(sb2, "");
            }
        }
        dec.appendTail(sb2);
        return sb2.toString();
    }

    private static String clip(String value, int maxLen) {
        if (value == null) {
            return "";
        }
        return value.length() > maxLen ? value.substring(0, maxLen) : value;
    }

    private static String envTrim(String key) {
        String val = System.getenv(key);
        return val != null ? val.trim() : "";
    }

    private static String lstripSafe(String s) {
        return s == null ? "" : s.stripLeading();
    }
}
