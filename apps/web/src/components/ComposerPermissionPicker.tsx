import { useState } from "react";
import { AlertCircle, Hand, ShieldCheck } from "lucide-react";
import { Popover } from "radix-ui";
import type { AgentRuntime, PermissionMode } from "@cca/protocol";
import { cn } from "../lib/utils";
import "./composer.css";

const options: Array<{
  mode: PermissionMode;
  label: string;
  description: string;
  icon: typeof Hand;
}> = [
  {
    mode: "request",
    label: "请求批准",
    description: "编辑工作区外文件或执行关键操作时始终询问",
    icon: Hand,
  },
  {
    mode: "auto",
    label: "帮我批准",
    description: "常规操作自动放行，仅对高风险操作请求确认",
    icon: ShieldCheck,
  },
  {
    mode: "full",
    label: "完全访问",
    description: "不受限制地执行命令与读写文件，无需逐项确认",
    icon: AlertCircle,
  },
];

/** 对齐 t3code-chinese ComposerFooterModeControls + ComposerPermissionsSection：横向三段图标切换与实时说明预览。 */
export function ComposerPermissionPicker({
  value,
  onChange,
  runtime = "codex",
  disabled = false,
  updating = false,
}: {
  value: PermissionMode;
  onChange: (mode: PermissionMode) => void | Promise<void>;
  runtime?: AgentRuntime;
  disabled?: boolean;
  updating?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [previewMode, setPreviewMode] = useState<PermissionMode | null>(null);
  const controlsDisabled = disabled || updating;
  const current = options.find((option) => option.mode === value) ?? options[2]!;
  const shown = options.find((option) => option.mode === (previewMode ?? value)) ?? current;
  const TriggerIcon = current.icon;
  const runtimeLabel = runtime === "dsh" ? "DSH" : "Codex";

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next && !controlsDisabled);
        if (!next) setPreviewMode(null);
      }}
    >
      <Popover.Trigger asChild>
        <button
          type="button"
          className={cn(
            "composer-model-trigger shrink-0",
            current.mode === "full" && "text-warning-foreground",
          )}
          aria-label={`权限模式：${current.label}`}
          title={`权限模式：${current.label} · ${current.description}`}
          disabled={controlsDisabled}
        >
          <TriggerIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="composer-model-name">{current.label}</span>
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="composer-popover w-72 max-w-[calc(100vw-24px)] p-2.5"
          side="top"
          align="end"
          sideOffset={10}
          collisionPadding={12}
          aria-label="权限模式"
        >
          <div className="grid gap-2">
            <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
              <span>权限模式</span>
              <span className="text-[11px] opacity-80">{runtimeLabel}</span>
            </div>

            <div
              role="radiogroup"
              aria-label="权限模式"
              className="flex rounded-lg bg-muted p-0.5 dark:bg-input/40"
            >
              {options.map((option) => {
                const selected = option.mode === value;
                const Icon = option.icon;
                return (
                  <button
                    key={option.mode}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={option.label}
                    disabled={controlsDisabled}
                    onPointerEnter={() => setPreviewMode(option.mode)}
                    onPointerLeave={() => setPreviewMode(null)}
                    onFocus={() => setPreviewMode(option.mode)}
                    onBlur={() => setPreviewMode(null)}
                    onClick={() => {
                      setOpen(false);
                      setPreviewMode(null);
                      void onChange(option.mode);
                    }}
                    className={cn(
                      "flex h-7 flex-1 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40",
                      selected
                        ? "bg-background text-foreground shadow-xs dark:bg-input/75"
                        : "hover:bg-accent/70 hover:text-foreground",
                      selected && option.mode === "full" && "text-warning-foreground",
                    )}
                  >
                    <Icon aria-hidden="true" className="size-3.5" />
                  </button>
                );
              })}
            </div>

            <div className="grid gap-0.5">
              <span
                className={cn(
                  "text-sm font-medium",
                  shown.mode === value ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {shown.label}
              </span>
              <span className="min-h-8 text-xs leading-4 text-muted-foreground">
                {shown.description}
              </span>
            </div>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
