export interface AssistantCitationData {
  readonly messageId?: string;
  readonly text: string;
  readonly prefix: string;
  readonly suffix: string;
}

const CONTEXT_CHARS = 36;
const MARKER_RE = /^<!--\s*cca-citation:(\{[^\n]*?\})\s*-->\r?\n/;

export function flattenCitationText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * 从助手消息 DOM 与选区 Range 中提取选区正文以及前后约 36 字符的上下文，
 * 对齐 t3code-chinese 的 prefix / text / suffix 展示。
 */
export function extractSelectionContext(
  source: HTMLElement,
  range: Range,
): { text: string; prefix: string; suffix: string } | null {
  const selected = range.toString().trim();
  if (!selected) return null;

  try {
    const beforeRange = document.createRange();
    beforeRange.selectNodeContents(source);
    beforeRange.setEnd(range.startContainer, range.startOffset);
    const beforeRaw = beforeRange.toString().replace(/\s+/g, " ");

    const afterRange = document.createRange();
    afterRange.selectNodeContents(source);
    afterRange.setStart(range.endContainer, range.endOffset);
    const afterRaw = afterRange.toString().replace(/\s+/g, " ");

    const prefix = beforeRaw.length > CONTEXT_CHARS
      ? beforeRaw.slice(-CONTEXT_CHARS).trimStart()
      : beforeRaw.trimStart();
    const suffix = afterRaw.length > CONTEXT_CHARS
      ? afterRaw.slice(0, CONTEXT_CHARS).trimEnd()
      : afterRaw.trimEnd();

    return { text: selected, prefix, suffix };
  } catch {
    return { text: selected, prefix: "", suffix: "" };
  }
}

/**
 * 序列化引用为「对模型可读的 Markdown 引用 + 轻量元信息注释」格式，
 * 无需改动后端协议即可完整持久化 prefix / suffix / messageId。
 */
export function serializeCitationToMarkdown(citation: AssistantCitationData): string {
  const quotedLines = citation.text
    .trim()
    .split(/\r?\n/)
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");
  const meta: Record<string, string> = {};
  if (citation.messageId) meta.messageId = citation.messageId;
  if (citation.prefix) meta.prefix = citation.prefix;
  if (citation.suffix) meta.suffix = citation.suffix;

  const header = Object.keys(meta).length > 0 ? `<!-- cca-citation:${JSON.stringify(meta)} -->\n` : "";
  return `${header}${quotedLines}\n\n`;
}

export interface ParsedUserMessageCitations {
  readonly citations: readonly AssistantCitationData[];
  readonly body: string;
}

/**
 * 解析用户消息开头的一组引用（支持新版带 cca-citation 元信息的引用，
 * 同时兼容历史已发送的纯 Markdown `> ...` 前置引用块）。
 */
export function parseUserMessageCitations(rawText: string): ParsedUserMessageCitations {
  let remaining = rawText.replace(/^\r?\n+/, "");
  const citations: AssistantCitationData[] = [];

  while (remaining.length > 0) {
    let meta: { messageId?: string; prefix?: string; suffix?: string } | null = null;
    let working = remaining;

    const markerMatch = MARKER_RE.exec(working);
    if (markerMatch) {
      try {
        const parsed = JSON.parse(markerMatch[1]!) as unknown;
        if (parsed && typeof parsed === "object") {
          const record = parsed as Record<string, unknown>;
          meta = {
            messageId: typeof record.messageId === "string" ? record.messageId : undefined,
            prefix: typeof record.prefix === "string" ? record.prefix : undefined,
            suffix: typeof record.suffix === "string" ? record.suffix : undefined,
          };
        }
      } catch {
        meta = null;
      }
      working = working.slice(markerMatch[0].length);
    }

    if (!working.startsWith(">")) {
      if (markerMatch) {
        // 孤立标记忽略，不破坏正文
        remaining = working.replace(/^\r?\n+/, "");
        continue;
      }
      break;
    }

    const lines = working.split(/\r?\n/);
    const quoteLines: string[] = [];
    let consumed = 0;
    while (consumed < lines.length && /^>\s?/.test(lines[consumed]!)) {
      quoteLines.push(lines[consumed]!.replace(/^>\s?/, ""));
      consumed += 1;
    }
    const quoteText = quoteLines.join("\n").trim();
    const rest = lines.slice(consumed).join("\n").replace(/^\r?\n+/, "");

    // 纯 Markdown 引用块（无 cca-citation 元信息）仅在后面紧跟用户正文时视作引用卡片，
    // 避免用户自己整条发一段普通 blockquote 时误转。
    if (!meta && !rest.trim()) {
      break;
    }

    if (quoteText) {
      citations.push({
        messageId: meta?.messageId,
        text: quoteText,
        prefix: meta?.prefix ?? "",
        suffix: meta?.suffix ?? "",
      });
    }
    remaining = rest;
  }

  return { citations, body: remaining };
}
