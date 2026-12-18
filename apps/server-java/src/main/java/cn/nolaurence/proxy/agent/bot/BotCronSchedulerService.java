package cn.nolaurence.proxy.agent.bot;

import cn.nolaurence.proxy.agent.persistence.entity.BotConversationEntity;
import cn.nolaurence.proxy.agent.persistence.entity.BotCronJobEntity;
import cn.nolaurence.proxy.agent.persistence.mapper.BotCronJobMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Bot 定时任务调度器（对应 apps/server/src/bot/botCron.ts 的调度轮询）。
 * 执行时读取用户 L1/L2 长期记忆作为偏好参考，但推送内容标记为 kind=cron，不参与记忆提炼。
 */
@Service
public class BotCronSchedulerService {

    private static final Logger log = LoggerFactory.getLogger(BotCronSchedulerService.class);

    private final BotStoreService botStore;
    private final BotCronJobMapper cronMapper;
    private final BotLlmService botLlm;
    private final BotMemoryService memoryService;
    private final BotToolService toolService;

    public BotCronSchedulerService(
            BotStoreService botStore,
            BotCronJobMapper cronMapper,
            BotLlmService botLlm,
            BotMemoryService memoryService,
            BotToolService toolService
    ) {
        this.botStore = botStore;
        this.cronMapper = cronMapper;
        this.botLlm = botLlm;
        this.memoryService = memoryService;
        this.toolService = toolService;
    }

    @Scheduled(fixedDelay = 30_000L)
    public void pollDueJobs() {
        long now = System.currentTimeMillis();
        for (BotCronJobEntity job : botStore.findDueJobs(now)) {
            try {
                executeJob(job);
            } catch (Exception ex) {
                log.warn("Cron job {} failed: {}", job.getId(), ex.getMessage());
            }
        }
    }

    public BotStoreService.BotCronJobDto runJobById(String userId, String jobId) {
        BotCronJobEntity entity = cronMapper.selectById(jobId);
        if (entity == null || !userId.equals(entity.getUserId())) {
            return null;
        }
        return executeJob(entity);
    }

    public BotStoreService.BotCronJobDto executeJob(BotCronJobEntity job) {
        String userId = job.getUserId();
        BotConversationEntity conv = botStore.getOrCreateConversation(userId);
        BotStoreService.BotModelSelection savedModel = conv.getModelProviderId() != null && conv.getModelId() != null
                ? new BotStoreService.BotModelSelection(conv.getModelProviderId(), conv.getModelId())
                : null;
        BotLlmService.ResolvedTarget target = botLlm.resolveTarget(null, savedModel);
        if (target == null) {
            return botStore.markJobExecuted(job, "error", "未配置可用的模型服务");
        }
        try {
            String memoryContext = memoryService.buildMemoryPromptContext(userId, job.getPrompt(), conv.getSummary());
            BotPersonaSupport.BotPersonaConfig persona = botStore.getPersona(conv);
            String systemPrompt = BotLlmService.buildBotSystemPrompt(memoryContext, true, true, job.getName(), persona, 0);
            BotStoreService.BotMessageDto promptMsg = new BotStoreService.BotMessageDto(
                    "cron-prompt", userId, "user", job.getPrompt(), null, null, null, System.currentTimeMillis()
            );
            BotLlmService.ToolTurnResult res = botLlm.streamTurnWithTools(
                    target,
                    systemPrompt,
                    List.of(promptMsg),
                    toolService.getToolDefinitions(false),
                    call -> toolService.executeTool(userId, call),
                    new BotLlmService.TurnCallbacks() {
                        @Override
                        public void onDelta(String delta) {}

                        @Override
                        public void onReasoning(String delta) {}
                    },
                    new AtomicBoolean(false)
            );
            String reply = res.content().isBlank() ? "（定时任务已执行，无输出内容）" : res.content();
            BotStoreService.BotMessageDto saved = botStore.appendMessage(
                    userId,
                    "assistant",
                    reply,
                    res.reasoning().isBlank() ? null : res.reasoning(),
                    target.label(),
                    Map.of(
                            "kind", "cron",
                            "cron", Map.of("jobId", job.getId(), "jobName", job.getName())
                    )
            );
            botStore.publishLive(userId, Map.of("type", "message_appended", "message", saved));
            return botStore.markJobExecuted(job, "ok", null);
        } catch (Exception ex) {
            return botStore.markJobExecuted(job, "error", ex.getMessage() != null ? ex.getMessage() : "执行失败");
        }
    }
}
