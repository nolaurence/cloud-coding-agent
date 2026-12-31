import { useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  Cpu,
  Hand,
  Lock,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { Popover } from "radix-ui";
import {
  DEFAULT_MODEL_PROVIDER_ID,
  REASONING_EFFORTS,
  normalizeModelRefReasoning,
  type AgentMode,
  type AgentRuntime,
  type ModelRef,
  type PermissionMode,
  type ReasoningEffort,
} from "@cca/protocol";
import { useApp } from "../lib/store";
import { cn } from "../lib/utils";
import "./composer.css";

const effortLabels: Record<ReasoningEffort, string> = {
  none: "关闭",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
};

const permissionOptions: Array<{
  mode: PermissionMode;
  label: string;
  description: string;
  icon: typeof Hand;
}> = [
  { mode: "request", label: "请求批准", description: "关键操作始终询问", icon: Hand },
  { mode: "auto", label: "帮我批准", description: "仅风险操作询问", icon: ShieldCheck },
  { mode: "full", label: "完全访问", description: "自动放行所有操作", icon: AlertCircle },
];

function RuntimeIcon({ runtime, className }: { runtime: AgentRuntime; className?: string }) {
  if (runtime === "dsh") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex size-4 shrink-0 items-center justify-center rounded-[5px] bg-gradient-to-br from-blue-500 via-indigo-500 to-violet-500 text-white shadow-2xs",
          className,
        )}
      >
        <Sparkles className="size-2.5 stroke-[2.2]" />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex size-4 shrink-0 items-center justify-center rounded-[5px] bg-gradient-to-br from-emerald-500 via-teal-500 to-cyan-500 text-white shadow-2xs",
        className,
      )}
    >
      <Cpu className="size-2.5 stroke-[2.2]" />
    </span>
  );
}

/**
 * 对齐 t3code-chinese ProviderModelPicker：
 * - 极简触发器：[引擎图标] 模型名 推理强度（无多余下拉箭头、无悬浮黑底气泡）
 * - 多栏弹窗：左栏引擎轨（Codex / DeepSeek Harness）+ 中栏模型搜索与列表 + 右栏推理强度 + 底栏权限与模式
 */
