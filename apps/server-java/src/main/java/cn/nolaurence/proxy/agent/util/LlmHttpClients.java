package cn.nolaurence.proxy.agent.util;

import java.net.http.HttpClient;
import java.time.Duration;

/**
 * LLM 上游 HTTP 客户端工厂。
 * <p>
 * 强制使用 HTTP/1.1：DeepSeek 等 EdgeOne 前置的 HTTP/2 空闲连接会在约 5 分钟后被中间层静默丢弃，
 * 而 Java HttpClient 的 HTTP/2 连接池不会主动过期，复用旧连接会让请求一直等到 HttpRequest 超时。
 */
public final class LlmHttpClients {

    private LlmHttpClients() {
    }

    public static HttpClient create() {
        return HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1)
                .connectTimeout(Duration.ofSeconds(30))
                .build();
    }
}
