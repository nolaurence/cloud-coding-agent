package cn.nolaurence.proxy.agent.config;

import org.springframework.context.annotation.Configuration;
import org.springframework.core.io.FileSystemResource;
import org.springframework.core.io.Resource;
import org.springframework.web.servlet.config.annotation.CorsRegistry;
import org.springframework.web.servlet.config.annotation.ResourceHandlerRegistry;
import org.springframework.web.servlet.config.annotation.ViewControllerRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;
import org.springframework.web.servlet.resource.PathResourceResolver;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

@Configuration
public class WebMvcConfig implements WebMvcConfigurer {

    private final CcaProperties properties;

    public WebMvcConfig(CcaProperties properties) {
        this.properties = properties;
    }

    @Override
    public void addCorsMappings(CorsRegistry registry) {
        registry.addMapping("/**")
                .allowedOriginPatterns("*")
                .allowedMethods("*")
                .allowedHeaders("*");
    }

    @Override
    public void addViewControllers(ViewControllerRegistry registry) {
        Path indexFile = properties.webDistPath().resolve("index.html");
        if (Files.isRegularFile(indexFile)) {
            registry.addViewController("/").setViewName("forward:/index.html");
        }
    }

    @Override
    public void addResourceHandlers(ResourceHandlerRegistry registry) {
        Path novncRoot = properties.novncRootPath();
        if (Files.isDirectory(novncRoot)) {
            registry.addResourceHandler("/novnc/**")
                    .addResourceLocations(ensureTrailingSlash(novncRoot.toUri().toString()));
        }

        Path webDist = properties.webDistPath();
        if (Files.isDirectory(webDist)) {
            String location = ensureTrailingSlash(webDist.toUri().toString());
            Path indexFile = webDist.resolve("index.html");
            registry.addResourceHandler("/**")
                    .addResourceLocations(location)
                    .resourceChain(true)
                    .addResolver(new PathResourceResolver() {
                        @Override
                        protected Resource getResource(String resourcePath, Resource locationRes) throws IOException {
                            String normalized = resourcePath == null ? "" : resourcePath.replaceFirst("^/+", "");
                            if (normalized.equals("api") || normalized.startsWith("api/")
                                    || normalized.equals("ws") || normalized.startsWith("ws/")
                                    || normalized.equals("browser-vnc") || normalized.startsWith("browser-vnc/")) {
                                return null;
                            }
                            if (!normalized.isEmpty()) {
                                Resource requested = locationRes.createRelative(normalized);
                                if (requested.exists() && requested.isReadable() && isRegularFile(requested)) {
                                    return requested;
                                }
                            }
                            return Files.isRegularFile(indexFile) ? new FileSystemResource(indexFile) : null;
                        }
                    });
        }
    }

    private static boolean isRegularFile(Resource resource) {
        try {
            return resource.isFile() && resource.getFile().isFile();
        } catch (IOException ex) {
            return true;
        }
    }

    private static String ensureTrailingSlash(String uri) {
        return uri.endsWith("/") ? uri : uri + "/";
    }
}

