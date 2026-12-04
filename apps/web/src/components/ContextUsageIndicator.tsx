import { Popover } from "radix-ui";
import type { ContextUsage } from "@cca/protocol";
import { ContextBreakdownPanel } from "./ContextBreakdownPanel";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

const CONTEXT_RING_RADIUS = 7;
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS;
const tokenFormatter = new Intl.NumberFormat("zh-CN");
const compactTokenFormatter = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 0,
});

function ContextRing({ ratio }: { ratio: number }) {
  return (
    <svg className="h-4 w-4" viewBox="0 0 20 20" aria-hidden="true">
      <circle
        cx="10"
        cy="10"
        r={CONTEXT_RING_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        className="text-border"
      />
      {ratio > 0 && (
        <circle
          cx="10"
          cy="10"
          r={CONTEXT_RING_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth="3"
          strokeLinecap="round"
          strokeDasharray={CONTEXT_RING_CIRCUMFERENCE}
          strokeDashoffset={CONTEXT_RING_CIRCUMFERENCE * (1 - ratio)}
          transform="rotate(-90 10 10)"
          className="text-foreground/75 transition-[stroke-dashoffset]"
        />
      )}
    </svg>
  );
}

export function ContextUsageIndicator({
  usage,
  interactive,
}: {
  usage: ContextUsage | null;
  interactive: boolean;
}) {
  const usedTokens = usage ? Math.max(0, usage.usedTokens) : 0;
  const maxTokens = usage && usage.maxTokens > 0 ? usage.maxTokens : 0;
  const ratio = maxTokens > 0 ? Math.min(usedTokens / maxTokens, 1) : 0;
  const roundedPercentage = Math.round(ratio * 100);
  const percentage = ratio > 0 && ratio < 0.01 ? "<1" : String(roundedPercentage);
  const remainingPercentage = Math.max(0, 100 - roundedPercentage);
  const label = usage
    ? `上下文已使用 ${tokenFormatter.format(usedTokens)} / ${tokenFormatter.format(maxTokens)} 个 token（${percentage}%）`
    : "上下文用量暂不可用";

  if (interactive && usage) {
    return (
      <Popover.Root>
        <Popover.Trigger asChild>
          <button
            type="button"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={`${label}，查看上下文明细`}
            aria-haspopup="dialog"
            title={label}
          >
            <ContextRing ratio={ratio} />
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            side="top"
            align="end"
            sideOffset={8}
            collisionPadding={12}
            className="z-50 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-lg"
            aria-label="上下文明细"
          >
            <ContextBreakdownPanel usage={usage} />
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className="flex h-7 w-7 shrink-0 cursor-default items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          role="img"
          aria-label={label}
          tabIndex={0}
        >
          <ContextRing ratio={ratio} />
        </span>
      </TooltipTrigger>
      <TooltipContent
        side="top"
        sideOffset={8}
        showArrow={false}
        className="max-w-none flex-col items-stretch gap-0.5 rounded-xl border border-border bg-popover px-3 py-2 text-popover-foreground shadow-sm"
      >
        <div className="text-center text-xs font-medium text-muted-foreground">
          上下文窗口：
        </div>
        {usage ? (
          <>
            <div className="whitespace-nowrap text-sm leading-5">
              {percentage}% 已用（剩余 {remainingPercentage}%）
            </div>
            <div className="whitespace-nowrap text-sm leading-5">
              已用 {compactTokenFormatter.format(usedTokens).toLowerCase()} 标记，共 {compactTokenFormatter.format(maxTokens).toLowerCase()}
            </div>
          </>
        ) : (
          <div className="whitespace-nowrap text-sm leading-5 text-muted-foreground">用量暂不可用</div>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
