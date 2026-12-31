import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  type ComponentProps,
  type ReactNode,
} from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "../../lib/utils";
import { formatDayAwareTimestamp, formatFullTimestampTooltip } from "./MessageContext";

const GroupedRowsContext = createContext(false);

/** 对齐 t3code-chinese WorkLogBlock：每类工作日志块精确管理自己的底部间距。 */
export function WorkLogBlock({
  layout = "standalone",
  continues = false,
  className,
  children,
}: {
  layout?: "standalone" | "group-header" | "group-content";
  continues?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        continues || layout === "group-header"
          ? "pb-0"
          : layout === "group-content"
            ? "pb-1"
            : "pb-2",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** 对齐 t3code-chinese WorkLogList：工作组展开后的缩进列表容器。 */
export function WorkLogList({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <GroupedRowsContext.Provider value={true}>
      <div className={cn("flex min-w-0 flex-col ps-4", className)}>{children}</div>
    </GroupedRowsContext.Provider>
  );
}

type RowContent = {
  icon?: ReactNode;
  label: ReactNode;
  beside?: ReactNode;
  trailing?: ReactNode;
  wrapLabel?: boolean;
};

const focusRingClassName =
  "rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";

type LineProps = Omit<ComponentProps<"div">, "className" | "style" | "children">;

function WorkLogLine({
  icon,
  label,
  beside,
  trailing,
  wrapLabel,
  ...lineProps
}: RowContent & LineProps) {
  const toggleRing = lineProps.role === "button" && focusRingClassName;
  return (
    <div
      {...(beside ? {} : lineProps)}
      className={cn(
        "flex min-h-6 min-w-0 gap-1.5 text-sm leading-relaxed select-none [&_*]:select-none",
        wrapLabel ? "items-start" : "items-center",
        !beside && toggleRing,
      )}
    >
      <div
        {...(beside ? lineProps : {})}
        className={cn("flex min-w-0 items-baseline gap-1.5", beside ? toggleRing : "flex-1")}
      >
        {icon ? (
          <span className="relative min-w-6 shrink-0 leading-0">
            <span className="inline-block h-6 min-w-6 overflow-hidden align-[calc(0.5cap_-_0.75rem)]">
              <span className="flex size-full items-center justify-center">{icon}</span>
            </span>
          </span>
        ) : null}
        <div
          className={cn(
            "min-w-0 flex-1 text-secondary-label",
            wrapLabel ? "[overflow-wrap:anywhere]" : "truncate [&_*]:whitespace-nowrap",
          )}
        >
          {label}
        </div>
      </div>
      {beside ? (
        <div className="mr-auto flex max-w-1/2 shrink-0 flex-wrap items-baseline gap-x-1.5">
          {beside}
        </div>
      ) : null}
      {trailing}
    </div>
  );
}

function useRowClassName(interactive: boolean, focusable = interactive) {
  const grouped = useContext(GroupedRowsContext);
  return cn(
    "group/timeline-row relative w-full min-w-0 rounded-md px-0.5 text-left transition-colors",
    grouped ? "py-0" : "py-0.5",
    interactive && "cursor-pointer",
    focusable && focusRingClassName,
  );
}

/** 对齐 t3code-chinese WorkLogButton：整行可点击的工作日志按钮。 */
export function WorkLogButton({
  icon,
  label,
  trailing,
  wrapLabel = false,
  className,
  ...buttonProps
}: RowContent & Omit<ComponentProps<"button">, "style" | "children">) {
  const rowClassName = useRowClassName(true);
  return (
    <button {...buttonProps} type="button" className={cn(rowClassName, className)}>
      <WorkLogLine icon={icon} label={label} trailing={trailing} wrapLabel={wrapLabel} />
    </button>
  );
}

type RowProps = Omit<ComponentProps<"div">, "style"> & {
  toggle?: LineProps;
};

/**
 * 对齐 t3code-chinese WorkLogRow：
 * 可展开详情使用 div 外壳，仅把交互挂在行头，避免遮挡详情区文字选择。
 */
export function WorkLogRow({
  icon,
  label,
  beside,
  trailing,
  wrapLabel = false,
  toggle,
  className,
  children,
  ...rowProps
}: RowContent & RowProps) {
  const rowClassName = useRowClassName(rowProps.onClick !== undefined, false);
  const detailsId = useId();
  return (
    <div {...rowProps} className={cn(rowClassName, className)}>
      <WorkLogLine
        aria-controls={toggle ? detailsId : undefined}
        {...toggle}
        icon={icon}
        label={label}
        beside={beside}
        trailing={trailing}
        wrapLabel={wrapLabel}
      />
      {toggle ? <div id={detailsId}>{children}</div> : children}
    </div>
  );
}

const LIVE_EDGE_PX = 4;

/** 对齐 t3code-chinese WorkLogDetails：工作日志展开区容器。 */
export function WorkLogDetails({
  children,
  kind = "text",
  followLive = false,
}: {
  children: ReactNode;
  kind?: "text" | "panel" | "compact-panel" | "media";
  followLive?: boolean;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const atLiveEdgeRef = useRef(true);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (followLive && atLiveEdgeRef.current && scroller) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  });

  return (
    <div
      ref={scrollerRef}
      onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        atLiveEdgeRef.current = scrollHeight - scrollTop - clientHeight <= LIVE_EDGE_PX;
      }}
      className={cn(
        "cursor-auto",
        kind === "text"
          ? "ms-7 flex max-h-96 flex-col gap-3 overflow-auto px-0.5 py-1 select-text"
          : kind === "panel"
            ? "ms-1 mt-0.5 mb-1.5 pb-2"
            : kind === "compact-panel"
              ? "ms-1 my-0.5"
              : "ms-1 mt-1",
      )}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  );
}

