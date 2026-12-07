package cn.nolaurence.proxy.agent.config;

import org.springframework.context.annotation.Configuration;
import org.springframework.core.io.FileSystemResource;
import org.springframework.core.io.Resource;
import org.springframework.web.servlet.config.annotation.CorsRegistry;
import org.springframework.web.servlet.config.annotation.ResourceHandlerRegistry;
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
    public void addResourceHandlers(ResourceHandlerRegistry registry) {
        Path novncRoot = properties.novncRootPath();
        if (Files.isDirectory(novncRoot)) {
            registry.addResourceHandler("/novnc/**")
                    .addResourceLocations(novncRoot.toUri().toString());
        }

        Path webDist = properties.webDistPath();
        if (Files.isDirectory(webDist)) {
            String location = webDist.toUri().toString();
            registry.addResourceHandler("/**")
                    .addResourceLocations(location)
                    .resourceChain(true)
                    .addResolver(new PathResourceResolver() {
                        @Override
                        protected Resource getResource(String resourcePath, Resource locationRes) throws IOException {
                            if (resourcePath.startsWith("api/") || resourcePath.equals("api")
                                    || resourcePath.startsWith("ws/") || resourcePath.equals("ws")) {
                                return null;
                            }
                            Resource requested = locationRes.createRelative(resourcePath);
                            if (requested.exists() && requested.isReadable()) {
                                return requested;
                            }
                            Path indexFile = webDist.resolve("index.html");
                            return Files.isRegularFile(indexFile) ? new FileSystemResource(indexFile) : null;
                        }
                    });
        }
    }
}
