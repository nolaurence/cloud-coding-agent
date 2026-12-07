package cn.nolaurence.proxy.agent.config;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.env.EnvironmentPostProcessor;
import org.springframework.core.env.ConfigurableEnvironment;
import org.springframework.core.env.MapPropertySource;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * 兼容原 Node.js 后端的 DATABASE_URL 环境变量格式（mysql://user:pass@host:port/db），
 * 在未显式提供 SPRING_DATASOURCE_URL 时自动转为 JDBC 连接参数。
 */
public class DatabaseUrlEnvironmentPostProcessor implements EnvironmentPostProcessor {

    @Override
    public void postProcessEnvironment(ConfigurableEnvironment environment, SpringApplication application) {
        String explicitJdbc = environment.getProperty("SPRING_DATASOURCE_URL");
        if (explicitJdbc != null && !explicitJdbc.isBlank()) {
            return;
        }
        String rawUrl = environment.getProperty("DATABASE_URL");
        if (rawUrl == null || rawUrl.isBlank()) {
            return;
        }
        String trimmed = rawUrl.trim();
        if (!trimmed.startsWith("mysql://") && !trimmed.startsWith("mysql2://")) {
            return;
        }
        try {
            URI uri = URI.create(trimmed.replaceFirst("^mysql2://", "mysql://"));
            String host = uri.getHost();
            if (host == null || host.isBlank()) {
                return;
            }
            int port = uri.getPort() > 0 ? uri.getPort() : 3306;
            String path = uri.getRawPath() == null ? "" : uri.getRawPath();
            String query = uri.getRawQuery();
            StringBuilder jdbc = new StringBuilder("jdbc:mysql://")
                    .append(host)
                    .append(":")
                    .append(port)
                    .append(path);
            if (query != null && !query.isBlank()) {
                jdbc.append("?").append(query);
            } else {
                jdbc.append("?useUnicode=true&characterEncoding=utf8&useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=UTC");
            }

            Map<String, Object> props = new LinkedHashMap<>();
            props.put("spring.datasource.url", jdbc.toString());
            String userInfo = uri.getRawUserInfo();
            if (userInfo != null && !userInfo.isEmpty()) {
                int colon = userInfo.indexOf(':');
                if (colon >= 0) {
                    props.put("spring.datasource.username", decode(userInfo.substring(0, colon)));
                    props.put("spring.datasource.password", decode(userInfo.substring(colon + 1)));
                } else {
                    props.put("spring.datasource.username", decode(userInfo));
                }
            }
            environment.getPropertySources().addFirst(new MapPropertySource("ccaDatabaseUrl", props));
        } catch (IllegalArgumentException ignored) {
            // 保留默认 datasource 配置并在启动阶段报错
        }
    }

    private static String decode(String value) {
        return URLDecoder.decode(value, StandardCharsets.UTF_8);
    }
}
