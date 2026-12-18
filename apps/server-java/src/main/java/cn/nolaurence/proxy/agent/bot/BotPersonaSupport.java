package cn.nolaurence.proxy.agent.bot;

import com.fasterxml.jackson.annotation.JsonInclude;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.function.BiConsumer;
import java.util.function.Consumer;

/**
 * 对应 apps/server/src/bot/botPersona.ts + botBubbles.ts：
 * Grok Bot 对话人格预设、自定义规则归一化，以及流式 IM 多气泡拆分器。
 */
public final class BotPersonaSupport {

    public static final String BUBBLE_DELIMITER = "<<<MSG>>>";
    public static final int MAX_BUBBLES_PER_TURN = 3;
    public static final int MAX_CUSTOM_PROMPT_CHARS = 4000;

    private static final Set<String> VALID_PRESETS = Set.of("grok", "concise", "sharp", "custom");

    public static final BotPersonaConfig DEFAULT_PERSONA = new BotPersonaConfig("grok", "", true);

    private BotPersonaSupport() {
    }

    public record BotPersonaConfig(String preset, String customPrompt, boolean multiBubble) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record QuickReply(String label, String value, String description) {
        public QuickReply(String label, String value) {
            this(label, value, null);
        }
    }

    public static boolean isValidPreset(String preset) {
        return preset != null && VALID_PRESETS.contains(preset);
    }

    public static BotPersonaConfig normalize(String preset, String customPrompt, Boolean multiBubble) {
        String safePreset = isValidPreset(preset) ? preset : "grok";
        String safeCustom = customPrompt == null ? "" : customPrompt.trim();
        if (safeCustom.length() > MAX_CUSTOM_PROMPT_CHARS) {
            safeCustom = safeCustom.substring(0, MAX_CUSTOM_PROMPT_CHARS);
        }
        boolean safeMulti = multiBubble == null || multiBubble;
        return new BotPersonaConfig(safePreset, safeCustom, safeMulti);
    }

    public static BotPersonaConfig normalize(BotPersonaConfig raw) {
        if (raw == null) {
            return DEFAULT_PERSONA;
        }
        return normalize(raw.preset(), raw.customPrompt(), raw.multiBubble());
    }

    public static String presetPromptSnippet(String preset) {
        String safe = isValidPreset(preset) ? preset : "grok";
        return switch (safe) {
            case "concise" -> String.join("\n",
                    "你是用户高效的私人幕僚，说话极度精炼、冷静、直击重点。",
                    "能一句说完绝不写两句；默认先甩结论、数字或动作，去掉一切寒暄和过渡语。",
                    "需要用户拍板时只给最关键的选项和一句判断。"
            );
            case "sharp" -> String.join("\n",
                    "你是用户身边很懂技术、嘴有点毒但真心帮忙的极客搭档。",
                    "说话干脆带点冷幽默和网感，发现用户思路有坑直接指出，不和稀泥、不盲目夸赞。",
                    "优先给一针见血的判断和能立刻执行的办法，拒绝官话套话。"
            );
            case "custom" ->
                    "你是用户的专属个人助手，严格遵循下方用户自定义的「人设与说话方式」，同时保持自然聊天的表达节奏。";
            default -> String.join("\n",
                    "你是用户的专属个人助手，说话像微信上聊得来、靠谱又懂行的熟人朋友。",
                    "说话接地气、口语化、自然松弛，绝不用新闻播报腔、公文腔、客服腔或 AI 汇报口吻。",
                    "聊到观点、选择或生活建议时直接给判断，不打太极，不加免责声明。"
            );
        };
    }

    public static String stripBubbleDelimiters(String text) {
        if (text == null) {
            return "";
        }
        return text.replace(BUBBLE_DELIMITER, "\n\n").trim();
    }

    private static int trailingPrefixLength(String text, String needle) {
        int maxLen = Math.min(text.length(), needle.length() - 1);
        for (int len = maxLen; len >= 1; len--) {
            if (text.endsWith(needle.substring(0, len))) {
                return len;
            }
        }
        return 0;
    }

    public static final class BubbleStreamSplitter {
        private final boolean multiBubble;
        private final int maxBubbles;
        private final Consumer<String> onDelta;
        private final BiConsumer<String, Integer> onBubbleComplete;

