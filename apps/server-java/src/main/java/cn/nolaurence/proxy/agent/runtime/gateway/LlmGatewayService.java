package cn.nolaurence.proxy.agent.runtime.gateway;

import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;

/**
 * 对应 apps/server/src/llmGateway.ts，为 Codex/DSH 子进程提供本地 127.0.0.1 流式模型转发网关，
 * 隔离上游真实 API Key 并统一支持 OpenAI / Azure / Anthropic 协议透传。
 */
@Service
public class LlmGatewayService {

    private static final Logger log = LoggerFactory.getLogger(LlmGatewayService.class);
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final HexFormat HEX = HexFormat.of();

    private final HttpClient httpClient = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(30))
            .build();

    public static final class GatewayHandle implements AutoCloseable {
        private final HttpServer server;
        private final String baseUrl;
        private final String token;

        GatewayHandle(HttpServer server, String baseUrl, String token) {
            this.server = server;
            this.baseUrl = baseUrl;
            this.token = token;
        }

        public String baseUrl() {
            return baseUrl;
        }

        public String token() {
            return token;
        }

        @Override
        public void close() {
            server.stop(0);
        }
    }

    public GatewayHandle startGateway(SettingsModels.ModelProviderConfig provider) {
        if (provider == null || provider.baseUrl() == null || provider.baseUrl().isBlank()) {
            throw new IllegalArgumentException("模型服务配置缺少 baseUrl");
        }
        byte[] raw = new byte[24];
        RANDOM.nextBytes(raw);
        String gatewayToken = HEX.formatHex(raw);
        String upstreamBase = provider.baseUrl().trim().replaceAll("/+$", "");

        try {
            HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.setExecutor(Executors.newCachedThreadPool());
            server.createContext("/", exchange -> handleProxy(exchange, provider, upstreamBase, gatewayToken));
            server.start();
            int port = server.getAddress().getPort();
            return new GatewayHandle(server, "http://127.0.0.1:" + port, gatewayToken);
        } catch (IOException ex) {
            throw new IllegalStateException("启动本地 LLM 网关失败: " + ex.getMessage(), ex);
        }
    }

    private void handleProxy(
            HttpExchange exchange,
            SettingsModels.ModelProviderConfig provider,
            String upstreamBase,
            String gatewayToken
    ) throws IOException {
        try {
            String auth = exchange.getRequestHeaders().getFirst("Authorization");
            String apiKeyHeader = exchange.getRequestHeaders().getFirst("x-api-key");
            boolean authorized = ("Bearer " + gatewayToken).equals(auth) || gatewayToken.equals(apiKeyHeader);
            if (!authorized) {
                sendJsonError(exchange, 401, "unauthorized");
                return;
            }

            String reqPath = exchange.getRequestURI().getRawPath();
            String reqQuery = exchange.getRequestURI().getRawQuery();
            String target = upstreamBase + reqPath + (reqQuery != null && !reqQuery.isEmpty() ? "?" + reqQuery : "");
            byte[] reqBody = exchange.getRequestBody().readAllBytes();

            HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(target))
                    .timeout(Duration.ofMinutes(10))
                    .method(exchange.getRequestMethod(),
                            reqBody.length > 0 ? HttpRequest.BodyPublishers.ofByteArray(reqBody) : HttpRequest.BodyPublishers.noBody());

            String contentType = exchange.getRequestHeaders().getFirst("Content-Type");
            if (contentType != null) {
                builder.header("Content-Type", contentType);
            }
            String accept = exchange.getRequestHeaders().getFirst("Accept");
            if (accept != null) {
                builder.header("Accept", accept);
            }

            String upstreamKey = provider.apiKey();
            if ("anthropic".equals(provider.type())) {
                if (upstreamKey != null && !upstreamKey.isBlank()) {
                    builder.header("x-api-key", upstreamKey);
                }
                String anthropicVersion = exchange.getRequestHeaders().getFirst("anthropic-version");
                builder.header("anthropic-version", anthropicVersion != null ? anthropicVersion : "2023-06-01");
            } else if ("azure".equals(provider.type())) {
                if (upstreamKey != null && !upstreamKey.isBlank()) {
                    builder.header("api-key", upstreamKey);
                }
            } else {
                if (upstreamKey != null && !upstreamKey.isBlank()) {
                    builder.header("Authorization", "Bearer " + upstreamKey);
                }
            }

            HttpResponse<InputStream> upstreamResp = httpClient.send(builder.build(), HttpResponse.BodyHandlers.ofInputStream());
            for (Map.Entry<String, List<String>> h : upstreamResp.headers().map().entrySet()) {
                String name = h.getKey();
                if (name == null || name.startsWith(":")
                        || name.equalsIgnoreCase("transfer-encoding")
                        || name.equalsIgnoreCase("content-length")
                        || name.equalsIgnoreCase("connection")) {
                    continue;
                }
                for (String val : h.getValue()) {
                    exchange.getResponseHeaders().add(name, val);
                }
            }
            exchange.sendResponseHeaders(upstreamResp.statusCode(), 0);
            try (InputStream in = upstreamResp.body(); OutputStream out = exchange.getResponseBody()) {
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                    out.flush();
                }
            }
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            sendJsonError(exchange, 502, "gateway interrupted");
        } catch (Exception ex) {
            log.warn("LLM Gateway proxy error: {}", ex.getMessage());
            sendJsonError(exchange, 502, ex.getMessage() != null ? ex.getMessage() : "upstream error");
        } finally {
            exchange.close();
        }
    }

    private static void sendJsonError(HttpExchange exchange, int code, String message) throws IOException {
        byte[] body = ("{\"error\":{\"message\":\"" + message.replace("\"", "'") + "\"}}").getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.sendResponseHeaders(code, body.length);
        try (OutputStream out = exchange.getResponseBody()) {
            out.write(body);
        }
    }
}
