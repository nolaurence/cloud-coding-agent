import { useState, type ReactNode } from "react";
import { ArrowUp, ChevronDown, Paperclip, X } from "lucide-react";
import type { QueuedTurnItem } from "@cca/protocol";
import {
  flattenCitationText,
  type AssistantCitationData,
} from "../../lib/assistantCitations";
import { cn } from "../../lib/utils";

export type ComposerBannerVariant = "default" | "warning" | "error";

const bannerVariantClasses: Record<ComposerBannerVariant, string> = {
  default:
    "border-black/8 dark:border-white/7 bg-card/85 dark:bg-surface-raised/85",
  warning:
    "border-warning/30 bg-[color-mix(in_srgb,var(--warning)_8%,var(--card))] dark:bg-[color-mix(in_srgb,var(--warning)_10%,var(--surface-raised))]",
  error:
    "border-destructive/35 bg-[color-mix(in_srgb,var(--error)_8%,var(--card))] dark:bg-[color-mix(in_srgb,var(--error)_12%,var(--surface-raised))]",
};

/**
 * 对齐 t3code-chinese ComposerBanner.Attachment + ComposerBanner.Root：
 * 略窄于主卡片居中停靠在输入框上方，底部无缝贴合塞入主卡片圆角下沿。
 */
export function ComposerBannerAttachment({
  variant = "default",
  className,
  children,
}: {
  variant?: ComposerBannerVariant;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      data-slot="composer-banner-attachment"
      className={cn(
        "relative z-0 mx-auto -mb-[calc(1rem+1px)] w-[calc(100%-2.75rem)]",
        className,
      )}
    >
      <div
        data-composer-banner-surface="attached"
        className={cn(
          "rounded-t-2xl border border-b-0 px-3 pt-2 pb-[calc(1rem+0.5rem)] text-xs backdrop-blur-md shadow-[var(--shadow-composer)] dark:shadow-none",
          bannerVariantClasses[variant],
        )}
      >
        {children}
      </div>
    </div>
  );
}

const QUEUE_VISIBLE_ROWS = 3;

/**
 * 对齐 t3code-chinese QueuedRunsControl：
 * 待发送队列呈现为右对齐虚线边框气泡，操作行紧跟在气泡正下方。
 */
