package cn.nolaurence.proxy.agent.terminal;

import cn.nolaurence.proxy.agent.protocol.model.FileGitModels;
import com.pty4j.PtyProcess;
import com.pty4j.PtyProcessBuilder;
import com.pty4j.WinSize;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.BiConsumer;

/**
 * 对应 apps/server/src/terminals.ts，基于 Pty4J 提供跨平台交互式伪终端。
 */
@Service
public class TerminalManagerService {

    private static final Logger log = LoggerFactory.getLogger(TerminalManagerService.class);
    private static final int MAX_HISTORY = 200_000;
    private static final int MAX_INPUT = 65_536;
    private static final int MAX_TERMINALS_PER_OWNER = 10;
    private static final int DEFAULT_COLS = 100;
    private static final int DEFAULT_ROWS = 30;

    private static final Set<String> SAFE_ENV_KEYS = Set.of(
            "PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC",
            "LANG", "LC_ALL", "LC_CTYPE", "TMP", "TEMP", "TMPDIR", "HOME", "USERPROFILE"
    );

    private final Map<String, TerminalSession> sessions = new ConcurrentHashMap<>();
    private final List<BiConsumer<String, Map<String, Object>>> listeners = new CopyOnWriteArrayList<>();

    private static final class TerminalSession {
        final String id;
        final String ownerId;
        final String threadId;
        final String cwd;
        final PtyProcess process;
        final StringBuilder history = new StringBuilder();
        volatile int cols;
        volatile int rows;

        TerminalSession(String id, String ownerId, String threadId, String cwd, PtyProcess process, int cols, int rows) {
            this.id = id;
            this.ownerId = ownerId;
            this.threadId = threadId;
            this.cwd = cwd;
            this.process = process;
            this.cols = cols;
            this.rows = rows;
        }

        synchronized void appendHistory(String chunk) {
            history.append(chunk);
            if (history.length() > MAX_HISTORY) {
                history.delete(0, history.length() - MAX_HISTORY);
            }
        }

        synchronized String snapshotHistory() {
            return history.toString();
        }
    }

    public void addEventListener(BiConsumer<String, Map<String, Object>> listener) {
        listeners.add(listener);
    }

    public FileGitModels.TerminalSnapshot open(String ownerId, String threadId, String terminalId, String cwd, Integer cols, Integer rows) {
        if (terminalId == null || terminalId.isBlank() || terminalId.length() > 128) {
            throw new IllegalArgumentException("终端标识无效");
        }
        int c = validateRange(cols != null ? cols : DEFAULT_COLS, 2, 500, "终端列数必须在 2-500 之间");
        int r = validateRange(rows != null ? rows : DEFAULT_ROWS, 1, 200, "终端行数必须在 1-200 之间");
        String key = key(ownerId, terminalId);

        TerminalSession existing = sessions.get(key);
        if (existing != null && existing.process.isAlive()) {
            resize(ownerId, terminalId, c, r);
            return new FileGitModels.TerminalSnapshot(
                    existing.id, existing.cwd, existing.snapshotHistory(), true, existing.cols, existing.rows
            );
        }

        long ownedCount = sessions.values().stream()
                .filter(s -> s.ownerId.equals(ownerId) && s.process.isAlive())
                .count();
        if (ownedCount >= MAX_TERMINALS_PER_OWNER) {
            throw new IllegalArgumentException("最多同时打开 " + MAX_TERMINALS_PER_OWNER + " 个终端");
        }

        String[] command = defaultShellCommand();
        Map<String, String> env = safeEnvironment();
        try {
            PtyProcess proc = new PtyProcessBuilder(command)
                    .setDirectory(cwd)
                    .setEnvironment(env)
                    .setInitialColumns(c)
                    .setInitialRows(r)
                    .setConsole(false)
                    .start();

            TerminalSession session = new TerminalSession(terminalId, ownerId, threadId, cwd, proc, c, r);
            sessions.put(key, session);
            startOutputPump(key, session);

            FileGitModels.TerminalSnapshot snap = new FileGitModels.TerminalSnapshot(
                    terminalId, cwd, "", true, c, r
            );
            Map<String, Object> opened = new LinkedHashMap<>();
            opened.put("kind", "opened");
            opened.put("terminalId", snap.terminalId());
            opened.put("cwd", snap.cwd());
            opened.put("history", snap.history());
            opened.put("running", snap.running());
            opened.put("cols", snap.cols());
            opened.put("rows", snap.rows());
            emit(ownerId, opened);
            return snap;
        } catch (IOException ex) {
            throw new IllegalStateException("启动终端失败: " + ex.getMessage(), ex);
        }
    }

