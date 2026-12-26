package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import cn.nolaurence.proxy.agent.runtime.AgentSession;
import cn.nolaurence.proxy.agent.runtime.RuntimeStateSnapshotService;
import cn.nolaurence.proxy.agent.runtime.ThreadCoordinatorService;
import cn.nolaurence.proxy.agent.runtime.ThreadEventStoreService;
import cn.nolaurence.proxy.agent.runtime.browser.BrowserPoolService;
import cn.nolaurence.proxy.agent.runtime.codex.CodexEngineService;
import cn.nolaurence.proxy.agent.runtime.dsh.DshEngineService;
import cn.nolaurence.proxy.agent.runtime.render.HtmlRenderService;
import cn.nolaurence.proxy.agent.workspace.UploadService;
import cn.nolaurence.proxy.agent.workspace.WorkspaceProjectService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.mockito.Mockito;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;

import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.when;

@SpringBootTest
@ActiveProfiles("test")
class ThreadQueueAndSteerTest {

    @Autowired private AppStoreService store;
    @Autowired private ThreadEventStoreService eventStore;
    @Autowired private RuntimeStateSnapshotService snapshotService;
    @Autowired private UploadService uploadService;
    @Autowired private BrowserPoolService browserPoolService;
    @Autowired private HtmlRenderService htmlRenderService;
    @Autowired private WorkspaceProjectService workspaceProjectService;
    @Autowired private ObjectMapper objectMapper;

    private static final class FakeAgentSession implements AgentSession {
        private final String threadId;
        private final String runtime;
        private final boolean nativeSteer;
        private final Consumer<Map<String, Object>> eventSink;
        private final AtomicBoolean running = new AtomicBoolean(false);
        private final AtomicReference<String> activeTurnId = new AtomicReference<>();
        final List<String> sentPrompts = new CopyOnWriteArrayList<>();
        final List<String> steeredPrompts = new CopyOnWriteArrayList<>();
        final AtomicInteger interruptCount = new AtomicInteger();
        final AtomicBoolean failNextSteer = new AtomicBoolean(false);
        volatile CountDownLatch sendLatch;

        FakeAgentSession(String threadId, String runtime, boolean nativeSteer, Consumer<Map<String, Object>> eventSink) {
            this.threadId = threadId;
            this.runtime = runtime;
            this.nativeSteer = nativeSteer;
            this.eventSink = eventSink;
        }

        @Override
        public String threadId() {
            return threadId;
        }

        @Override
        public String runtime() {
            return runtime;
        }

        @Override
        public boolean isRunning() {
            return running.get();
        }

        @Override
        public boolean supportsNativeSteer() {
            return nativeSteer;
        }

