export interface AssistantCitationData {
  readonly messageId?: string;
  readonly text: string;
  readonly prefix: string;
  readonly suffix: string;
}

const CONTEXT_CHARS = 36;
const MARKER_RE = /^<!--\s*cca-citation:(\{[^\n]*?\})\s*-->\r?\n/;

const CONTROL_SELECTOR = "button, input, textarea, select, [role=button], [contenteditable]";
const EXCLUDED_SELECTOR = `${CONTROL_SELECTOR}, [data-thread-find-ignore], [hidden], [aria-hidden=true], script, style, template, noscript, svg`;
const BLOCK_SELECTOR =
  "address, article, aside, blockquote, dd, div, dl, dt, figcaption, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, td, th, tr, ul";

type TextChunk = { node: Text; start: number; end: number };

export function flattenCitationText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ");
}

function excludedAncestor(node: Node): Element | null {
  const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
  return element?.closest(EXCLUDED_SELECTOR) ?? null;
}

function isUsableRange(root: HTMLElement, range: Range): boolean {
  return !(
    range.collapsed ||
    !root.contains(range.startContainer) ||
    !root.contains(range.endContainer) ||
    excludedAncestor(range.startContainer) !== null ||
    excludedAncestor(range.endContainer) !== null
  );
}

/**
 * 按块级边界拼接助手消息 DOM 内的可见文本节点，跳过按钮、工具栏与装饰元素。
 * 与 t3code-chinese 的 readAssistantText 保持一致，确保划词提取与跳转高亮双向精确对齐。
 */
export function readAssistantText(root: HTMLElement): { text: string; chunks: TextChunk[] } {
  const parts: string[] = [];
  const chunks: TextChunk[] = [];
  let length = 0;
  let separator = false;

  const append = (node: Text, text: string) => {
    if (separator && length > 0) {
      parts.push("\n");
      length += 1;
    }
    separator = false;
    chunks.push({ node, start: length, end: length + text.length });
    parts.push(text);
    length += text.length;
  };

  const visit = (node: Node) => {
    if (node.nodeType === 3) {
      const text = node as Text;
      if (text.length > 0) append(text, text.data);
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (element.matches(EXCLUDED_SELECTOR)) return;
    const block = element.matches(BLOCK_SELECTOR);
    if (block || element.tagName === "BR") separator = true;
    for (const child of element.childNodes) visit(child);
    if (block) separator = true;
  };

  visit(root);
  return { text: parts.join(""), chunks };
}

function splitsSurrogatePair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/**
 * 在归一化空白后的文本中定位引用选区（优先用 prefix/suffix 消歧，无歧义时回退唯一匹配）。
 * 返回值是基于 normalizeWhitespace(text) 的起止下标。
 */
export function findAssistantCitationText(
  text: string,
  selector: Pick<AssistantCitationData, "text" | "prefix" | "suffix">,
): { start: number; end: number } | null {
  const normalized = normalizeWhitespace(text);
  const quote = normalizeWhitespace(selector.text).trim();
  if (!quote) return null;

  const prefix = normalizeWhitespace(selector.prefix ?? "").trimStart();
  const suffix = normalizeWhitespace(selector.suffix ?? "").trimEnd();

  const matchesContext = (start: number, end: number) => {
    const actualPrefix = normalized.slice(Math.max(0, start - prefix.length), start);
    const actualSuffix = normalized.slice(end, end + suffix.length);
    const prefixOk = !prefix || actualPrefix === prefix || actualPrefix.trim() === prefix.trim();
    const suffixOk = !suffix || actualSuffix === suffix || actualSuffix.trim() === suffix.trim();
    return prefixOk && suffixOk;
  };

  let exactMatch: { start: number; end: number } | null = null;
  let exactCount = 0;
  let firstQuote: { start: number; end: number } | null = null;
  let quoteCount = 0;

  for (
    let start = normalized.indexOf(quote);
    start !== -1;
    start = normalized.indexOf(quote, start + 1)
  ) {
    const end = start + quote.length;
    quoteCount += 1;
    if (!firstQuote) firstQuote = { start, end };
    if (matchesContext(start, end)) {
      exactCount += 1;
      exactMatch = { start, end };
    }
  }

  if (exactCount === 1 && exactMatch) return exactMatch;
  if (quoteCount === 1 && firstQuote) return firstQuote;
  if (exactMatch) return exactMatch;
  return firstQuote;
}

/** 将归一化空白文本的下标映射回原始文本下标。 */
export function rawTextOffset(text: string, normalizedOffset: number): number {
  let offset = 0;
  for (const match of text.matchAll(/\s+|\S+/g)) {
    const whitespace = /\s/.test(match[0][0]!);
    const length = whitespace ? 1 : match[0].length;
    if (normalizedOffset <= offset + length) {
      return (
        match.index +
        (whitespace && normalizedOffset > offset ? match[0].length : normalizedOffset - offset)
      );
    }
    offset += length;
  }
  return text.length;
}

/**
 * 去除常见 Markdown 语法标记的兜底文本（用于兼容直接由原 Markdown 截取的整段回复引用）。
 */
export function stripBasicMarkdown(text: string): string {
  return text
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s?)/gm, "");
}

/**
 * 在助手消息 DOM 根节点内解析引用对应的跨节点 DOM Range，
 * 支持跨越行内代码、加粗、链接、多段落和列表项。
 */
