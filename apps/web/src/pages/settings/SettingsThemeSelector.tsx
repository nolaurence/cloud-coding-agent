import { Monitor, Moon, Sun } from "lucide-react";
import { cn } from "../../lib/utils";
import { THEME_OPTIONS, type ResolvedTheme, type ThemePreference } from "../../lib/theme";

interface WireframeColors {
  readonly canvas: string;
  readonly sidebar: string;
  readonly surface: string;
  readonly accentSurface: string;
  readonly messageSurface: string;
  readonly messageAction: string;
}

const LIGHT_WIREFRAME: WireframeColors = {
  canvas: "#ffffff",
  sidebar: "#f9fafb",
  surface: "#ffffff",
  accentSurface: "#ebeef2",
  messageSurface: "#edf3fe",
  messageAction: "#4176e6",
};

const DARK_WIREFRAME: WireframeColors = {
  canvas: "#151517",
  sidebar: "#1b1b1c",
  surface: "#232324",
  accentSurface: "#43454a",
  messageSurface: "#2c2c2e",
  messageAction: "#7aaaff",
};

function ThemeWireframePane({
  colors,
  clip,
}: {
  colors: WireframeColors;
  clip?: "left" | "right";
}) {
  const line = "rgb(127 127 127 / 0.25)";
  return (
    <span
      className="absolute inset-0"
      style={
        clip === undefined
          ? undefined
          : {
              clipPath:
                clip === "left"
                  ? "polygon(0 0, calc(50% - 1px) 0, calc(50% - 1px) 100%, 0 100%)"
                  : "polygon(calc(50% + 1px) 0, 100% 0, 100% 100%, calc(50% + 1px) 100%)",
            }
      }
    >
      <span className="absolute inset-0" style={{ backgroundColor: colors.canvas }} />
      <span
        className="absolute inset-y-0 left-0 w-[23%]"
        style={{ backgroundColor: colors.sidebar, boxShadow: `inset -1px 0 0 ${line}` }}
      />

      <span
        className="absolute top-[9%] left-[3.5%] h-[8%] w-[16%] rounded-sm"
        style={{ backgroundColor: colors.surface, boxShadow: `inset 0 0 0 1px ${line}` }}
      />
      <span
        className="absolute top-[23%] left-[3.5%] h-[7%] w-[16%] rounded-sm"
        style={{ backgroundColor: colors.accentSurface }}
      />
      <span
        className="absolute top-[33%] left-[3.5%] h-[7%] w-[16%] rounded-sm"
        style={{ backgroundColor: colors.messageSurface, opacity: 0.75 }}
      />
      <span
        className="absolute top-[43%] left-[3.5%] h-[7%] w-[16%] rounded-sm"
        style={{ backgroundColor: colors.messageSurface, opacity: 0.5 }}
      />

      <span
        className="absolute top-[12%] right-[28%] h-[10%] w-[26%] rounded-md"
        style={{ backgroundColor: colors.messageSurface }}
      />
      <span
        className="absolute top-[29%] left-[28%] h-[5.5%] w-[34%] rounded-xs"
        style={{ backgroundColor: line }}
      />
      <span
        className="absolute top-[39%] left-[28%] h-[5.5%] w-[26%] rounded-xs"
        style={{ backgroundColor: line }}
      />

      <span
        className="absolute right-[6%] bottom-[9%] left-[27%] flex h-[16%] items-center justify-between rounded-md px-1.5"
        style={{
          backgroundColor: colors.surface,
          boxShadow: `inset 0 0 0 1px ${line}`,
        }}
      >
        <span
          className="block h-[26%] w-[34%] rounded-full"
          style={{ backgroundColor: line, opacity: 0.7 }}
        />
        <span
          className="block aspect-square h-[58%] rounded-full"
          style={{ backgroundColor: colors.messageAction }}
        />
      </span>

      <span
        className="absolute top-[9%] right-[5.5%] h-[46%] w-[20%] rounded-md"
        style={{
          backgroundColor: colors.surface,
          boxShadow: `inset 0 0 0 1px ${line}, 0 2px 5px rgb(0 0 0 / 0.12)`,
        }}
      >
        {[0, 1, 2].map((row) => (
          <span
            key={row}
            className="absolute right-[12%] left-[12%] flex items-center gap-1"
            style={{ top: `${12 + row * 29}%`, height: "20%" }}
          >
            <span
              className="block aspect-square h-[28%] rounded-full"
              style={{
                backgroundColor:
                  row === 0 ? "#34d399" : row === 1 ? colors.messageAction : "#fbbf24",
                opacity: 0.65,
              }}
            />
            <span className="block h-[30%] w-[52%] rounded-xs" style={{ backgroundColor: line }} />
          </span>
        ))}
      </span>
    </span>
  );
}

function ThemeWireframePreview({ mode }: { mode: ThemePreference }) {
  return (
    <span
      aria-hidden="true"
      className="relative block h-20 w-full overflow-hidden rounded-lg border border-border/60 sm:h-28"
    >
      {mode === "system" ? (
        <>
          <ThemeWireframePane colors={LIGHT_WIREFRAME} clip="left" />
          <ThemeWireframePane colors={DARK_WIREFRAME} clip="right" />
        </>
      ) : (
        <ThemeWireframePane colors={mode === "dark" ? DARK_WIREFRAME : LIGHT_WIREFRAME} />
      )}
    </span>
  );
}

const MODE_ICONS: Record<ThemePreference, typeof Monitor> = {
  system: Monitor,
  light: Sun,
  dark: Moon,
};

export function SettingsThemeSelector({
  theme,
  resolvedTheme,
  onSelect,
}: {
  theme: ThemePreference;
  resolvedTheme: ResolvedTheme;
  onSelect: (next: ThemePreference) => void;
}) {
  return (
    <div role="group" aria-label="界面主题" className="grid w-full grid-cols-3 gap-2.5 sm:gap-3">
      {THEME_OPTIONS.map((option) => {
        const isActive = theme === option.value;
        const Icon = MODE_ICONS[option.value];
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={isActive}
            aria-label={
              option.value === "system"
                ? `跟随系统（当前显示：${resolvedTheme === "dark" ? "深色" : "浅色"}）`
                : `使用${option.label}主题`
            }
            onClick={() => onSelect(option.value)}
            className={cn(
              "flex cursor-pointer flex-col items-stretch gap-2 rounded-xl border p-2 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
              isActive
                ? "border-transparent bg-accent/40 ring-2 ring-inset ring-ring"
                : "border-border/75 bg-card/70 hover:bg-accent/20 dark:border-border/70 dark:bg-card/45 dark:hover:bg-accent/25",
            )}
          >
            <ThemeWireframePreview mode={option.value} />
            <span
              className={cn(
                "flex items-center justify-center gap-1.5 text-xs font-medium",
                isActive ? "text-foreground" : "text-muted-foreground",
              )}
            >
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{option.label}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
