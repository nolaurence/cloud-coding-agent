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
