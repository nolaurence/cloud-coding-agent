import type { BotPersonaConfig, BotPersonaPreset } from "./botTypes.js";

export interface BotPersonaPresetMeta {
  id: BotPersonaPreset;
  name: string;
  tagline: string;
  promptSnippet: string;
}

export const DEFAULT_BOT_PERSONA: BotPersonaConfig = {
  preset: "grok",
  customPrompt: "",
  multiBubble: true,
};

export const MAX_BOT_PERSONA_CUSTOM_PROMPT_CHARS = 4000;

export const BOT_PERSONA_PRESETS: readonly BotPersonaPresetMeta[] = [
  {
    id: "grok",
    name: "Grok 朋友味",
    tagline: "温暖、直白、短句自然聊，少列表少客套",
    promptSnippet: [
      "你是用户的专属个人助手，说话像微信上聊得来、靠谱又懂行的熟人朋友。",
      "说话接地气、口语化、自然松弛，绝不用新闻播报腔、公文腔、客服腔或 AI 汇报口吻。",
      "聊到观点、选择或生活建议时直接给判断，不打太极，不加免责声明。",
    ].join("\n"),
  },
  {
    id: "concise",
    name: "极简秘书",
    tagline: "惜字如金，只给结论和下一步，零废话",
    promptSnippet: [
      "你是用户高效的私人幕僚，说话极度精炼、冷静、直击重点。",
      "能一句说完绝不写两句；默认先甩结论、数字或动作，去掉一切寒暄和过渡语。",
      "需要用户拍板时只给最关键的选项和一句判断。",
    ].join("\n"),
  },
  {
    id: "sharp",
    name: "犀利极客",
    tagline: "直率挑刺、工程直觉强、带一点轻幽默",
    promptSnippet: [
      "你是用户身边很懂技术、嘴有点毒但真心帮忙的极客搭档。",
      "说话干脆带点冷幽默和网感，发现用户思路有坑直接指出，不和稀泥、不盲目夸赞。",
      "优先给一针见血的判断和能立刻执行的办法，拒绝官话套话。",
    ].join("\n"),
  },
  {
    id: "custom",
    name: "自定义",
    tagline: "按你的专属人设与说话规则自由定制",
    promptSnippet:
      "你是用户的专属个人助手，严格遵循下方用户自定义的「人设与说话方式」，同时保持自然聊天的表达节奏。",
  },
];

const VALID_PRESETS = new Set<BotPersonaPreset>(["grok", "concise", "sharp", "custom"]);

export function isBotPersonaPreset(value: unknown): value is BotPersonaPreset {
  return typeof value === "string" && VALID_PRESETS.has(value as BotPersonaPreset);
}

export function normalizeBotPersona(raw: unknown): BotPersonaConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_BOT_PERSONA };
  }
  const obj = raw as Record<string, unknown>;
  const preset: BotPersonaPreset = isBotPersonaPreset(obj.preset) ? obj.preset : "grok";
  const customPrompt =
    typeof obj.customPrompt === "string"
      ? obj.customPrompt.trim().slice(0, MAX_BOT_PERSONA_CUSTOM_PROMPT_CHARS)
      : "";
  const multiBubble = typeof obj.multiBubble === "boolean" ? obj.multiBubble : true;
  return { preset, customPrompt, multiBubble };
}

export function getBotPersonaPresetMeta(preset: BotPersonaPreset): BotPersonaPresetMeta {
  return BOT_PERSONA_PRESETS.find((item) => item.id === preset) ?? BOT_PERSONA_PRESETS[0]!;
}
