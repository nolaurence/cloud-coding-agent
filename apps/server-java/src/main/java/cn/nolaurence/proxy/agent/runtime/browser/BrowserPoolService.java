package cn.nolaurence.proxy.agent.runtime.browser;

import org.springframework.stereotype.Service;

import java.security.SecureRandom;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 对应 apps/server/src/browser.ts，管理会话级 Agent 浏览器状态与一次性 noVNC 票据签发/消费。
 */
@Service
public class BrowserPoolService {

    private static final long TICKET_TTL_MS = 60_000L;
    private static final SecureRandom RANDOM = new SecureRandom();

    private final Map<String, BrowserSlot> slots = new ConcurrentHashMap<>();
    private final Map<String, VncTicket> tickets = new ConcurrentHashMap<>();

    public record VncTicket(String threadId, String username, long expiresAt) {
    }

    public static final class BrowserSlot {
        private final boolean enabled;
        private volatile boolean ready;
        private volatile boolean starting;
        private volatile Integer vncPort;
        private volatile String error;

        public BrowserSlot(boolean enabled, Integer configuredPort) {
            this.enabled = enabled;
            this.vncPort = configuredPort;
            this.ready = enabled && configuredPort != null;
        }

        public Map<String, Object> toStatusMap() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("enabled", enabled);
            m.put("ready", ready);
            m.put("starting", starting);
            if (error != null) {
                m.put("error", error);
            }
            return m;
        }

        public Integer vncPort() {
            return vncPort;
        }

        public void start() {
            if (!enabled) {
                throw new IllegalStateException("当前环境未启用 Agent 浏览器（需设置 CCA_BROWSER_VNC_PORT 或 ENABLE_AGENT_BROWSER=true）");
            }
            this.starting = false;
            this.ready = vncPort != null;
        }
    }

    public BrowserSlot forThread(String threadId) {
        return slots.computeIfAbsent(threadId, id -> {
            String rawPort = System.getenv("CCA_BROWSER_VNC_PORT");
            Integer port = null;
            if (rawPort != null && !rawPort.isBlank()) {
                try {
                    port = Integer.parseInt(rawPort.trim());
                } catch (NumberFormatException ignored) {
                    // ignore
                }
            }
            boolean enabled = "true".equalsIgnoreCase(System.getenv("ENABLE_AGENT_BROWSER")) || port != null;
            return new BrowserSlot(enabled, port);
        });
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
}