export function resolveAssistantCitationRange(
  root: HTMLElement,
  citation: Pick<AssistantCitationData, "text" | "prefix" | "suffix">,
): Range | null {
  if (excludedAncestor(root) !== null) return null;
  const stream = readAssistantText(root);
  if (!stream.text) return null;

  let match = findAssistantCitationText(stream.text, citation);
  if (match === null) {
    const stripped = stripBasicMarkdown(citation.text);
    if (stripped !== citation.text) {
      match = findAssistantCitationText(stream.text, {
        text: stripped,
        prefix: citation.prefix,
        suffix: citation.suffix,
      });
    }
  }
  if (match === null) return null;

  const start = rawTextOffset(stream.text, match.start);
  const end = rawTextOffset(stream.text, match.end);
  const first = stream.chunks.find((chunk) => chunk.end > start);
  let last: TextChunk | undefined;
  for (let i = stream.chunks.length - 1; i >= 0; i -= 1) {
    if (stream.chunks[i]!.start < end) {
      last = stream.chunks[i];
      break;
    }
  }
  if (!first || !last) return null;

  const range = root.ownerDocument.createRange();
  range.setStart(first.node, Math.max(0, Math.min(first.node.length, start - first.start)));
  range.setEnd(last.node, Math.max(0, Math.min(last.node.length, end - last.start)));
  return isUsableRange(root, range) ? range : null;
}

/**
 * 从助手消息 DOM 与选区 Range 中提取选区正文以及前后约 36 字符的上下文，
 * 对齐 t3code-chinese 的 captureAssistantTextSelection 与 prefix / text / suffix 展示。
 */
export function extractSelectionContext(
  source: HTMLElement,
  range: Range,
): { text: string; prefix: string; suffix: string } | null {
  try {
    const stream = readAssistantText(source);
    let rawStart: number | null = null;
    let rawEnd = 0;

    for (const chunk of stream.chunks) {
      if (!range.intersectsNode(chunk.node)) continue;
      const start = range.startContainer === chunk.node ? range.startOffset : 0;
      const end = range.endContainer === chunk.node ? range.endOffset : chunk.end - chunk.start;
      if (start >= end) continue;
      rawStart ??= chunk.start + start;
      rawEnd = chunk.start + end;
    }

    if (rawStart !== null && rawEnd > rawStart) {
      const selected = stream.text.slice(rawStart, rawEnd).trim();
      if (selected) {
        const normalized = normalizeWhitespace(stream.text);
        const preservesOffsets = normalized.length === stream.text.length;
        let normStart = preservesOffsets
          ? rawStart
          : normalizeWhitespace(stream.text.slice(0, rawStart)).length;
        if (
          rawStart > 0 &&
          /\s/.test(stream.text[rawStart - 1]!) &&
          /\s/.test(stream.text[rawStart]!)
        ) {
          normStart -= 1;
        }
        const normEnd = preservesOffsets
          ? rawEnd
          : normalizeWhitespace(stream.text.slice(0, rawEnd)).length;

        let prefixStart = Math.max(0, normStart - CONTEXT_CHARS);
        let suffixEnd = Math.min(normalized.length, normEnd + CONTEXT_CHARS);
        if (splitsSurrogatePair(normalized, prefixStart)) prefixStart += 1;
        if (splitsSurrogatePair(normalized, suffixEnd)) suffixEnd -= 1;

        return {
          text: selected,
          prefix: normalized.slice(prefixStart, normStart).trimStart(),
          suffix: normalized.slice(normEnd, suffixEnd).trimEnd(),
        };
      }
    }
  } catch {
    // 回退到 Range 原生文本
  }

  const fallback = range.toString().trim();
  if (!fallback) return null;
  return { text: fallback, prefix: "", suffix: "" };
}

/** 提取助手消息开头的可见纯文本（用于点击“引用回复”图标按钮）。 */
export function extractAssistantOpeningCitation(
  source: HTMLElement | null,
  fallbackMarkdown: string,
  maxLength = 240,
): { text: string; prefix: string; suffix: string } {
  const rendered = source ? readAssistantText(source).text : "";
  const base = rendered.trim() ? rendered : stripBasicMarkdown(fallbackMarkdown);
  const trimmedStart = base.length - base.trimStart().length;
  const trimmed = base.trim();
  if (!trimmed) return { text: fallbackMarkdown.slice(0, maxLength).trim(), prefix: "", suffix: "" };

  const firstParagraphEnd = trimmed.indexOf("\n");
  const endLimit =
    firstParagraphEnd > 0 && firstParagraphEnd <= maxLength
      ? firstParagraphEnd
      : Math.min(trimmed.length, maxLength);
  let cut = endLimit;
  if (splitsSurrogatePair(trimmed, cut)) cut -= 1;
  const text = trimmed.slice(0, cut).trim();
  const normalized = normalizeWhitespace(base);
  const normEnd = normalizeWhitespace(base.slice(0, trimmedStart + cut)).length;
  let suffixEnd = Math.min(normalized.length, normEnd + CONTEXT_CHARS);
  if (splitsSurrogatePair(normalized, suffixEnd)) suffixEnd -= 1;
  const suffix = normalized.slice(normEnd, suffixEnd).trimEnd();
  return { text, prefix: "", suffix };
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

  const header =
    Object.keys(meta).length > 0 ? `<!-- cca-citation:${JSON.stringify(meta)} -->\n` : "";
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
