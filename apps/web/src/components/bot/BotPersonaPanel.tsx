import { useEffect, useState } from "react";
import { Check, ChevronLeft, Loader2, RotateCcw, Sparkles, X } from "lucide-react";
import type { BotPersonaConfig, BotPersonaPreset } from "../../lib/botClient";
import { cn } from "../../lib/utils";

export const DEFAULT_BOT_PERSONA: BotPersonaConfig = {
  preset: "grok",
  customPrompt: "",
  multiBubble: true,
};

export type BotMessageLayout = "bubble" | "flat";

export interface BotUiPrefs {
  layout: BotMessageLayout;
  bubbleWidth: number;
  flatWidth: number;
  showReasoning: boolean;
}

export const DEFAULT_BOT_UI_PREFS: BotUiPrefs = {
  layout: "bubble",
  bubbleWidth: 82,
  flatWidth: 100,
  showReasoning: false,
};

const BOT_UI_PREFS_KEY = "cca_bot_ui_prefs_v1";

function clampWidth(val: unknown, fallback: number): number {
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(50, Math.min(100, Math.round(n / 5) * 5));
}

export function loadBotUiPrefs(): BotUiPrefs {
  try {
    const raw = localStorage.getItem(BOT_UI_PREFS_KEY);
    if (!raw) return { ...DEFAULT_BOT_UI_PREFS };
    const parsed = JSON.parse(raw) as Partial<BotUiPrefs>;
    return {
      layout: parsed.layout === "flat" ? "flat" : "bubble",
      bubbleWidth: clampWidth(parsed.bubbleWidth, DEFAULT_BOT_UI_PREFS.bubbleWidth),
      flatWidth: clampWidth(parsed.flatWidth, DEFAULT_BOT_UI_PREFS.flatWidth),
      showReasoning: parsed.showReasoning === true,
    };
  } catch {
    return { ...DEFAULT_BOT_UI_PREFS };
  }
}