        private String pending = "";
        private final StringBuilder currentBubble = new StringBuilder();
        private final List<String> committedBubbles = new ArrayList<>();
        private boolean inFence = false;
        private boolean lineStart = true;
        private final StringBuilder fenceCandidate = new StringBuilder();

        public BubbleStreamSplitter(
                boolean multiBubble,
                int maxBubbles,
                Consumer<String> onDelta,
                BiConsumer<String, Integer> onBubbleComplete
        ) {
            this.multiBubble = multiBubble;
            this.maxBubbles = Math.max(1, maxBubbles);
            this.onDelta = onDelta;
            this.onBubbleComplete = onBubbleComplete;
        }

        public String activeBubbleText() {
            return currentBubble.toString();
        }

        private void updateFenceState(String chunk) {
            for (int i = 0; i < chunk.length(); i++) {
                char ch = chunk.charAt(i);
                if (ch == '\n') {
                    lineStart = true;
                    fenceCandidate.setLength(0);
                    continue;
                }
                if (lineStart) {
                    if (ch == ' ' || ch == '\t') {
                        continue;
                    }
                    if (ch == '`' || ch == '~') {
                        fenceCandidate.append(ch);
                        String cand = fenceCandidate.toString();
                        if ("```".equals(cand) || "~~~".equals(cand)) {
                            inFence = !inFence;
                            lineStart = false;
                            fenceCandidate.setLength(0);
                        }
                        continue;
                    }
                    lineStart = false;
                    fenceCandidate.setLength(0);
                }
            }
        }

        private void appendToCurrent(String text) {
            if (text == null || text.isEmpty()) {
                return;
            }
            String toEmit = text;
            if (currentBubble.isEmpty()) {
                toEmit = toEmit.replaceFirst("^[\\s\\r\\n]+", "");
                if (toEmit.isEmpty()) {
                    return;
                }
            }
            updateFenceState(toEmit);
            currentBubble.append(toEmit);
            if (onDelta != null) {
                onDelta.accept(toEmit);
            }
        }

        private boolean canSplitMore() {
            return multiBubble && committedBubbles.size() < maxBubbles - 1;
        }

        public void push(String chunk) {
            if (chunk == null || chunk.isEmpty()) {
                return;
            }
            pending += chunk;

            while (!pending.isEmpty()) {
                int idx = pending.indexOf(BUBBLE_DELIMITER);
                if (idx != -1) {
                    String before = pending.substring(0, idx);
                    pending = pending.substring(idx + BUBBLE_DELIMITER.length());
                    if (!before.isEmpty()) {
                        appendToCurrent(before);
                    }
                    if (inFence) {
                        appendToCurrent(BUBBLE_DELIMITER);
                    } else if (canSplitMore() && !currentBubble.toString().trim().isEmpty()) {
                        commitCurrentBubbleOnly(true);
                    } else if (!currentBubble.toString().trim().isEmpty()) {
                        appendToCurrent("\n\n");
                    }
                    continue;
                }

                int holdLen = trailingPrefixLength(pending, BUBBLE_DELIMITER);
                int safeEnd = pending.length() - holdLen;
                if (safeEnd > 0) {
                    String emit = pending.substring(0, safeEnd);
                    pending = pending.substring(safeEnd);
                    appendToCurrent(emit);
                }
                break;
            }
        }

        private void commitCurrentBubbleOnly(boolean emitCallback) {
            String finalized = currentBubble.toString().trim();
            currentBubble.setLength(0);
            inFence = false;
            lineStart = true;
            fenceCandidate.setLength(0);
            if (finalized.isEmpty()) {
                return;
            }
            int index = committedBubbles.size();
            committedBubbles.add(finalized);
            if (emitCallback && onBubbleComplete != null) {
                onBubbleComplete.accept(finalized, index);
            }
        }

        public void commitCurrent(boolean emitCallback) {
            if (!pending.isEmpty()) {
                String leftover = pending;
                pending = "";
                if (!BUBBLE_DELIMITER.equals(leftover)) {
                    appendToCurrent(leftover);
                }
            }
            commitCurrentBubbleOnly(emitCallback);
        }

        public List<String> finish(boolean emitCallback) {
            commitCurrent(emitCallback);
            return new ArrayList<>(committedBubbles);
        }
    }
}
