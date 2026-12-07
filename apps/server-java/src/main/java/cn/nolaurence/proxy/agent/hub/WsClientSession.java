package cn.nolaurence.proxy.agent.hub;

import cn.nolaurence.proxy.agent.protocol.model.AuthModels;
import org.springframework.web.socket.PingMessage;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

import java.io.IOException;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

public class WsClientSession {

    private final WebSocketSession session;
    private volatile AuthModels.AuthUser user;
    private volatile boolean shellSubscribed;
    private final Map<String, String> threadSubscriptions = new ConcurrentHashMap<>();
    private final Set<String> pendingThreadSubscriptions = ConcurrentHashMap.newKeySet();

    public WsClientSession(WebSocketSession session, AuthModels.AuthUser user) {
        this.session = session;
        this.user = user;
    }

    public String id() {
        return session.getId();
    }

    public WebSocketSession rawSession() {
        return session;
    }

    public AuthModels.AuthUser getUser() {
        return user;
    }

    public void setUser(AuthModels.AuthUser user) {
        this.user = user;
    }

    public boolean isShellSubscribed() {
        return shellSubscribed;
    }

    public void setShellSubscribed(boolean shellSubscribed) {
        this.shellSubscribed = shellSubscribed;
    }

    public Map<String, String> threadSubscriptions() {
        return threadSubscriptions;
    }

    public Set<String> pendingThreadSubscriptions() {
        return pendingThreadSubscriptions;
    }

    public synchronized void sendText(String payload) {
        if (!session.isOpen()) {
            return;
        }
        try {
            session.sendMessage(new TextMessage(payload));
        } catch (IOException ignored) {
            // 断连由 afterConnectionClosed 统一回收
        }
    }

    public synchronized void sendPing() {
        if (!session.isOpen()) {
            return;
        }
        try {
            session.sendMessage(new PingMessage());
        } catch (IOException ignored) {
            // ignore
        }
    }
}