export function saveBotUiPrefs(prefs: BotUiPrefs): void {
  try {
    localStorage.setItem(BOT_UI_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

export const MAX_PERSONA_CUSTOM_PROMPT_CHARS = 4000;

export const BOT_PERSONA_PRESET_OPTIONS: ReadonlyArray<{
  id: BotPersonaPreset;
  name: string;
  tagline: string;
}> = [
  {
    id: "grok",
    name: "Grok 朋友味",
    tagline: "温暖直接、短句自然聊，少列表少客套",
  },
  {
    id: "concise",
    name: "极简秘书",
    tagline: "惜字如金，纯结论 + 下一步，零寒暄",
  },
  {
    id: "sharp",
    name: "犀利极客",
    tagline: "直率挑刺、工程直觉强、带点轻幽默",
  },
  {
    id: "custom",
    name: "自定义",
    tagline: "完全按你的专属人设与规则来聊",
  },
];

const QUICK_RULE_CHIPS: ReadonlyArray<{ label: string; rule: string }> = [
  { label: "先给结论", rule: "每次先给结论或直接给答案，理由放后面。" },
  { label: "尽量少列清单", rule: "默认用自然口语短段，尽量不用 bullet 列表和小标题。" },
  { label: "可以反驳我", rule: "发现我思路有漏洞时直接指出，不要顺着夸。" },
  { label: "带点幽默", rule: "语气轻松一点，偶尔可以带点冷幽默，但别油腻。" },
  { label: "两句以内", rule: "日常闲聊和简单问题尽量控制在两句话以内。" },
];

export function getPersonaPresetName(preset: BotPersonaPreset): string {
  return BOT_PERSONA_PRESET_OPTIONS.find((item) => item.id === preset)?.name ?? "Grok 朋友味";
}

interface BotPersonaPanelProps {
  persona: BotPersonaConfig;
  uiPrefs?: BotUiPrefs;
  onChangeUiPrefs?: (next: BotUiPrefs) => void;
  saving: boolean;
  error: string;
  onBack: () => void;
  onClose: () => void;
  onSave: (next: BotPersonaConfig) => Promise<void>;
}

export function BotPersonaPanel({
  persona,
  uiPrefs = DEFAULT_BOT_UI_PREFS,
  onChangeUiPrefs,
  saving,
  error,
  onBack,
  onClose,
  onSave,
}: BotPersonaPanelProps) {
  const [preset, setPreset] = useState<BotPersonaPreset>(persona.preset);
  const [customPrompt, setCustomPrompt] = useState(persona.customPrompt);
  const [multiBubble, setMultiBubble] = useState(persona.multiBubble);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    setPreset(persona.preset);
    setCustomPrompt(persona.customPrompt);
    setMultiBubble(persona.multiBubble);
  }, [persona]);

  const trimmedCustom = customPrompt.trim();
  const isDirty =
    preset !== persona.preset ||
    trimmedCustom !== persona.customPrompt.trim() ||
    multiBubble !== persona.multiBubble;

  const isDefault =
    preset === DEFAULT_BOT_PERSONA.preset &&
    trimmedCustom === DEFAULT_BOT_PERSONA.customPrompt &&
    multiBubble === DEFAULT_BOT_PERSONA.multiBubble;

  const handleAppendRule = (rule: string) => {
    setCustomPrompt((prev) => {
      if (prev.includes(rule)) return prev;
      const base = prev.trimEnd();
      const next = base ? `${base}\n- ${rule}` : `- ${rule}`;
      return next.slice(0, MAX_PERSONA_CUSTOM_PROMPT_CHARS);
    });
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSavedNotice(false);
    await onSave({
      preset,
      customPrompt: trimmedCustom,
      multiBubble,
    });
    setSavedNotice(true);
    window.setTimeout(() => setSavedNotice(false), 2000);
  };

  const handleReset = () => {
    setPreset(DEFAULT_BOT_PERSONA.preset);
    setCustomPrompt(DEFAULT_BOT_PERSONA.customPrompt);
    setMultiBubble(DEFAULT_BOT_PERSONA.multiBubble);
    setSavedNotice(false);
  };

  return (
    <>
      <div className="flex h-[var(--workspace-topbar-height,52px)] shrink-0 items-center justify-between gap-2 border-b border-[var(--bt-line)] px-3.5">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[13px] font-medium text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
        >
          <ChevronLeft className="size-4" strokeWidth={1.75} />
          <span>说话风格</span>
        </button>
        <button
          type="button"
          aria-label="关闭详情"
          onClick={onClose}
          className="dsb-round-btn flex size-8 items-center justify-center rounded-full"
        >
          <X className="size-4" strokeWidth={1.75} />
        </button>
      </div>

      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4"
      >
        <p className="mb-3.5 text-[12px] leading-5 text-[var(--bt-ink-3)]">
          调整个人助手的语气、篇幅与聊天气泡节奏，保存后下一条消息立刻生效。
        </p>

        {error && (
          <div className="mb-3 rounded-xl border border-[var(--bt-danger)]/25 bg-red-50 px-3 py-2 text-[12px] text-red-700 dark:bg-red-950/50 dark:text-red-300">
            {error}
          </div>
        )}

        {/* 预设风格 */}
        <section className="mb-4">
          <div className="mb-2 text-[12px] font-medium text-[var(--bt-ink-2)]">预设人格</div>
          <div className="space-y-2">
            {BOT_PERSONA_PRESET_OPTIONS.map((option) => {
              const selected = preset === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => setPreset(option.id)}
                  className={cn(
                    "dsb-detail-card flex w-full items-start justify-between gap-2.5 px-3 py-2.5 text-left transition-colors",
                    selected
                      ? "border-[var(--bt-accent-fg)] bg-[var(--bt-accent-soft)]/50"
                      : "hover:bg-[var(--bt-hover)]",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-[13px] font-medium text-[var(--bt-ink)]">
                      <span>{option.name}</span>
                    </div>
                    <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--bt-ink-3)]">
                      {option.tagline}
                    </div>
                  </div>
                  <span
                    className={cn(
                      "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
                      selected
                        ? "border-[var(--bt-accent)] bg-[var(--bt-accent)] text-white"
                        : "border-[var(--bt-line-2)]",
                    )}
                  >
                    {selected && <Check className="size-2.5" strokeWidth={2.5} />}
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        {/* IM 多气泡开关 */}
        <section className="mb-4">
          <button
            type="button"
            role="switch"
            aria-checked={multiBubble}
            onClick={() => setMultiBubble((v) => !v)}
            className="dsb-detail-card flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left transition-colors hover:bg-[var(--bt-hover)]"
          >
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-[var(--bt-ink)]">IM 多气泡节奏</div>
              <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--bt-ink-3)]">
                有停顿或追问时拆成 2～3 条短消息发出，更像真人聊天
              </div>
            </div>
            <span
              className={cn(
                "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors",
                multiBubble ? "bg-[var(--bt-accent)]" : "bg-[var(--bt-line-2)]",
              )}
            >
              <span
                className={cn(
                  "inline-block size-3.5 rounded-full bg-white shadow-xs transition-transform",
                  multiBubble ? "translate-x-[18px]" : "translate-x-[3px]",
                )}
              />
            </span>
          </button>
        </section>

        {/* 界面显示与排版（即改即生效） */}
        {onChangeUiPrefs && (
          <section className="mb-4 space-y-2">
            <div className="text-[12px] font-medium text-[var(--bt-ink-2)]">对话外观</div>

            <div className="dsb-detail-card space-y-3 px-3 py-2.5">
              {/* 气泡 / 平铺切换 */}
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12.5px] font-medium text-[var(--bt-ink)]">消息布局</span>
                <div className="inline-flex rounded-[8px] border border-[var(--bt-line)] bg-[var(--bt-hover)]/60 p-0.5 text-[11.5px]">
                  <button
                    type="button"
                    onClick={() => onChangeUiPrefs({ ...uiPrefs, layout: "bubble" })}
                    className={cn(
                      "rounded-[6px] px-2.5 py-0.5 transition-colors",
                      uiPrefs.layout === "bubble"
                        ? "bg-[var(--bt-card)] font-medium text-[var(--bt-ink)] shadow-2xs"
                        : "text-[var(--bt-ink-3)] hover:text-[var(--bt-ink)]",
                    )}
                  >
                    气泡
                  </button>
                  <button
                    type="button"
                    onClick={() => onChangeUiPrefs({ ...uiPrefs, layout: "flat" })}
                    className={cn(
                      "rounded-[6px] px-2.5 py-0.5 transition-colors",
                      uiPrefs.layout === "flat"
                        ? "bg-[var(--bt-card)] font-medium text-[var(--bt-ink)] shadow-2xs"
                        : "text-[var(--bt-ink-3)] hover:text-[var(--bt-ink)]",
                    )}
                  >
                    平铺
                  </button>
                </div>
              </div>

              {/* 宽度滑块 */}
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[12px]">
                  <span className="text-[var(--bt-ink-2)]">
                    {uiPrefs.layout === "flat" ? "正文宽度" : "气泡宽度"}
                  </span>
                  <span className="tabular-nums text-[var(--bt-ink-3)]">
                    {uiPrefs.layout === "flat" ? uiPrefs.flatWidth : uiPrefs.bubbleWidth}%
                  </span>
                </div>
                <input
                  type="range"
                  min={50}
                  max={100}
                  step={5}
                  value={uiPrefs.layout === "flat" ? uiPrefs.flatWidth : uiPrefs.bubbleWidth}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    onChangeUiPrefs(
                      uiPrefs.layout === "flat"
                        ? { ...uiPrefs, flatWidth: val }
                        : { ...uiPrefs, bubbleWidth: val },
                    );
                  }}
                  className="h-1.5 w-full cursor-pointer accent-[var(--bt-accent)]"
                />
              </div>

              {/* 显示思考过程开关 */}
              <button
                type="button"
                role="switch"
                aria-checked={uiPrefs.showReasoning}
                onClick={() =>
                  onChangeUiPrefs({ ...uiPrefs, showReasoning: !uiPrefs.showReasoning })
                }
                className="flex w-full items-center justify-between gap-2 border-t border-[var(--bt-line)] pt-2.5 text-left"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[12.5px] font-medium text-[var(--bt-ink)]">显示思考过程</div>
                  <div className="text-[11px] text-[var(--bt-ink-3)]">
                    关闭后隐藏模型思考折叠块，只留轻量状态提示
                  </div>
                </div>
                <span
                  className={cn(
                    "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors",
                    uiPrefs.showReasoning ? "bg-[var(--bt-accent)]" : "bg-[var(--bt-line-2)]",
                  )}
                >
                  <span
                    className={cn(
                      "inline-block size-3.5 rounded-full bg-white shadow-xs transition-transform",
                      uiPrefs.showReasoning ? "translate-x-[18px]" : "translate-x-[3px]",
                    )}
                  />
                </span>
              </button>
            </div>
          </section>
        )}

        {/* 自定义补充规则 */}
        <section className="mb-4">
          <div className="mb-1.5 flex items-center justify-between">
            <label
              htmlFor="bot-persona-custom"
              className="text-[12px] font-medium text-[var(--bt-ink-2)]"
            >
              自定义人设与说话习惯
            </label>
            <span className="text-[11px] tabular-nums text-[var(--bt-ink-3)]">
              {customPrompt.length} / {MAX_PERSONA_CUSTOM_PROMPT_CHARS}
            </span>
          </div>
          <textarea
            id="bot-persona-custom"
            rows={5}
            maxLength={MAX_PERSONA_CUSTOM_PROMPT_CHARS}
            value={customPrompt}
            onChange={(e) => setCustomPrompt(e.target.value)}
            placeholder={
              "可按 Grok Bot 风格补充（选填）：\n职责：帮我盯项目进度、搜资料、整理思路\n边界：不确定直接说，别瞎编\n说话方式：短句口语、先给结论、少用列表"
            }
            className="w-full resize-y rounded-lg border border-[var(--bt-line-2)] bg-transparent px-3 py-2 text-[12.5px] leading-5 text-[var(--bt-ink)] outline-none placeholder:text-[var(--bt-ink-3)] focus:border-[var(--bt-accent-fg)]"
          />
          <div className="mt-2 flex flex-wrap gap-1.5">
            {QUICK_RULE_CHIPS.map((chip) => {
              const active = customPrompt.includes(chip.rule);
              return (
                <button
                  key={chip.label}
                  type="button"
                  onClick={() => handleAppendRule(chip.rule)}
                  className={cn(
                    "rounded-full border px-2.5 py-0.5 text-[11px] transition-colors",
                    active
                      ? "border-[var(--bt-accent-fg)]/50 bg-[var(--bt-accent-soft)] text-[var(--bt-accent-fg)]"
                      : "border-[var(--bt-line-2)] text-[var(--bt-ink-2)] hover:border-[var(--bt-accent-fg)]/40 hover:text-[var(--bt-ink)]",
                  )}
                >
                  + {chip.label}
                </button>
              );
            })}
          </div>
        </section>

        {/* 保存与恢复 */}
        <div className="mt-auto flex items-center gap-2 pt-2">
          <button
            type="submit"
            disabled={saving || !isDirty}
            className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg bg-[var(--bt-accent)] text-[13px] font-medium text-white transition-colors hover:bg-[var(--bt-accent-hover)] disabled:opacity-45"
          >
            {saving ? (
              <>
                <Loader2 className="size-3.5 animate-spin" />
                <span>保存中…</span>
              </>
            ) : savedNotice ? (
              <>
                <Check className="size-3.5" strokeWidth={2} />
                <span>已保存</span>
              </>
            ) : (
              <>
                <Sparkles className="size-3.5" strokeWidth={1.75} />
                <span>保存风格</span>
              </>
            )}
          </button>
          <button
            type="button"
            disabled={saving || isDefault}
            onClick={handleReset}
            title="恢复默认 Grok 朋友味"
            className="dsb-round-btn inline-flex h-9 items-center justify-center gap-1 rounded-lg px-3 text-[12.5px] disabled:opacity-40"
          >
            <RotateCcw className="size-3.5" strokeWidth={1.75} />
            <span>默认</span>
          </button>
        </div>
      </form>
    </>
  );
}
