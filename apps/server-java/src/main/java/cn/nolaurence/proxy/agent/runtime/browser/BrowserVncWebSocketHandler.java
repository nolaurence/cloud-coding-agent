package cn.nolaurence.proxy.agent.runtime.browser;

import org.springframework.stereotype.Component;
import org.springframework.web.socket.BinaryMessage;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.SubProtocolCapable;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketHttpHeaders;
import org.springframework.web.socket.WebSocketMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.client.standard.StandardWebSocketClient;
import org.springframework.web.socket.handler.AbstractWebSocketHandler;

import java.io.IOException;
import java.net.URI;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

/**
 * 对应 apps/server/src/index.ts 中的 /browser-vnc WebSocket 双向透传代理。
 */
@Component
public class BrowserVncWebSocketHandler extends AbstractWebSocketHandler implements SubProtocolCapable {

    @Override
    public List<String> getSubProtocols() {
        return List.of("binary");
    }

    public static final String ATTR_TICKET = "cca.vnc.ticket";
    private static final CloseStatus CLOSE_UNAUTHORIZED = new CloseStatus(4401, "unauthorized");
    private static final CloseStatus CLOSE_UNAVAILABLE = new CloseStatus(1011, "browser unavailable");

    private final BrowserPoolService browserPool;
    private final StandardWebSocketClient wsClient = new StandardWebSocketClient();
    private final Map<String, WebSocketSession> upstreamByClient = new ConcurrentHashMap<>();

    public BrowserVncWebSocketHandler(BrowserPoolService browserPool) {
        this.browserPool = browserPool;
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession client) throws Exception {
        Object ticketObj = client.getAttributes().get(ATTR_TICKET);
        String ticket = ticketObj instanceof String s ? s : null;
        BrowserPoolService.VncTicket access = browserPool.consumeTicket(ticket);
        if (access == null) {
            client.close(CLOSE_UNAUTHORIZED);
            return;
        }
        Integer port = browserPool.forThread(access.threadId()).vncPort();
        if (port == null) {
            client.close(CLOSE_UNAVAILABLE);
            return;
        }
        WebSocketHttpHeaders headers = new WebSocketHttpHeaders();
        headers.setSecWebSocketProtocol(List.of("binary"));
        try {
            WebSocketSession upstream = wsClient.execute(new AbstractWebSocketHandler() {
                @Override
                public void handleMessage(WebSocketSession upstreamSession, WebSocketMessage<?> message) throws Exception {
                    if (client.isOpen()) {
                        client.sendMessage(message);
                    }
                }

                @Override
                public void afterConnectionClosed(WebSocketSession upstreamSession, CloseStatus status) throws Exception {
                    upstreamByClient.remove(client.getId());
                    if (client.isOpen()) {
                        client.close();
                    }
                }

                @Override
                public void handleTransportError(WebSocketSession upstreamSession, Throwable exception) throws Exception {
                    upstreamByClient.remove(client.getId());
                    if (client.isOpen()) {
                        client.close(CLOSE_UNAVAILABLE);
                    }
                }
            }, headers, URI.create("ws://127.0.0.1:" + port)).get(5, TimeUnit.SECONDS);
            upstreamByClient.put(client.getId(), upstream);
        } catch (Exception ex) {
            if (client.isOpen()) {
                client.close(CLOSE_UNAVAILABLE);
            }
        }
    }

    @Override
    protected void handleBinaryMessage(WebSocketSession session, BinaryMessage message) throws Exception {
        forward(session, message);
    }

    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage message) throws Exception {
        forward(session, message);
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) throws Exception {
        WebSocketSession upstream = upstreamByClient.remove(session.getId());
        if (upstream != null && upstream.isOpen()) {
            upstream.close();
        }
    }

    private void forward(WebSocketSession client, WebSocketMessage<?> message) throws IOException {
        WebSocketSession upstream = upstreamByClient.get(client.getId());
        if (upstream != null && upstream.isOpen()) {
            upstream.sendMessage(message);
        }
    }
}
