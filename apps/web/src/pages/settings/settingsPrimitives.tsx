import {
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { useLocation } from "react-router-dom";
import { AlertCircle, CheckCircle2, ChevronRight, Info, TriangleAlert } from "lucide-react";
import { cn } from "../../lib/utils";

export function useSettingsTargetHighlight(target?: string | readonly string[]) {
  const location = useLocation();
  const ref = useRef<HTMLDivElement & HTMLElement>(null);
  const [highlighted, setHighlighted] = useState(false);
  const targetKey =
    typeof target === "string" ? target : (target?.join("\0") ?? "");

  useEffect(() => {
    if (!targetKey) return;
    const activeHash = location.hash.replace(/^#/, "");
    if (!activeHash || !targetKey.split("\0").includes(activeHash)) return;
    const el = ref.current;
    if (!el) return;

    const prefersReducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    let innerFrame = 0;
    const outerFrame = window.requestAnimationFrame(() => {
      innerFrame = window.requestAnimationFrame(() => {
        el.scrollIntoView({
          behavior: prefersReducedMotion ? "auto" : "smooth",
          block: "center",
        });
      });
    });

    setHighlighted(true);
    const timer = window.setTimeout(() => setHighlighted(false), 1400);
    return () => {
      window.cancelAnimationFrame(outerFrame);
      if (innerFrame) window.cancelAnimationFrame(innerFrame);
      window.clearTimeout(timer);
    };
  }, [targetKey, location.hash, location.key]);

  return { ref, highlighted };
}

export function SettingsSearchTarget({
  id,
  as = "div",
  className,
  children,
  ...props
}: ComponentPropsWithoutRef<"section"> & {
  id: string;
  as?: "div" | "section";
}) {
  const { ref, highlighted } = useSettingsTargetHighlight(id);
  const Tag = as;

  return (
    <Tag
      id={id}
      ref={ref}
      className={cn(
        highlighted &&
          "rounded-2xl ring-2 ring-ring/60 ring-offset-4 ring-offset-background transition-shadow",
        className,
      )}
      {...props}
    >
      {children}
    </Tag>
  );
}

export function SettingsPageContainer({
  children,
  className,
  embedded = false,
  ...props
}: ComponentPropsWithoutRef<"div"> & {
  /** 独立页（如 /skills）外层已有滚动与宽度容器时使用，避免双重留白。 */
  embedded?: boolean;
}) {
  return (
    <div
      data-slot="settings-page-container"
      className={cn(
        embedded
          ? "flex w-full flex-col gap-8 pb-6"
          : "mx-auto flex w-full max-w-4xl flex-col gap-8 px-4 pt-6 pb-[max(3rem,env(safe-area-inset-bottom))] sm:px-6",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

export function SettingsGroup({
  variant = "grouped",
  divided = true,
  className,
  ...props
}: ComponentPropsWithoutRef<"div"> & {
  variant?: "grouped" | "plain";
  divided?: boolean;
}) {
  return (
    <div
      data-slot="settings-group"
      className={cn(
        "relative overflow-visible text-foreground",
        variant === "grouped"
          ? "rounded-xl border border-border/80 bg-card shadow-[0_1px_2px_rgb(0_0_0/0.03)] dark:border-border/70 dark:bg-card/55 dark:shadow-none"
          : "space-y-2",
        variant === "grouped" &&
          divided &&
          "*:not-first:border-t *:not-first:border-border/60 dark:*:not-first:border-border/50 [&>[data-slot=settings-row]]:rounded-none [&>[data-slot=settings-row]:first-child]:rounded-t-xl [&>[data-slot=settings-row]:last-child]:rounded-b-xl",
        className,
      )}
      {...props}
    />
  );
}

export function SettingsSection({
  id,
  title,
  titleId,
  hideTitle = false,
  icon,
  titleAction,
  headerAction,
  description,
  variant = "grouped",
  divided = true,
  children,
  className,
  ...sectionProps
}: Omit<ComponentPropsWithoutRef<"section">, "title"> & {
  title: ReactNode;
  titleId?: string;
  hideTitle?: boolean;
  icon?: ReactNode;
  titleAction?: ReactNode;
  headerAction?: ReactNode;
  description?: ReactNode;
  variant?: "grouped" | "plain";
  divided?: boolean;
  children: ReactNode;
}) {
  const { ref, highlighted } = useSettingsTargetHighlight(id);

  return (
    <section
      id={id}
      ref={ref}
      aria-labelledby={titleId}
      className={cn(
        !hideTitle && "space-y-2.5",
        highlighted &&
          "rounded-2xl ring-2 ring-ring/60 ring-offset-4 ring-offset-background transition-shadow",
        className,
      )}
      {...sectionProps}
    >
      {hideTitle ? (
        <h2 id={titleId} className="sr-only">
          {title}
        </h2>
      ) : (
        <div className="flex min-h-7 flex-wrap items-start justify-between gap-x-4 gap-y-1.5 px-3 sm:px-4">
          <div className="flex min-w-0 items-center gap-2">
            <h2
              id={titleId}
              className="flex min-h-7 items-center gap-2 text-base font-semibold tracking-tight text-foreground"
            >
              {icon}
              <span>{title}</span>
            </h2>
            {titleAction}
          </div>
          {headerAction ? (
            <div className="flex min-h-7 items-center justify-end gap-2">{headerAction}</div>
          ) : null}
          {description ? (
            <p className="w-full max-w-3xl text-xs leading-relaxed text-muted-foreground">
              {description}
            </p>
          ) : null}
        </div>
      )}
      <SettingsGroup variant={variant} divided={divided}>
        {children}
      </SettingsGroup>
    </section>
  );
}

export function SettingsRow({
  id,
  leading,
  title,
  titleId,
  badge,
  description,
  status,
  control,
  children,
  hoverable = false,
  className,
  ...rowProps
}: Omit<ComponentPropsWithoutRef<"div">, "title"> & {
  leading?: ReactNode;
  title: ReactNode;
  titleId?: string;
  badge?: ReactNode;
  description?: ReactNode;
  status?: ReactNode;
  control?: ReactNode;
  hoverable?: boolean;
  children?: ReactNode;
}) {
  const { ref, highlighted } = useSettingsTargetHighlight(id);

  return (
    <div
      id={id}
      ref={ref}
      data-slot="settings-row"
      className={cn(
        "group/settings-row @container/settings-row rounded-xl px-3 transition-colors sm:px-4",
        children ? "pt-3 pb-3.5" : "py-3",
        hoverable && "hover:bg-muted/25",
        highlighted && "ring-2 ring-inset ring-ring/65",
        className,
      )}
      {...rowProps}
    >
      <div className="flex flex-col gap-3 @min-[32rem]/settings-row:grid @min-[32rem]/settings-row:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]/settings-row:items-center @min-[32rem]/settings-row:gap-8">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          {leading ? <div className="mt-0.5 shrink-0">{leading}</div> : null}
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex min-h-5 flex-wrap items-center gap-1.5">
              <div id={titleId} className="min-w-0 text-sm font-medium text-foreground">
                {title}
              </div>
              {badge}
            </div>
            {description ? (
              <div className="max-w-2xl text-pretty text-xs leading-normal text-muted-foreground">
                {description}
              </div>
            ) : null}
            {status ? (
              <div className="pt-0.5 text-xs text-muted-foreground">{status}</div>
            ) : null}
          </div>
        </div>
        {control ? (
          <div className="flex w-full min-w-0 shrink-0 items-center gap-2 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:justify-end">
            {control}
          </div>
        ) : null}
      </div>
      {children ? <div className="mt-3">{children}</div> : null}
    </div>
  );
}

export function SettingsAdvancedFold({
  label = "高级选项",
  summary,
  defaultOpen = false,
  targetIds = [],
  children,
}: {
  label?: ReactNode;
  summary?: ReactNode;
  defaultOpen?: boolean;
  targetIds?: readonly string[];
  children: ReactNode;
}) {
  const location = useLocation();
  const [open, setOpen] = useState(defaultOpen);
  const targetIdsKey = targetIds.join("\0");
  const { ref, highlighted } = useSettingsTargetHighlight(targetIds);

  useEffect(() => {
    if (!targetIdsKey) return;
    const hash = location.hash.replace(/^#/, "");
    if (hash && targetIdsKey.split("\0").includes(hash)) {
      setOpen(true);
    }
  }, [location.hash, location.key, targetIdsKey]);

  return (
    <div
      id={targetIds[0]}
      ref={ref}
      data-slot="settings-advanced-fold"
      className={cn(
        "group/advanced-fold",
        highlighted && "ring-2 ring-inset ring-ring/65",
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className={cn(
          "flex min-h-10 w-full items-center justify-between gap-3 px-3 text-left text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-muted/25 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4",
          open ? "rounded-none" : "group-last/advanced-fold:rounded-b-xl",
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
          <span className="shrink-0">{label}</span>
        </span>
        {summary ? (
          <span className="min-w-0 truncate text-right text-[11px] font-normal text-muted-foreground/80">
            {summary}
          </span>
        ) : null}
      </button>
      {open ? (
        <div className="border-t border-border/60 dark:border-border/50 *:not-first:border-t *:not-first:border-border/60 dark:*:not-first:border-border/50 [&>[data-slot=settings-row]]:rounded-none">
          {children}
        </div>
      ) : null}
    </div>
  );
}

export function SettingsFoldedSection({
  id,
  title,
  summary,
  control,
  defaultOpen = false,
  children,
}: {
  id?: string;
  title: ReactNode;
  summary?: ReactNode;
  control?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const { ref, highlighted } = useSettingsTargetHighlight(id);

  return (
    <section
      id={id}
      ref={ref}
      className={cn(
        "outline-none",
        highlighted &&
          "rounded-2xl ring-2 ring-ring/60 ring-offset-4 ring-offset-background transition-shadow",
      )}
    >
      <SettingsGroup divided={false}>
        <div className="flex flex-wrap items-center gap-x-4 px-3 sm:px-4">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((current) => !current)}
            className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronRight
              aria-hidden="true"
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
            <span className="shrink-0 text-sm font-medium text-foreground">{title}</span>
            {summary ? (
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {summary}
              </span>
            ) : null}
          </button>
          {control ? (
            <div className="ms-auto flex max-w-full items-center py-1.5">{control}</div>
          ) : null}
        </div>
        {open ? (
          <div className="border-t border-border/60 dark:border-border/50 *:not-first:border-t *:not-first:border-border/60 dark:*:not-first:border-border/50 [&>[data-slot=settings-row]]:rounded-none">
            {children}
          </div>
        ) : null}
      </SettingsGroup>
    </section>
  );
}

export type SettingsBadgeTone =
  | "neutral"
  | "outline"
  | "success"
  | "warning"
  | "error"
  | "info"
  | "primary";

const BADGE_TONE_CLASSES: Record<SettingsBadgeTone, string> = {
  neutral: "border-transparent bg-secondary text-secondary-foreground",
  outline: "border-border/80 bg-background/80 text-muted-foreground dark:bg-input/25",
  success: "border-transparent bg-success/12 text-success-foreground dark:bg-success/18",
  warning: "border-transparent bg-warning/14 text-warning-foreground dark:bg-warning/20",
  error: "border-transparent bg-error/12 text-error-foreground dark:bg-error/20",
  info: "border-transparent bg-info/12 text-info-foreground dark:bg-info/18",
  primary: "border-transparent bg-primary text-primary-foreground",
};

export function SettingsBadge({
  tone = "neutral",
  mono = false,
  className,
  children,
  ...props
}: ComponentPropsWithoutRef<"span"> & {
  tone?: SettingsBadgeTone;
  mono?: boolean;
}) {
  return (
    <span
      data-slot="settings-badge"
      className={cn(
        "inline-flex h-5 shrink-0 items-center justify-center gap-1 rounded-[5px] border px-1.5 text-[11px] font-medium leading-none whitespace-nowrap [&_svg]:size-3 [&_svg]:shrink-0",
        mono && "font-mono text-[10.5px] font-normal",
        BADGE_TONE_CLASSES[tone],
        className,
      )}
      {...props}
    >
      {children}
    </span>
  );
}

export type StatusDotTone = "success" | "warning" | "error" | "muted";

const STATUS_DOT_CLASSES: Record<StatusDotTone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  error: "bg-error",
  muted: "bg-muted-foreground/40",
};

export function SettingsStatusMark({
  icon,
  dot,
  pulse = false,
  className,
}: {
  icon: ReactNode;
  dot?: StatusDotTone;
  pulse?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "relative inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/40 text-foreground/85 [&_svg]:size-4",
        className,
      )}
    >
      {icon}
      {dot ? (
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute -top-0.5 -left-0.5 size-2.5 rounded-full ring-2 ring-card",
            STATUS_DOT_CLASSES[dot],
            pulse && "animate-pulse",
          )}
        />
      ) : null}
    </span>
  );
}

export function SettingsNotice({
  tone = "info",
  action,
  role,
  className,
  children,
}: {
  tone?: "error" | "warning" | "success" | "info";
  action?: ReactNode;
  role?: "alert" | "status";
  className?: string;
  children: ReactNode;
}) {
  const toneClass =
    tone === "error"
      ? "border-error/25 bg-error-surface text-error-foreground"
      : tone === "warning"
        ? "border-warning/30 bg-warning-surface text-warning-foreground"
        : tone === "success"
          ? "border-success/25 bg-success/10 text-success-foreground dark:bg-success/15"
          : "border-border/80 bg-muted/40 text-muted-foreground";

  const Icon =
    tone === "error"
      ? AlertCircle
      : tone === "warning"
        ? TriangleAlert
        : tone === "success"
          ? CheckCircle2
          : Info;

  return (
    <div
      role={role ?? (tone === "error" ? "alert" : "status")}
      className={cn(
        "flex items-start justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed",
        toneClass,
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-2">
        <Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1">{children}</div>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

/** 复刻 T3 Code `PageEmptyState` + `EmptyMedia variant="icon"` 扇形叠卡图标空状态。 */
export function SettingsEmptyState({
  icon,
  title,
  description,
  children,
  className,
}: {
  icon: ReactNode;
  title: ReactNode;
  description: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const iconBoxClass =
    "relative flex size-9 shrink-0 items-center justify-center rounded-md border border-border/80 bg-card text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.05)] [&_svg]:size-4.5 [&_svg]:text-foreground/80";

  return (
    <div
      className={cn(
        "mx-auto flex w-full max-w-lg flex-col items-center gap-6 px-4 py-12 text-center",
        className,
      )}
    >
      <div className="relative" aria-hidden="true">
        <div
          className={cn(
            iconBoxClass,
            "pointer-events-none absolute bottom-px origin-bottom-left -translate-x-0.5 -rotate-10 scale-85 opacity-75 shadow-none",
          )}
        />
        <div
          className={cn(
            iconBoxClass,
            "pointer-events-none absolute bottom-px origin-bottom-right translate-x-0.5 rotate-10 scale-85 opacity-75 shadow-none",
          )}
        />
        <div className={iconBoxClass}>{icon}</div>
      </div>
      <div className="flex max-w-md flex-col gap-1.5">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        <p className="text-balance text-xs leading-relaxed text-muted-foreground">{description}</p>
      </div>
      {children}
    </div>
  );
}

export function SettingsEmptyTiles({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("grid w-full max-w-md gap-3 text-left sm:auto-cols-fr sm:grid-flow-col", className)}>
      {children}
    </div>
  );
}

export function SettingsEmptyTile({
  icon,
  title,
  description,
}: {
  icon: ReactNode;
  title: ReactNode;
  description: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-xl border border-border/70 bg-card/60 p-3 shadow-[0_1px_2px_rgb(0_0_0/0.02)] dark:bg-card/45 dark:shadow-none">
      <span className="flex items-center gap-2 text-xs font-medium text-foreground [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground">
        {icon}
        <span>{title}</span>
      </span>
      <span className="text-xs leading-normal text-muted-foreground">{description}</span>
    </div>
  );
}

export function SettingsDialogFooter({
  status,
  children,
  className,
}: {
  status?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "mt-1 flex flex-col gap-3 border-t border-border/60 pt-3.5 sm:flex-row sm:items-center sm:justify-between",
        className,
      )}
    >
      <div className="min-w-0 flex-1 text-xs" aria-live="polite">
        {status}
      </div>
      <div className="flex shrink-0 flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end">
        {children}
      </div>
    </div>
  );
}
