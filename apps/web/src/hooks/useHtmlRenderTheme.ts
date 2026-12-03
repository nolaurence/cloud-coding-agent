import { useMemo } from "react";
import {
  HTML_RENDER_DEFAULT_DARK_THEME,
  HTML_RENDER_DEFAULT_LIGHT_THEME,
  type HtmlRenderTheme,
} from "@cca/protocol";
import { useTheme } from "../lib/theme";

const CSS_VAR_MAP: ReadonlyArray<readonly [target: string, source: string]> = [
  ["--background", "--background"],
  ["--foreground", "--foreground"],
  ["--card", "--card"],
  ["--card-foreground", "--card-foreground"],
  ["--popover", "--popover"],
  ["--popover-foreground", "--popover-foreground"],
  ["--primary", "--primary"],
  ["--primary-foreground", "--primary-foreground"],
  ["--secondary", "--secondary"],
  ["--secondary-foreground", "--secondary-foreground"],
  ["--muted", "--muted"],
  ["--muted-foreground", "--muted-foreground"],
  ["--border", "--border"],
  ["--input", "--input"],
  ["--ring", "--ring"],
  ["--destructive", "--destructive"],
  ["--code-background", "--ds-code-bg"],
  ["--radius", "--radius"],
  ["--font-sans", "--ds-font-sans"],
  ["--font-mono", "--ds-font-mono"],
];

export function useHtmlRenderTheme(): HtmlRenderTheme {
  const { resolvedTheme } = useTheme();
  return useMemo(() => {
    const base =
      resolvedTheme === "light" ? HTML_RENDER_DEFAULT_LIGHT_THEME : HTML_RENDER_DEFAULT_DARK_THEME;
    if (typeof window === "undefined" || typeof document === "undefined") {
      return base;
    }
    const computed = window.getComputedStyle(document.documentElement);
    const variables: Record<string, string> = { ...base.variables };
    for (const [target, source] of CSS_VAR_MAP) {
      const value = computed.getPropertyValue(source).trim();
      if (value) variables[target] = value;
    }
    return {
      appearance: resolvedTheme,
      variables,
    };
  }, [resolvedTheme]);
}
