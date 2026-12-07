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
 */
@Service
public class BotCronSchedulerService {

    private static final Logger log = LoggerFactory.getLogger(BotCronSchedulerService.class);

    private final BotStoreService botStore;
    private final BotCronJobMapper cronMapper;
    private final BotLlmService botLlm;

    public BotCronSchedulerService(BotStoreService botStore, BotCronJobMapper cronMapper, BotLlmService botLlm) {
        this.botStore = botStore;
        this.cronMapper = cronMapper;
        this.botLlm = botLlm;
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
            BotStoreService.BotMessageDto promptMsg = new BotStoreService.BotMessageDto(
                    "cron-prompt", userId, "user", job.getPrompt(), null, null, null, System.currentTimeMillis()
            );
            BotLlmService.StreamResult res = botLlm.streamChatCompletion(
                    target, conv.getSummary(), List.of(promptMsg), d -> {}, r -> {}, new AtomicBoolean(false)
            );
            String reply = res.content().isBlank() ? "（定时任务已执行，无输出内容）" : res.content();
            BotStoreService.BotMessageDto saved = botStore.appendMessage(
                    userId,
                    "assistant",
                    reply,
                    res.reasoning().isBlank() ? null : res.reasoning(),
                    target.label(),
                    Map.of("kind", "cron", "cronId", job.getId(), "cronName", job.getName())
            );
            botStore.publishLive(userId, Map.of("type", "message", "message", saved));
            return botStore.markJobExecuted(job, "ok", null);
        } catch (Exception ex) {
            return botStore.markJobExecuted(job, "error", ex.getMessage() != null ? ex.getMessage() : "执行失败");
        }
    }
}