export function QueuedRunsStrip({
  items,
  running,
  steering,
  onSendNow,
  onRemove,
}: {
  items: readonly QueuedTurnItem[];
  running: boolean;
  steering: boolean;
  onSendNow?: (itemId: string) => void;
  onRemove?: (itemId: string) => void;
}) {
  const [showAll, setShowAll] = useState(false);

  if (items.length === 0) return null;

  const collapsible = items.length > QUEUE_VISIBLE_ROWS;
  const visibleItems = collapsible && !showAll ? items.slice(0, QUEUE_VISIBLE_ROWS - 1) : items;

  return (
    <section
      aria-label={`共 ${items.length} 条待发送消息`}
      data-thread-queue="true"
      className="relative mb-2.5 flex w-full flex-col gap-2"
    >
      <ol className="flex flex-col items-end gap-2.5">
        {visibleItems.map((item, index) => {
          const attachmentCount = item.attachments?.length ?? 0;
          const previewText = item.text.trim();
          return (
            <li
              key={item.id}
              aria-label={`排队消息 ${index + 1} / ${items.length}`}
              className="group/queued flex w-full flex-col items-end gap-1"
            >
              <div className="flex min-w-0 max-w-[82%] flex-col gap-1.5 rounded-2xl border border-dashed border-muted-foreground/40 bg-background/60 px-3 py-2 text-sm text-muted-foreground backdrop-blur-sm">
                {previewText ? (
                  <p className="line-clamp-3 whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {previewText}
                  </p>
                ) : null}
                {attachmentCount > 0 ? (
                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground/90">
                    <Paperclip className="size-3" aria-hidden="true" />
                    <span>{attachmentCount} 个附件</span>
                  </span>
                ) : null}
              </div>

              <div className="flex items-center gap-1 pe-1 text-xs text-muted-foreground">
                <span className="me-1 text-[11px] text-muted-foreground/80">排队中</span>
                {onSendNow && (
                  <button
                    type="button"
                    disabled={steering}
                    title={running ? "立刻插话发送该条" : "立即发送该条"}
                    onClick={() => onSendNow(item.id)}
                    className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
                  >
                    <ArrowUp className="size-3" aria-hidden="true" />
                    <span>{running ? "立即插话" : "立即发送"}</span>
                  </button>
                )}
                {onRemove && (
                  <button
                    type="button"
                    title="移出队列"
                    aria-label="移出队列"
                    onClick={() => onRemove(item.id)}
                    className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      {collapsible && (
        <div className="self-end pe-1">
          <button
            type="button"
            aria-expanded={showAll}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => setShowAll((value) => !value)}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <span>{showAll ? "收起排队列表" : `显示全部 ${items.length} 条排队消息`}</span>
            <ChevronDown
              aria-hidden="true"
              className={cn(
                "size-3.5 transition-transform duration-150",
                showAll && "rotate-180",
              )}
            />
          </button>
        </div>
      )}
    </section>
  );
}

/** 直接对齐 t3code-chinese AssistantCitationChip.tsx 的原版引用卡片样式。 */
export const CITATION_CARD_CLASS_NAME =
  "block w-full min-w-0 rounded-lg bg-black/10 px-2.5 py-1.5 text-start text-sm leading-relaxed text-muted-foreground no-underline [overflow-wrap:anywhere] transition-colors hover:bg-black/14 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-black/35 dark:hover:bg-black/50";

export function CitationPreviewContent({ citation }: { citation: AssistantCitationData }) {
  const flatText = flattenCitationText(citation.text);
  const flatPrefix = flattenCitationText(citation.prefix);
  const flatSuffix = flattenCitationText(citation.suffix);
  const hasContext = Boolean(flatPrefix || flatSuffix);

  return (
    <span className="line-clamp-2">
      {hasContext ? (
        <>
          {flatPrefix ? `…${flatPrefix} ` : null}
          <mark className="rounded-sm bg-foreground/12 px-0.5 text-foreground">
            {flatText}
          </mark>
          {flatSuffix ? ` ${flatSuffix}…` : null}
        </>
      ) : (
        <mark className="rounded-sm bg-foreground/12 px-0.5 text-foreground">{flatText}</mark>
      )}
    </span>
  );
}

/** 对齐 t3code-chinese AssistantCitationEmbed：用户气泡内嵌高亮引用卡片，点击可跳回原助手回复。 */
export function AssistantCitationCard({
  citation,
  onClick,
}: {
  citation: AssistantCitationData;
  onClick?: () => void;
}) {
  if (onClick && citation.messageId) {
    return (
      <button
        type="button"
        data-thread-find-ignore=""
        aria-label={`跳转到原回复：${flattenCitationText(citation.text).slice(0, 60)}`}
        onClick={onClick}
        className={cn(CITATION_CARD_CLASS_NAME, "cursor-pointer")}
      >
        <CitationPreviewContent citation={citation} />
      </button>
    );
  }
  return (
    <div data-thread-find-ignore="" className={CITATION_CARD_CLASS_NAME}>
      <CitationPreviewContent citation={citation} />
    </div>
  );
}

/** 对齐 t3code-chinese 的输入框引用片段卡片条：划词引用时显示在输入区顶部，可一键取消。 */
export function ComposerCitationStrip({
  quotes,
  onRemove,
}: {
  quotes: readonly (AssistantCitationData & { readonly id: string })[];
  onRemove: (id: string) => void;
}) {
  if (quotes.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 px-3.5 pt-3">
      {quotes.map((quote) => (
        <div
          key={quote.id}
          className="flex items-start gap-2 rounded-lg bg-black/8 px-2.5 py-1.5 text-start text-sm leading-relaxed text-muted-foreground dark:bg-black/35"
        >
          <div className="min-w-0 flex-1">
            <CitationPreviewContent citation={quote} />
          </div>
          <button
            type="button"
            aria-label="移除引用"
            title="移除引用"
            onClick={() => onRemove(quote.id)}
            className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        </div>
      ))}
    </div>
  );
}