export function ComposerModelPicker({
  value,
  onChange,
  runtime = "codex",
  onRuntimeChange,
  onSwitchRuntimeNewChat,
  runtimeLocked = false,
  showRuntimeRail = false,
  disabled = false,
  updating = false,
  lockedProviderId,
  agentMode = "standard",
  onAgentModeChange,
  permissionMode,
  onPermissionModeChange,
  side = "top",
}: {
  value: ModelRef | undefined;
  onChange: (model: ModelRef) => void;
  runtime?: AgentRuntime;
  onRuntimeChange?: (runtime: AgentRuntime) => void;
  /** 已有会话锁定引擎时，提供一键使用目标引擎新建会话的入口。 */
  onSwitchRuntimeNewChat?: (runtime: AgentRuntime) => void;
  runtimeLocked?: boolean;
  showRuntimeRail?: boolean;
  disabled?: boolean;
  updating?: boolean;
  lockedProviderId?: string;
  agentMode?: AgentMode;
  onAgentModeChange?: (mode: AgentMode) => boolean | void | Promise<boolean | void>;
  permissionMode?: PermissionMode;
  onPermissionModeChange?: (mode: PermissionMode) => void | Promise<void>;
  side?: "top" | "bottom";
}) {
  const models = useApp((state) => state.models);
  const settings = useApp((state) => state.settings);
  const refreshModels = useApp((state) => state.refreshModels);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  const isProviderCompatible = (providerId: string, targetRuntime: AgentRuntime) => {
    if (targetRuntime !== "dsh") return true;
    if (providerId === DEFAULT_MODEL_PROVIDER_ID) return false;
    const provider = settings?.providers.find((candidate) => candidate.id === providerId);
    return Boolean(provider && provider.type !== "azure");
  };

  const availableModels = useMemo(
    () => models.filter((model) => isProviderCompatible(model.ref.providerId, runtime)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [models, runtime, settings?.providers],
  );

  const defaultModel = settings?.defaultModel;
  const fallbackDefault =
    defaultModel &&
    isProviderCompatible(defaultModel.providerId, runtime) &&
    (lockedProviderId === undefined || defaultModel.providerId === lockedProviderId)
      ? defaultModel
      : undefined;
  const current =
    value && isProviderCompatible(value.providerId, runtime) ? value : fallbackDefault;
  const option = availableModels.find(
    (model) =>
      model.ref.providerId === current?.providerId && model.ref.modelId === current?.modelId,
  );

  const modelName = (model: ModelRef) =>
    settings?.providers
      .find((provider) => provider.id === model.providerId)
      ?.models.find((entry) => entry.id === model.modelId)?.name ?? model.modelId;

  const modelLabel = current
    ? modelName(current)
    : runtime === "dsh" && availableModels.length === 0
      ? "需配置自定义模型"
      : "选择模型";

  const supportedEfforts: ReasoningEffort[] = option?.supportedReasoningEfforts?.length
    ? option.supportedReasoningEfforts
    : [...REASONING_EFFORTS];
  const currentEffort =
    current?.reasoningEffort ?? option?.defaultReasoningEffort ?? supportedEfforts[0] ?? "medium";
  const showEffort = Boolean(current) && supportedEfforts.length > 1;
  const effortText = showEffort ? effortLabels[currentEffort] : "";
  const controlsDisabled = disabled || updating;
  const displayRuntimeRail = showRuntimeRail || Boolean(onRuntimeChange) || Boolean(onSwitchRuntimeNewChat);

  const providerTitle = (providerId: string) => {
    if (providerId === DEFAULT_MODEL_PROVIDER_ID) return "Codex 内置模型";
    return settings?.providers.find((provider) => provider.id === providerId)?.name ?? providerId;
  };

  const normalizedQuery = query.trim().toLowerCase();
  const filteredModels = useMemo(() => {
    const list = availableModels.filter((candidate) => {
      if (lockedProviderId && candidate.ref.providerId !== lockedProviderId) return false;
      if (!normalizedQuery) return true;
      const pName = providerTitle(candidate.ref.providerId);
      return (
        candidate.label.toLowerCase().includes(normalizedQuery) ||
        candidate.ref.modelId.toLowerCase().includes(normalizedQuery) ||
        pName.toLowerCase().includes(normalizedQuery)
      );
    });
    const groups = new Map<string, { name: string; items: typeof list }>();
    for (const item of list) {
      const existing = groups.get(item.ref.providerId);
      if (existing) existing.items.push(item);
      else groups.set(item.ref.providerId, { name: providerTitle(item.ref.providerId), items: [item] });
    }
    return [...groups.values()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [availableModels, lockedProviderId, normalizedQuery, settings?.providers]);

  const handleOpenChange = (next: boolean) => {
    if (next && controlsDisabled) return;
    setOpen(next);
    if (next) {
      setQuery("");
      void refreshModels();
      window.requestAnimationFrame(() => searchRef.current?.focus());
    }
  };

  const selectModelOption = (target: (typeof availableModels)[number]) => {
    const normalized = normalizeModelRefReasoning(
      {
        providerId: target.ref.providerId,
        modelId: target.ref.modelId,
        reasoningEffort: currentEffort,
      },
      availableModels,
    );
    onChange(normalized);
  };

  const selectEffort = (effort: ReasoningEffort) => {
    if (!current) return;
    onChange({
      providerId: current.providerId,
      modelId: current.modelId,
      reasoningEffort: effort,
    });
  };

  const hasFooter = Boolean(onPermissionModeChange || onAgentModeChange);

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="composer-model-trigger"
          aria-label={`模型：${modelLabel}${effortText ? `，推理强度 ${effortText}` : ""}`}
          title={`${runtime === "dsh" ? "DeepSeek Harness" : "Codex"} · ${modelLabel}${effortText ? ` · ${effortText}` : ""}`}
          disabled={controlsDisabled}
        >
          <RuntimeIcon runtime={runtime} />
          <span className="composer-model-name text-foreground">{modelLabel}</span>
          {effortText && <span className="composer-model-effort">{effortText}</span>}
        </button>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Content
          className="composer-popover w-[min(34rem,calc(100vw-24px))] overflow-hidden p-0"
          side={side}
          align="end"
          sideOffset={10}
          collisionPadding={12}
          aria-label="选择引擎、模型与推理强度"
        >
          <div className="flex max-h-[22rem] min-h-[16rem] max-sm:max-h-[70dvh] max-sm:flex-col">
            {/* 左栏：执行引擎轨（Codex / DeepSeek Harness） */}
            {displayRuntimeRail && (
              <div className="flex w-[8.75rem] shrink-0 flex-col gap-1 border-r border-border/70 bg-muted/35 p-2 max-sm:w-full max-sm:flex-row max-sm:border-b max-sm:border-r-0">
                <div className="px-1.5 pb-1 pt-0.5 text-[11px] font-medium text-muted-foreground max-sm:hidden">
                  执行引擎
                </div>
                {(
                  [
                    { id: "codex" as const, name: "Codex", sub: "OpenAI Codex" },
                    { id: "dsh" as const, name: "Harness", sub: "DeepSeek DSH" },
                  ] as const
                ).map((item) => {
                  const active = runtime === item.id;
                  const canSwitchDirect = Boolean(onRuntimeChange) && !runtimeLocked;
                  const canNewChatSwitch = !active && runtimeLocked && Boolean(onSwitchRuntimeNewChat);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      disabled={controlsDisabled || (!canSwitchDirect && !canNewChatSwitch && !active)}
                      onClick={() => {
                        if (active) return;
                        if (canSwitchDirect) {
                          onRuntimeChange?.(item.id);
                        } else if (canNewChatSwitch) {
                          setOpen(false);
                          onSwitchRuntimeNewChat?.(item.id);
                        }
                      }}
                      title={
                        active
                          ? `当前引擎：${item.sub}`
                          : canSwitchDirect
                            ? `切换到 ${item.sub}`
                            : canNewChatSwitch
                              ? `会话已锁定引擎；点击用 ${item.sub} 新建会话`
                              : "当前会话创建后不可切换引擎"
                      }
                      className={cn(
                        "flex min-w-0 items-center gap-2 rounded-lg px-2 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:flex-1",
                        active
                          ? "bg-background text-foreground shadow-2xs ring-1 ring-border/70"
                          : "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
                        !active && !canSwitchDirect && !canNewChatSwitch && "opacity-50",
                      )}
                    >
                      <RuntimeIcon runtime={item.id} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium leading-4">
                          {item.name}
                        </span>
                        <span className="block truncate text-[10px] leading-3.5 text-muted-foreground">
                          {canNewChatSwitch ? "新建并切换" : item.sub}
                        </span>
                      </span>
                      {!active && runtimeLocked && (
                        canNewChatSwitch ? (
                          <Plus className="size-3 shrink-0 text-muted-foreground" />
                        ) : (
                          <Lock className="size-3 shrink-0 text-muted-foreground/70" />
                        )
                      )}
                    </button>
                  );
                })}
                {runtimeLocked && (
                  <p className="mt-auto px-1.5 pt-2 text-[10.5px] leading-4 text-muted-foreground/80 max-sm:hidden">
                    {onSwitchRuntimeNewChat
                      ? "当前会话已锁定引擎，点击另一引擎可快速新建会话。"
                      : "引擎在新建会话时选定。"}
                  </p>
                )}
              </div>
            )}

            {/* 中栏：模型搜索与列表 */}
            <div className="flex min-w-0 flex-1 flex-col">
              <div className="flex items-center gap-1.5 border-b border-border/60 px-2.5 py-2">
                <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <input
                  ref={searchRef}
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索模型…"
                  aria-label="搜索模型"
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-placeholder focus:outline-none [&::-webkit-search-cancel-button]:hidden"
                />
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                {filteredModels.length === 0 ? (
                  <div className="px-3 py-6 text-center text-xs leading-5 text-muted-foreground">
                    {runtime === "dsh" && availableModels.length === 0
                      ? "DSH 引擎需要先在「设置 → 模型」中配置 OpenAI 兼容或 Anthropic 自定义模型。"
                      : "没有匹配的可用模型"}
                  </div>
                ) : (
                  filteredModels.map((group) => (
                    <div key={group.name} className="mb-1.5 last:mb-0">
                      <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                        {group.name}
                      </div>
                      {group.items.map((item) => {
                        const selected =
                          current?.providerId === item.ref.providerId &&
                          current?.modelId === item.ref.modelId;
                        return (
                          <button
                            key={`${item.ref.providerId}:${item.ref.modelId}`}
                            type="button"
                            onClick={() => selectModelOption(item)}
                            className={cn(
                              "flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                              selected ? "bg-accent/65 font-medium text-foreground" : "text-foreground/90",
                            )}
                          >
                            <span className="min-w-0 flex-1 truncate">{item.label}</span>
                            {selected && <Check className="size-3.5 shrink-0 text-foreground" />}
                          </button>
                        );
                      })}
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* 右栏：推理强度单选列（对齐 T3 Code ComposerEffortColumn） */}
            <div className="flex w-[8.5rem] shrink-0 flex-col border-l border-border/70 bg-muted/30 p-2 max-sm:w-full max-sm:border-l-0 max-sm:border-t">
              <div className="px-1.5 pb-1 pt-0.5 text-[11px] font-medium text-muted-foreground">
                推理强度
              </div>
              <div className="flex flex-1 flex-col gap-0.5 max-sm:flex-row max-sm:flex-wrap">
                {supportedEfforts.map((effort) => {
                  const selected = currentEffort === effort;
                  return (
                    <button
                      key={effort}
                      type="button"
                      disabled={!current || controlsDisabled}
                      onClick={() => selectEffort(effort)}
                      className={cn(
                        "flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45",
                        selected ? "bg-background font-medium text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <span>{effortLabels[effort]}</span>
                      {selected && <Check className="size-3 shrink-0" />}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* 底栏：权限模式分段切换 + 会话模式（对齐 T3 Code ComposerPickerFooter） */}
          {hasFooter && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/25 px-3 py-2">
              {onPermissionModeChange && permissionMode && (
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-medium text-muted-foreground">权限</span>
                  <div
                    role="radiogroup"
                    aria-label="权限模式"
                    className="flex rounded-lg bg-muted p-0.5 dark:bg-input/40"
                  >
                    {permissionOptions.map((item) => {
                      const Icon = item.icon;
                      const selected = permissionMode === item.mode;
                      return (
                        <button
                          key={item.mode}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          title={`${item.label} · ${item.description}`}
                          disabled={controlsDisabled}
                          onClick={() => void onPermissionModeChange(item.mode)}
                          className={cn(
                            "inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            selected
                              ? "bg-background font-medium text-foreground shadow-2xs dark:bg-input/75"
                              : "text-muted-foreground hover:text-foreground",
                            selected && item.mode === "full" && "text-warning-foreground",
                          )}
                        >
                          <Icon className="size-3" />
                          <span>{item.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {onAgentModeChange && (
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-medium text-muted-foreground">模式</span>
                  <div
                    role="radiogroup"
                    aria-label="会话模式"
                    className="flex rounded-lg bg-muted p-0.5 dark:bg-input/40"
                  >
                    {(
                      [
                        { id: "standard" as const, label: "标准" },
                        { id: "ultra" as const, label: "Ultra" },
                      ] as const
                    ).map((item) => {
                      const selected = agentMode === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          disabled={controlsDisabled}
                          onClick={() => void onAgentModeChange(item.id)}
                          className={cn(
                            "inline-flex h-6 items-center rounded-md px-2 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            selected
                              ? "bg-background font-medium text-foreground shadow-2xs dark:bg-input/75"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {item.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