        @Override
        public CompletableFuture<Void> sendTurn(String turnId, RuntimeModels.TurnInput input) {
            running.set(true);
            activeTurnId.set(turnId);
            sentPrompts.add(input.text());
            CountDownLatch latch = sendLatch;
            if (latch != null) {
                latch.countDown();
            }
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletableFuture<Void> steerTurn(RuntimeModels.TurnInput input) {
            if (!nativeSteer) {
                return AgentSession.super.steerTurn(input);
            }
            if (failNextSteer.compareAndSet(true, false)) {
                return CompletableFuture.failedFuture(new IllegalStateException("turn/steer rejected"));
            }
            steeredPrompts.add(input.text());
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletableFuture<Void> interrupt() {
            interruptCount.incrementAndGet();
            String turnId = activeTurnId.getAndSet(null);
            if (running.compareAndSet(true, false)) {
                eventSink.accept(Map.of("kind", "turn.end", "turnId", turnId != null ? turnId : ""));
            }
            return CompletableFuture.completedFuture(null);
        }

        void finishTurnNaturally() {
            String turnId = activeTurnId.getAndSet(null);
            running.set(false);
            eventSink.accept(Map.of("kind", "turn.end", "turnId", turnId != null ? turnId : ""));
        }

        @Override
        public CompletableFuture<RuntimeModels.ContextCompactionResult> compact() {
            return CompletableFuture.completedFuture(new RuntimeModels.ContextCompactionResult(0, 0, null));
        }

        @Override
        public void updateModel(SettingsModels.ModelRef model) {
        }

        @Override
        public void updatePermissionMode(String permissionMode) {
        }

        @Override
        public void close() {
            running.set(false);
        }
    }

    private ThreadCoordinatorService createCoordinator(
            CodexEngineService mockCodex,
            DshEngineService mockDsh
    ) {
        return new ThreadCoordinatorService(
                store,
                eventStore,
                snapshotService,
                mockCodex,
                mockDsh,
                uploadService,
                browserPoolService,
                htmlRenderService,
                objectMapper
        );
    }

    @Test
    void codexSupportsNativeSteerQueueingAndInterruptPause() throws Exception {
        CodexEngineService mockCodex = Mockito.mock(CodexEngineService.class);
        DshEngineService mockDsh = Mockito.mock(DshEngineService.class);
        AtomicReference<FakeAgentSession> sessionRef = new AtomicReference<>();
        when(mockCodex.openSession(any())).thenAnswer(inv -> {
            AgentSession.SessionStartOptions opts = inv.getArgument(0);
            FakeAgentSession session = new FakeAgentSession(opts.threadId(), "codex", true, opts.eventSink());
            sessionRef.set(session);
            return session;
        });

        ThreadCoordinatorService coordinator = createCoordinator(mockCodex, mockDsh);
        List<Map<String, Object>> events = new CopyOnWriteArrayList<>();
        coordinator.addThreadEventListener((tid, ev) -> events.add(ev));

        WorkspaceModels.Project project = workspaceProjectService.createUserWorkspace("admin", "queue-codex-ws");
        WorkspaceModels.ThreadMeta thread = coordinator.createThread("admin", project, "codex", null, "standard", "full");
        try {
            // 1. 启动首个回合
            coordinator.startTurn(thread, "admin", new RuntimeModels.TurnInput("初始需求", null), null);
            FakeAgentSession session = sessionRef.get();
            assertThat(session).isNotNull();
            assertThat(coordinator.isRunning(thread.getId())).isTrue();
            assertThat(session.sentPrompts).containsExactly("初始需求");

            // 2. 运行中默认排队，不重复触发 sendTurn
            coordinator.startTurn(thread, "admin", new RuntimeModels.TurnInput("排队任务 1", null), "queue");
            coordinator.startTurn(thread, "admin", new RuntimeModels.TurnInput("排队任务 2", null), null);
            assertThat(session.sentPrompts).containsExactly("初始需求");
            List<RuntimeModels.QueuedTurnItem> queued = coordinator.getQueuedTurns(thread.getId());
            assertThat(queued).extracting(RuntimeModels.QueuedTurnItem::text)
                    .containsExactly("排队任务 1", "排队任务 2");

            Map<String, Object> snap = coordinator.buildSnapshot(thread.getId());
            assertThat(snap.get("queuedMessages")).isInstanceOf(List.class);
            @SuppressWarnings("unchecked")
            List<RuntimeModels.QueuedTurnItem> snapQueued = (List<RuntimeModels.QueuedTurnItem>) snap.get("queuedMessages");
            assertThat(snapQueued).hasSize(2);

            // 3. Codex 原生 steer 不中断当前回合
            coordinator.steerTurn(thread, "admin", new RuntimeModels.TurnInput("顺便补上日志", null), null);
            assertThat(session.interruptCount.get()).isZero();
            assertThat(session.steeredPrompts).containsExactly("顺便补上日志");
            assertThat(coordinator.isRunning(thread.getId())).isTrue();

            // 4. 移除队列第一条
            coordinator.removeQueuedTurn(thread.getId(), queued.get(0).id());
            assertThat(coordinator.getQueuedTurns(thread.getId()))
                    .extracting(RuntimeModels.QueuedTurnItem::text)
                    .containsExactly("排队任务 2");

            // 5. 手动停止应暂停自动消费队列，保留剩余排队消息
            coordinator.interruptTurn(thread.getId());
            Thread.sleep(60);
            assertThat(coordinator.isRunning(thread.getId())).isFalse();
            assertThat(session.sentPrompts).containsExactly("初始需求");
            assertThat(coordinator.getQueuedTurns(thread.getId()))
                    .extracting(RuntimeModels.QueuedTurnItem::text)
                    .containsExactly("排队任务 2");

            // 6. 暂停后触发立即发送（空文本 steerTurn），立刻消费队列
            coordinator.steerTurn(thread, "admin", new RuntimeModels.TurnInput("", null), null);
            assertThat(session.sentPrompts).containsExactly("初始需求", "排队任务 2");
            assertThat(coordinator.getQueuedTurns(thread.getId())).isEmpty();
            session.finishTurnNaturally();
            assertThat(coordinator.isRunning(thread.getId())).isFalse();
        } finally {
            coordinator.deleteThreadCompletely(thread.getId());
            store.removeProject(project.id());
            coordinator.shutdown();
        }
    }

    @Test
    void dshQueuesAutoDrainsAndSteersViaInterruptAndResume() throws Exception {
        CodexEngineService mockCodex = Mockito.mock(CodexEngineService.class);
        DshEngineService mockDsh = Mockito.mock(DshEngineService.class);
        AtomicReference<FakeAgentSession> sessionRef = new AtomicReference<>();
        when(mockDsh.openSession(any())).thenAnswer(inv -> {
            AgentSession.SessionStartOptions opts = inv.getArgument(0);
            FakeAgentSession session = new FakeAgentSession(opts.threadId(), "dsh", false, opts.eventSink());
            sessionRef.set(session);
            return session;
        });

        ThreadCoordinatorService coordinator = createCoordinator(mockCodex, mockDsh);
        WorkspaceModels.Project project = workspaceProjectService.createUserWorkspace("admin", "queue-dsh-ws");
        WorkspaceModels.ThreadMeta thread = coordinator.createThread("admin", project, "dsh", null, "standard", "full");
        try {
            coordinator.startTurn(thread, "admin", new RuntimeModels.TurnInput("排查 DSH 引擎", null), null);
            FakeAgentSession session = sessionRef.get();
            assertThat(session).isNotNull();

            coordinator.startTurn(thread, "admin", new RuntimeModels.TurnInput("队列一", null), "queue");
            coordinator.startTurn(thread, "admin", new RuntimeModels.TurnInput("队列二", null), "queue");
            List<RuntimeModels.QueuedTurnItem> queued = coordinator.getQueuedTurns(thread.getId());
            assertThat(queued).hasSize(2);

            // 指定插话队列第二条：DSH 无原生 steer，应平滑 interrupt 后立即以「队列二」续跑，保留「队列一」
            coordinator.steerTurn(thread, "admin", null, queued.get(1).id());
            assertThat(session.interruptCount.get()).isEqualTo(1);
            assertThat(session.sentPrompts).containsExactly("排查 DSH 引擎", "队列二");
            assertThat(coordinator.getQueuedTurns(thread.getId()))
                    .extracting(RuntimeModels.QueuedTurnItem::text)
                    .containsExactly("队列一");

            // 当前回合自然结束后，应自动异步消费剩余的「队列一」
            CountDownLatch nextTurnLatch = new CountDownLatch(1);
            session.sendLatch = nextTurnLatch;
            session.finishTurnNaturally();
            assertThat(nextTurnLatch.await(3, TimeUnit.SECONDS)).isTrue();
            assertThat(session.sentPrompts).containsExactly("排查 DSH 引擎", "队列二", "队列一");
            assertThat(coordinator.getQueuedTurns(thread.getId())).isEmpty();

            session.finishTurnNaturally();
            assertThat(coordinator.isRunning(thread.getId())).isFalse();
        } finally {
            coordinator.deleteThreadCompletely(thread.getId());
            store.removeProject(project.id());
            coordinator.shutdown();
        }
    }

    @Test
    void synchronousSendTurnFailureCleansUpLiveTurnAndEmitsErrorAndTurnEnd() throws Exception {
        CodexEngineService mockCodex = Mockito.mock(CodexEngineService.class);
        DshEngineService mockDsh = Mockito.mock(DshEngineService.class);
        when(mockDsh.openSession(any())).thenAnswer(inv -> {
            AgentSession.SessionStartOptions opts = inv.getArgument(0);
            return new AgentSession() {
                @Override public String threadId() { return opts.threadId(); }
                @Override public String runtime() { return "dsh"; }
                @Override public boolean isRunning() { return false; }
                @Override public CompletableFuture<Void> sendTurn(String turnId, RuntimeModels.TurnInput input) {
                    throw new IllegalStateException("DSH respawn failed synchronously");
                }
                @Override public CompletableFuture<Void> interrupt() { return CompletableFuture.completedFuture(null); }
                @Override public CompletableFuture<RuntimeModels.ContextCompactionResult> compact() {
                    return CompletableFuture.completedFuture(new RuntimeModels.ContextCompactionResult(0, 0, null));
                }
                @Override public void updateModel(SettingsModels.ModelRef model) {}
                @Override public void updatePermissionMode(String permissionMode) {}
                @Override public void close() {}
            };
        });

        ThreadCoordinatorService coordinator = createCoordinator(mockCodex, mockDsh);
        List<Map<String, Object>> events = new CopyOnWriteArrayList<>();
        coordinator.addThreadEventListener((tid, ev) -> events.add(ev));

        WorkspaceModels.Project project = workspaceProjectService.createUserWorkspace("admin", "sync-fail-dsh-ws");
        WorkspaceModels.ThreadMeta thread = coordinator.createThread("admin", project, "dsh", null, "standard", "full");
        try {
            org.assertj.core.api.Assertions.assertThatThrownBy(() ->
                    coordinator.startTurn(thread, "admin", new RuntimeModels.TurnInput("触发同步失败", null), null)
            ).isInstanceOf(IllegalStateException.class).hasMessageContaining("DSH respawn failed synchronously");

            assertThat(coordinator.isRunning(thread.getId())).isFalse();
            assertThat(events).anyMatch(ev -> "error".equals(ev.get("kind"))
                    && String.valueOf(ev.get("message")).contains("DSH respawn failed synchronously"));
            assertThat(events).anyMatch(ev -> "turn.end".equals(ev.get("kind")));
        } finally {
            coordinator.deleteThreadCompletely(thread.getId());
            store.removeProject(project.id());
            coordinator.shutdown();
        }
    }
}
