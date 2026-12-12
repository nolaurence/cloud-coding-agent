package cn.nolaurence.proxy.agent.runtime.browser;

import cn.nolaurence.proxy.agent.config.CcaProperties;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.io.File;
import java.io.IOException;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;

/**
 * 对应 apps/server/src/browser.ts，管理会话级 Agent 浏览器（Xvfb + Chromium + x11vnc + websockify）
 * 生命周期与一次性 noVNC 票据签发/消费。
 */
@Service
public class BrowserPoolService {

    private static final Logger log = LoggerFactory.getLogger(BrowserPoolService.class);
    private static final long TICKET_TTL_MS = 60_000L;
    private static final long START_TIMEOUT_MS = 20_000L;
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final Pattern SAFE_THREAD_ID = Pattern.compile("^[A-Za-z0-9-]{1,100}$");

    private final CcaProperties properties;
    private final Map<String, BrowserSlot> slots = new ConcurrentHashMap<>();
    private final Map<String, VncTicket> tickets = new ConcurrentHashMap<>();
    private final AtomicInteger nextDisplaySlot = new AtomicInteger(0);
    private final HttpClient httpClient = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(2))
            .build();

    public BrowserPoolService(CcaProperties properties) {
        this.properties = properties;
    }

    public record VncTicket(String threadId, String username, long expiresAt) {
    }

    public final class BrowserSlot {
        private final String threadId;
        private final int displaySlot;
        private final boolean enabled;
        private final Integer externalVncPort;

        private final List<Process> processes = new ArrayList<>();
        private final AtomicBoolean asyncStartScheduled = new AtomicBoolean(false);
        private volatile boolean ready;
        private volatile boolean starting;
        private volatile Integer vncPort;
        private volatile String error;

        public BrowserSlot(String threadId, int displaySlot, boolean enabled, Integer externalVncPort) {
            this.threadId = threadId;
            this.displaySlot = displaySlot;
            this.enabled = enabled;
            this.externalVncPort = externalVncPort;
            this.vncPort = externalVncPort;
            this.ready = enabled && externalVncPort != null;
        }

        public Map<String, Object> toStatusMap() {
            boolean isReady = externalVncPort != null
                    ? (enabled && vncPort != null)
                    : (ready && vncPort != null && allProcessesAlive());
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("enabled", enabled);
            m.put("ready", isReady);
            m.put("starting", starting);
            if (error != null) {
                m.put("error", error);
            }
            return m;
        }

        public Integer vncPort() {
            return vncPort;
        }

        public void ensureStarting(boolean forceRetry) {
            if (!enabled || externalVncPort != null) {
                return;
            }
            if (ready && vncPort != null && allProcessesAlive()) {
                return;
            }
            if (starting || (error != null && !forceRetry)) {
                return;
            }
            if (!asyncStartScheduled.compareAndSet(false, true)) {
                return;
            }
            this.starting = true;
            if (forceRetry) {
                this.error = null;
            }
            CompletableFuture.runAsync(() -> {
                try {
                    start();
                } catch (Exception ex) {
                    log.warn("[cca] 会话 {} 浏览器启动失败: {}", threadId, ex.getMessage());
                } finally {
                    asyncStartScheduled.set(false);
                }
            });
        }

        public synchronized void start() {
            if (!enabled) {
                throw new IllegalStateException("浏览器功能已禁用");
            }
            if (externalVncPort != null) {
                this.vncPort = externalVncPort;
                this.ready = true;
                this.starting = false;
                this.error = null;
                return;
            }
            if (ready && vncPort != null && allProcessesAlive()) {
                return;
            }

            this.starting = true;
            this.error = null;
            try {
                stopProcesses();
                String xvfb = findExecutable(List.of("Xvfb"));
                String customChrome = System.getenv("BROWSER_EXECUTABLE_PATH");
                List<String> chromeCandidates = new ArrayList<>();
                if (customChrome != null && !customChrome.isBlank()) {
                    chromeCandidates.add(customChrome.trim());
                }
                chromeCandidates.addAll(List.of("chromium", "chromium-browser", "google-chrome"));
                String chrome = findExecutable(chromeCandidates);
                String x11vnc = findExecutable(List.of("x11vnc"));
                String websockify = findExecutable(List.of("websockify"));

                List<String> missing = new ArrayList<>();
                if (xvfb == null) missing.add("Xvfb");
                if (chrome == null) missing.add("Chromium");
                if (x11vnc == null) missing.add("x11vnc");
                if (websockify == null) missing.add("websockify");
                if (!missing.isEmpty()) {
                    throw new IllegalStateException("缺少浏览器运行依赖: " + String.join(", ", missing));
                }

                String display = ":" + (100 + displaySlot);
                String screen = System.getenv("BROWSER_SCREEN");
                if (screen == null || screen.isBlank()) {
                    screen = "1280x900x24";
                }
                int cdpPort = allocateFreePort();
                int rfbPort = allocateFreePort();
                int wsPort = allocateFreePort();

                Path profileDir = browserProfileDir(threadId);
                Files.createDirectories(profileDir);

                launch(List.of(xvfb, display, "-screen", "0", screen.trim(), "-ac", "-nolisten", "tcp"), null);
                Thread.sleep(500);

                List<String> chromeArgs = new ArrayList<>();
                chromeArgs.add(chrome);
                chromeArgs.add("--display=" + display);
                chromeArgs.add("--remote-debugging-port=" + cdpPort);
                chromeArgs.add("--remote-debugging-address=127.0.0.1");
                chromeArgs.add("--user-data-dir=" + profileDir);
                chromeArgs.add("--window-size=1280,900");
                chromeArgs.add("--window-position=0,0");
                chromeArgs.add("--no-sandbox");
                chromeArgs.add("--disable-dev-shm-usage");
                chromeArgs.add("--disable-gpu");
                chromeArgs.add("--no-first-run");
                chromeArgs.add("--no-default-browser-check");
                chromeArgs.add("--disable-component-update");
                chromeArgs.add("--disable-background-networking");
                chromeArgs.add("--disable-breakpad");
                chromeArgs.add("--disable-crash-reporter");
                chromeArgs.add("--metrics-recording-only");
                chromeArgs.add("--disable-features=OptimizationHints,MediaRouter,DialMediaRouteProvider,Translate");
                chromeArgs.add("--disk-cache-size=20971520");
                chromeArgs.add("--media-cache-size=10485760");
                chromeArgs.add("about:blank");
                launch(chromeArgs, Map.of("DISPLAY", display));

                launch(List.of(x11vnc, "-display", display, "-nopw", "-shared", "-forever", "-localhost", "-rfbport", String.valueOf(rfbPort)), null);
                launch(List.of(websockify, "127.0.0.1:" + wsPort, "127.0.0.1:" + rfbPort), null);

                waitForHttpOk("http://127.0.0.1:" + cdpPort + "/json/version");
                this.vncPort = wsPort;
                this.ready = true;
                this.error = null;
                log.info("[cca] browser ready for thread {} on {} (wsPort={})", threadId, display, wsPort);
            } catch (Exception ex) {
                this.error = ex.getMessage() != null ? ex.getMessage() : "浏览器启动失败";
                this.ready = false;
                this.vncPort = null;
                stopProcesses();
                if (ex instanceof RuntimeException re) {
                    throw re;
                }
                throw new IllegalStateException(this.error, ex);
            } finally {
                this.starting = false;
            }
        }

        private void launch(List<String> cmd, Map<String, String> extraEnv) throws IOException {
            ProcessBuilder pb = new ProcessBuilder(cmd);
            pb.redirectOutput(ProcessBuilder.Redirect.DISCARD);
            pb.redirectError(ProcessBuilder.Redirect.DISCARD);
            if (extraEnv != null) {
                pb.environment().putAll(extraEnv);
            }
            Process p = pb.start();
            processes.add(p);
        }

        private boolean allProcessesAlive() {
            if (processes.size() < 4) {
                return false;
            }
            for (Process p : processes) {
                if (!p.isAlive()) {
                    return false;
                }
            }
            return true;
        }

        public synchronized void stopProcesses() {
            this.ready = false;
            if (externalVncPort == null) {
                this.vncPort = null;
            }
            List<Process> reversed = new ArrayList<>(processes);
            Collections.reverse(reversed);
            processes.clear();
            for (Process p : reversed) {
                if (p.isAlive()) {
                    p.destroy();
                    try {
                        if (!p.waitFor(2, TimeUnit.SECONDS)) {
                            p.destroyForcibly();
                        }
                    } catch (InterruptedException ex) {
                        Thread.currentThread().interrupt();
                        p.destroyForcibly();
                    }
                }
            }
        }
    }

    public BrowserSlot forThread(String threadId) {
        return slots.computeIfAbsent(threadId, id -> {
            String rawPort = System.getenv("CCA_BROWSER_VNC_PORT");
            Integer externalPort = null;
            if (rawPort != null && !rawPort.isBlank()) {
                try {
                    externalPort = Integer.parseInt(rawPort.trim());
                } catch (NumberFormatException ignored) {
                    // ignore
                }
            }
            boolean enabled = !"false".equalsIgnoreCase(System.getenv("BROWSER_ENABLED"));
            return new BrowserSlot(id, nextDisplaySlot.getAndIncrement(), enabled, externalPort);
        });
    }

    public void stopThread(String threadId) {
        BrowserSlot slot = slots.remove(threadId);
        if (slot != null) {
            slot.stopProcesses();
        }
        tickets.entrySet().removeIf(e -> threadId.equals(e.getValue().threadId()));
    }

    public String issueTicket(String threadId, String username) {
        byte[] raw = new byte[24];
        RANDOM.nextBytes(raw);
        String ticket = Base64.getUrlEncoder().withoutPadding().encodeToString(raw);
        tickets.put(ticket, new VncTicket(threadId, username, System.currentTimeMillis() + TICKET_TTL_MS));
        return ticket;
    }

    public VncTicket consumeTicket(String ticket) {
        if (ticket == null || ticket.isBlank()) {
            return null;
        }
        VncTicket record = tickets.remove(ticket);
        if (record == null || record.expiresAt() < System.currentTimeMillis()) {
            return null;
        }
        return record;
    }

    @PreDestroy
    public void shutdown() {
        for (BrowserSlot slot : slots.values()) {
            slot.stopProcesses();
        }
        slots.clear();
        tickets.clear();
    }

    private Path browserProfileDir(String threadId) {
        if (threadId == null || !SAFE_THREAD_ID.matcher(threadId).matches()) {
            throw new IllegalArgumentException("无效的浏览器会话标识");
        }
        return properties.dataDirPath().resolve("browsers").resolve(threadId);
    }

    private void waitForHttpOk(String url) throws Exception {
        long deadline = System.currentTimeMillis() + START_TIMEOUT_MS;
        String lastErr = url;
        while (System.currentTimeMillis() < deadline) {
            try {
                HttpResponse<Void> resp = httpClient.send(
                        HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(2)).GET().build(),
                        HttpResponse.BodyHandlers.discarding()
                );
                if (resp.statusCode() >= 200 && resp.statusCode() < 300) {
                    return;
                }
                lastErr = "HTTP " + resp.statusCode();
            } catch (Exception ex) {
                lastErr = ex.getMessage() != null ? ex.getMessage() : ex.getClass().getSimpleName();
            }
            Thread.sleep(250);
        }
        throw new IllegalStateException("浏览器启动超时: " + lastErr);
    }

    private static int allocateFreePort() throws IOException {
        try (ServerSocket socket = new ServerSocket(0)) {
            socket.setReuseAddress(true);
            return socket.getLocalPort();
        }
    }

    private static String findExecutable(List<String> candidates) {
        String pathEnv = System.getenv("PATH");
        String[] dirs = pathEnv != null ? pathEnv.split(Pattern.quote(File.pathSeparator)) : new String[0];
        for (String candidate : candidates) {
            if (candidate == null || candidate.isBlank()) {
                continue;
            }
            if (candidate.contains("/") || candidate.contains("\\")) {
                Path p = Path.of(candidate);
                if (Files.isRegularFile(p) && Files.isExecutable(p)) {
                    return p.toString();
                }
                continue;
            }
            for (String dir : dirs) {
                if (dir == null || dir.isBlank()) {
                    continue;
                }
                Path p = Path.of(dir, candidate);
                if (Files.isRegularFile(p) && Files.isExecutable(p)) {
                    return p.toString();
                }
            }
        }
        return null;
    }
}
