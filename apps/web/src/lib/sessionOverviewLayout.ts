export const INLINE_OVERVIEW_INSET = 16;

/** 与 index.css 中的 `--chat-content-max-width: 46rem` 对齐（16px 基准下为 736px）。 */
const CHAT_CONTENT_MAX_WIDTH = 736;

export function inlineOverviewWidth(conversationWidth: number): number | null {
  if (!Number.isFinite(conversationWidth) || conversationWidth <= 0) return null;
  const contentWidth = Math.min(conversationWidth, CHAT_CONTENT_MAX_WIDTH);
  const gutter = (conversationWidth - contentWidth) / 2;
  const width = Math.min(300, Math.floor(gutter - INLINE_OVERVIEW_INSET - 16));
  return width >= 260 ? width : null;
}

/** 切回内联概览后清理面板中残留的 overview 标签，避免再次展开空面板时幽灵标签复现并触发自动收起。 */
export function pruneOverviewTabs<T extends { id: string }>(
  tabs: readonly T[],
  overviewInTab: boolean,
): readonly T[] {
  if (overviewInTab || !tabs.some((tab) => tab.id === "overview")) return tabs;
  return tabs.filter((tab) => tab.id !== "overview");
}

/** 仅当右侧面板只打开了单独的 overview 标签且当前宽度支持内联展示时，才自动提升为内联概览并收起面板。 */
export function shouldPromoteOverviewToInline({
  inlineOverviewAvailable,
  panelOpen,
  activePanelTab,
  panelTabCount,
}: {
  inlineOverviewAvailable: boolean;
  panelOpen: boolean;
  activePanelTab: string | null;
  panelTabCount: number;
}): boolean {
  return inlineOverviewAvailable && panelOpen && activePanelTab === "overview" && panelTabCount === 1;
}
