package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.bot.BotLlmService;
import cn.nolaurence.proxy.agent.bot.BotPersonaSupport;
import cn.nolaurence.proxy.agent.bot.BotStoreService;
import cn.nolaurence.proxy.agent.bot.BotToolService;
import cn.nolaurence.proxy.agent.persistence.entity.BotConversationEntity;
import cn.nolaurence.proxy.agent.workspace.WorkspaceProjectService;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest
@ActiveProfiles("test")
class BotPersonaAndBubbleTest {

    @Autowired private BotStoreService botStore;
    @Autowired private BotToolService toolService;
    @Autowired private WorkspaceProjectService workspaceService;

    @Test
    void bubbleStreamSplitterHandlesChunkedDelimitersCodeFencesAndMaxLimit() {
        List<String> deltas = new ArrayList<>();
        List<String> committed = new ArrayList<>();

        BotPersonaSupport.BubbleStreamSplitter splitter = new BotPersonaSupport.BubbleStreamSplitter(
                true,
                3,
                deltas::add,
                (text, idx) -> committed.add(idx + ":" + text)
        );
        splitter.push("先说结论。<");
        splitter.push("<<");
        splitter.push("MSG>>>\n第二条气泡");
        splitter.push("<<<MSG>>>第三条气泡<<<MSG>>>第四条并入第三条");
        List<String> bubbles = splitter.finish(false);

        assertThat(committed).containsExactly("0:先说结论。", "1:第二条气泡");
        assertThat(bubbles).containsExactly("先说结论。", "第二条气泡", "第三条气泡\n\n第四条并入第三条");
        assertThat(String.join("", deltas)).doesNotContain(BotPersonaSupport.BUBBLE_DELIMITER);

        BotPersonaSupport.BubbleStreamSplitter fenceSplitter = new BotPersonaSupport.BubbleStreamSplitter(true, 3, null, null);
        fenceSplitter.push("```txt\nfoo\n<<<MSG>>>\nbar\n```\n<<<MSG>>>后面才拆");
        List<String> fenceBubbles = fenceSplitter.finish(false);
        assertThat(fenceBubbles).hasSize(2);
        assertThat(fenceBubbles.get(0)).contains(BotPersonaSupport.BUBBLE_DELIMITER);
        assertThat(fenceBubbles.get(1)).isEqualTo("后面才拆");
    }

    @Test
    void systemPromptAndPersonaPersistenceWorkEndToEnd() {
        String userId = "persona-u-" + UUID.randomUUID();
        BotConversationEntity initial = botStore.getOrCreateConversation(userId);
        assertThat(botStore.getPersona(initial)).isEqualTo(BotPersonaSupport.DEFAULT_PERSONA);

        BotPersonaSupport.BotPersonaConfig updated = botStore.setPersona(
                userId,
                new BotPersonaSupport.BotPersonaConfig("sharp", "先给结论，错了直接指出来。", true)
        );
        assertThat(updated.preset()).isEqualTo("sharp");
        assertThat(updated.customPrompt()).isEqualTo("先给结论，错了直接指出来。");
        assertThat(updated.multiBubble()).isTrue();

        BotConversationEntity reloaded = botStore.getOrCreateConversation(userId);
        assertThat(botStore.getPersona(reloaded)).isEqualTo(updated);

        String prompt = BotLlmService.buildBotSystemPrompt("", true, false, null, updated, 6);
        assertThat(prompt)
                .contains("极客搭档")
                .contains("先给结论，错了直接指出来。")
                .contains(BotPersonaSupport.BUBBLE_DELIMITER)
                .contains("【风格提醒】");

        String cronPrompt = BotLlmService.buildBotSystemPrompt("", false, true, "晨报", updated, 10);
        assertThat(cronPrompt)
                .doesNotContain(BotPersonaSupport.BUBBLE_DELIMITER)
                .doesNotContain("【风格提醒】");
    }

    @Test
    void listWorkspacesReturnsQuickReplyChoices() {
        String userId = "ws-choice-u-" + UUID.randomUUID();
        workspaceService.createUserWorkspace(userId, "grok-demo-repo");

        BotLlmService.ToolExecutionResult res = toolService.executeTool(
                userId,
                new BotLlmService.ToolCall("call-1", "list_workspaces", "{}")
        );
        assertThat(res.trace().ok()).isTrue();
        assertThat(res.quickReplies())
                .extracting(BotPersonaSupport.QuickReply::label)
                .contains("grok-demo-repo");
    }
}
