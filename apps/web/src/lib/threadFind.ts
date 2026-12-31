import { deriveTurnContent, type ChatTimelineBlock } from "./chatTimeline";

export interface ThreadFindMatch {
  readonly id: string;
  /** 目标行在 TimelineRow[] 中的 id，用于滚动与 DOM 高亮。 */
  readonly rowId: string;
  /** 命中的回合 id，用于自动展开折叠回合。 */
  readonly turnId?: string;
  /** 若命中折叠的工作组内部，则记录 groupId 以便自动展开该工具组。 */
  readonly groupId?: string;
  /** 同一行内第几次匹配（0-indexed），用于 CSS Custom Highlight 精确定位。 */
  readonly occurrenceInRow: number;
}

function countOccurrences(haystack: string, needleLower: string): number {
  if (!haystack || !needleLower) return 0;
  const lower = haystack.toLowerCase();
  let count = 0;
  let offset = 0;
  while (offset <= lower.length - needleLower.length) {
    const found = lower.indexOf(needleLower, offset);
    if (found < 0) break;
    count += 1;
    offset = found + needleLower.length;
  }
  return count;
}

/**
 * 扫描当前会话的所有文本块（包含折叠中的过程条目），生成顺序匹配列表。
 * 与 T3 Code 行为对齐：跳到折叠区内的匹配项时自动展开对应回合或工作组。
 */
export function findMatchesInTimeline(
  blocks: readonly ChatTimelineBlock[],
  query: string,
  liveText?: string,
  activeTurnId?: string | null,
): ThreadFindMatch[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];

  const matches: ThreadFindMatch[] = [];
  const pushMatches = (
    rowId: string,
    text: string,
    meta?: { turnId?: string; groupId?: string },
  ) => {
    const count = countOccurrences(text, normalized);
    for (let occurrence = 0; occurrence < count; occurrence += 1) {
      matches.push({
        id: `${rowId}#${occurrence}`,
        rowId,
        turnId: meta?.turnId,
        groupId: meta?.groupId,
        occurrenceInRow: occurrence,
      });
    }
  };

  for (const block of blocks) {
    if (block.kind === "system") {
      pushMatches(block.id, block.message.text);
      continue;
    }

    const turnId = block.turnId;
    const content = deriveTurnContent(block.entries, false);
    for (const item of content) {
      if (item.kind === "message") {
        pushMatches(item.id, item.message.text, { turnId });
        continue;
      }
      if (item.kind === "process") {
        const groupId = `${turnId}:${item.id}`;
        const entriesRowId = `process-entries:${groupId}`;
        let occurrence = 0;
        for (const entry of item.entries) {
          const text =
            entry.kind === "message"
              ? `${entry.message.reasoning ?? ""}\n${entry.message.text}`
              : entry.kind === "tool"
                ? `${entry.activity.toolName}\n${entry.activity.args ?? ""}\n${entry.activity.result ?? ""}`
                : `${entry.subagent.agentDisplayName}\n${entry.subagent.taskDescription ?? ""}\n${entry.subagent.prompt ?? ""}`;
          const count = countOccurrences(text, normalized);
          for (let index = 0; index < count; index += 1) {
            matches.push({
              id: `${entriesRowId}#${occurrence}`,
              rowId: entriesRowId,
              turnId,
              groupId,
              occurrenceInRow: occurrence,
            });
            occurrence += 1;
          }
        }
      }
    }
  }

  if (liveText && activeTurnId) {
    pushMatches(`live-assistant:${activeTurnId}`, liveText, { turnId: activeTurnId });
  }

  return matches;
}

export function formatThreadFindCount(activeIndex: number, matchCount: number): string {
  if (matchCount <= 0) return "0/0";
  const clamped = ((activeIndex % matchCount) + matchCount) % matchCount;
  return `${clamped + 1}/${matchCount}`;
}