/** 对齐 t3code-chinese TimelineRowTimestamp：行尾 hover 浮现的时间戳。 */
export function TimelineRowTimestamp({
  at,
  className,
  alwaysVisible = false,
}: {
  at?: number | null;
  className?: string;
  alwaysVisible?: boolean;
}) {
  if (!at || !Number.isFinite(at)) return null;
  const label = formatDayAwareTimestamp(at);
  if (!label) return null;
  const title = formatFullTimestampTooltip(at);
  return (
    <time
      dateTime={new Date(at).toISOString()}
      title={title}
      className={cn(
        "pointer-events-none absolute me-1 shrink-0 whitespace-nowrap rounded-md text-xs tabular-nums text-muted-foreground opacity-0 transition-opacity group-hover/timeline-row:pointer-events-auto group-hover/timeline-row:static group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:pointer-events-auto group-focus-within/timeline-row:static group-focus-within/timeline-row:opacity-100",
        alwaysVisible && "pointer-events-auto static opacity-100",
        className,
      )}
    >
      {label}
    </time>
  );
}

/** 对齐 t3code-chinese ActivityShimmerOverlay：双层 mask 光晕扫过动效。 */
export function ActivityShimmerOverlay({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className="live-activity-focus pointer-events-none absolute inset-y-0 select-none"
    >
      <span className="live-activity-focus-counter block">
        <span className={cn("live-activity-focus-aligned block text-foreground", className)}>
          {children}
        </span>
      </span>
    </span>
  );
}

/** 对齐 t3code-chinese TimelineSystemDivider：左对齐图标 + 文案的系统分割行。 */
export function TimelineSystemDivider({
  label,
  detail,
  tone = "neutral",
  icon: Icon,
}: {
  label: string;
  detail?: ReactNode;
  tone?: "neutral" | "danger";
  icon?: LucideIcon;
}) {
  const danger = tone === "danger";
  const iconNode = (
    <span
      className={cn(
        "flex size-4 items-center justify-center",
        danger ? "text-destructive" : "text-icon-muted",
      )}
    >
      {Icon ? <Icon aria-hidden="true" className="block size-4 shrink-0 stroke-[1.8]" /> : null}
    </span>
  );

  return (
    <div className="py-1">
      <WorkLogRow
        icon={iconNode}
        wrapLabel
        label={
          <span
            className={cn(
              "flex min-w-0 flex-wrap items-baseline gap-1.5",
              danger && "text-destructive",
            )}
          >
            <span className="max-w-full shrink-0">{label}</span>
            {detail ? <span className="min-w-0 truncate opacity-70">{detail}</span> : null}
          </span>
        }
      />
    </div>
  );
}