    public void write(String ownerId, String terminalId, String data) {
        if (data == null || data.length() > MAX_INPUT) {
            throw new IllegalArgumentException("终端输入无效或过长");
        }
        TerminalSession session = requireSession(ownerId, terminalId);
        try {
            OutputStream out = session.process.getOutputStream();
            out.write(data.getBytes(StandardCharsets.UTF_8));
            out.flush();
        } catch (IOException ex) {
            throw new IllegalStateException("写入终端失败: " + ex.getMessage());
        }
    }

    public void resize(String ownerId, String terminalId, int cols, int rows) {
        int c = validateRange(cols, 2, 500, "终端列数必须在 2-500 之间");
        int r = validateRange(rows, 1, 200, "终端行数必须在 1-200 之间");
        TerminalSession session = requireSession(ownerId, terminalId);
        session.cols = c;
        session.rows = r;
        session.process.setWinSize(new WinSize(c, r));
    }

    public void close(String ownerId, String terminalId) {
        TerminalSession removed = sessions.remove(key(ownerId, terminalId));
        if (removed != null && removed.process.isAlive()) {
            removed.process.destroyForcibly();
        }
    }

    @PreDestroy
    public void shutdown() {
        for (TerminalSession session : sessions.values()) {
            if (session.process.isAlive()) {
                session.process.destroyForcibly();
            }
        }
        sessions.clear();
    }

    private void startOutputPump(String key, TerminalSession session) {
        Thread reader = new Thread(() -> {
            byte[] buf = new byte[4096];
            try (InputStream in = session.process.getInputStream()) {
                int n;
                while ((n = in.read(buf)) != -1) {
                    String text = new String(buf, 0, n, StandardCharsets.UTF_8);
                    session.appendHistory(text);
                    emit(session.ownerId, Map.of("kind", "output", "terminalId", session.id, "data", text));
                }
            } catch (IOException ignored) {
                // process exited
            } finally {
                int exitCode = -1;
                try {
                    exitCode = session.process.waitFor();
                } catch (InterruptedException ex) {
                    Thread.currentThread().interrupt();
                }
                sessions.remove(key, session);
                Map<String, Object> exitEvent = new LinkedHashMap<>();
                exitEvent.put("kind", "exit");
                exitEvent.put("terminalId", session.id);
                exitEvent.put("code", exitCode);
                emit(session.ownerId, exitEvent);
            }
        }, "cca-pty-" + session.id);
        reader.setDaemon(true);
        reader.start();
    }

    private TerminalSession requireSession(String ownerId, String terminalId) {
        TerminalSession session = sessions.get(key(ownerId, terminalId));
        if (session == null || !session.process.isAlive()) {
            throw new IllegalArgumentException("终端会话不存在或已关闭");
        }
        return session;
    }

    private void emit(String ownerId, Map<String, Object> event) {
        for (BiConsumer<String, Map<String, Object>> listener : listeners) {
            try {
                listener.accept(ownerId, event);
            } catch (Exception ex) {
                log.debug("Terminal listener error: {}", ex.getMessage());
            }
        }
    }

    private static String[] defaultShellCommand() {
        boolean windows = System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win");
        if (windows) {
            return new String[]{"cmd.exe"};
        }
        String shell = System.getenv("SHELL");
        if (shell != null && !shell.isBlank()) {
            return new String[]{shell, "-l"};
        }
        return new String[]{"/bin/sh"};
    }

    private static Map<String, String> safeEnvironment() {
        Map<String, String> env = new LinkedHashMap<>();
        for (Map.Entry<String, String> entry : System.getenv().entrySet()) {
            if (SAFE_ENV_KEYS.contains(entry.getKey())) {
                env.put(entry.getKey(), entry.getValue());
            }
        }
        env.put("TERM", "xterm-256color");
        return env;
    }

    private static String key(String ownerId, String terminalId) {
        return ownerId + "\0" + terminalId;
    }

    private static int validateRange(int val, int min, int max, String message) {
        if (val < min || val > max) {
            throw new IllegalArgumentException(message);
        }
        return val;
    }
}
