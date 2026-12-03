import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { chromium } from "playwright-core";
import {
  clampHtmlRenderHeight,
  HTML_PREVIEW_TOOL_NAME,
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_DEFAULT_DARK_THEME,
  HTML_RENDER_DEFAULT_LIGHT_THEME,
  HTML_RENDER_LAYOUT_GUIDE,
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_MAX_HEIGHT,
  HTML_RENDER_MAX_TITLE_LENGTH,
  HTML_RENDER_MEASURE_WIDTHS,
  HTML_RENDER_MIN_HEIGHT,
  HTML_RENDER_THEME_GUIDE,
  HTML_RENDER_TOOL_NAME,
  htmlRenderThemeFragment,
  injectHtmlRenderBootstrap,
  isHtmlRenderId,
  type HtmlRenderAppearance,
  type HtmlRenderReference,
} from "@cca/protocol";
import { HTML_RENDERS_DIR } from "./env.js";
import { flushDbWrites, query, transaction, upsert, usingDatabase } from "./db.js";
import { assertSafeBrowserUrl } from "./browser.js";

const MIB = 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * MIB;
const MAX_PAGE_BYTES = 25 * MIB;
const MAX_INLINE_HTML_BYTES = 512 * 1024;
const MAX_MCP_REQUEST_BYTES = 2 * MIB;
const MIN_PREVIEW_WIDTH = 240;
const MAX_PREVIEW_WIDTH = 1600;
const MAX_CAPTURE_HEIGHT = 4000;
const MAX_CONSOLE_MESSAGES = 20;
const MAX_CONSOLE_TEXT_CHARS = 500;
const MEASURE_TIMEOUT_MS = 6_000;
const PREVIEW_TIMEOUT_MS = 20_000;
const TICKET_TTL_MS = 15 * 60 * 1000;
const MAX_TICKETS = 4096;

const THREAD_ID_PATTERN = /^[A-Za-z0-9-]{1,100}$/;
const HTML_FILE_EXTENSION = /\.html?$/i;
const HTML_DOCUMENT_START = /^\s*<(?:!doctype\s+html|html)[\s>]/i;

const CSS_SOURCE =
  /<!--[\s\S]*?(?:-->|$)|<style\b[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))/gi;
const VIEWPORT_HEIGHT_UNIT =
  /(?<![\w.+/]|[\w-]-)(?:\d+(?:\.\d+)?|\.\d+)[sld]?v(?:h|b|max)(?![\w-])/i;

const IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
};
const IMAGE_EXTENSIONS = Object.keys(IMAGE_MIME_TYPES).join("|");
const ABSOLUTE_PATH = String.raw`(?:/(?!/)|[a-z]:[\\/])`;
const LOCAL_IMAGE_PATTERN = new RegExp(
  String.raw`(["'\x60])(${ABSOLUTE_PATH}(?:(?!\1)[^\r\n]){0,2048}?\.(?:${IMAGE_EXTENSIONS}))\1` +
    String.raw`|url\(\s*(${ABSOLUTE_PATH}[^\s"'\x60()]{0,2048}?\.(?:${IMAGE_EXTENSIONS}))\s*\)`,
  "gid",
);
const HTML_TAG_END = String.raw`(?:[^"'<>]|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)`;
const HTML_COMMENT_CONTEXT = new RegExp(
  String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)(?=[\s/>])${HTML_TAG_END}[\s\S]*?(?:</\1(?=[\s/>])${HTML_TAG_END}|$)|<plaintext(?=[\s/>])[\s\S]*$|<[a-z!/]${HTML_TAG_END}`,
  "gi",
);

export const HTML_RENDER_SYSTEM_INSTRUCTIONS = [
  "## 可视化与生成式 UI（cca_ui）",
  "- 当用户请求图表、趋势对比、架构图、交互原型、仪表盘、对比卡片或可视化演示时，编写自包含 HTML（内联 <style> 与 <script>），可先用 `html_preview` 截图检查布局和控制台错误，再用 `html_render` 将成品直接内联展示在对话流中。",
  "- 不要为展示可视化页面启动本地开发服务器，也不要只把 HTML 写到磁盘而忽略 `html_render`。",
  "- 调用 `html_render` 后，页面已展示在最终回复上方，不要在正文里重复描述页面里已经展示的全部内容，只需补充关键结论或说明。",
  "- 如果用户明确要求导出可发送的图片文件（如 .png），生成文件并给出路径，不要改用 `html_render`。",
].join("\n");

export type HtmlRenderIntent = "html-render" | "mcp-app";

interface HtmlRenderTicketRecord {
  readonly threadId: string;
  readonly id: string;
  readonly intent: HtmlRenderIntent;
  readonly expiresAt: number;
}

const tickets = new Map<string, HtmlRenderTicketRecord>();

function pruneExpiredTickets(now = Date.now()) {
  for (const [token, record] of tickets) {
    if (record.expiresAt <= now) tickets.delete(token);
  }
  if (tickets.size > MAX_TICKETS) {
    const excess = tickets.size - MAX_TICKETS;
    let removed = 0;
    for (const token of tickets.keys()) {
      tickets.delete(token);
      if (++removed >= excess) break;
    }
  }
}

export function issueHtmlRenderTicket(
  threadId: string,
  id: string,
  intent: HtmlRenderIntent = "html-render",
): { ticket: string; expiresAt: number } {
  if (!THREAD_ID_PATTERN.test(threadId)) throw new Error("会话标识无效");
  if (!isHtmlRenderId(id)) throw new Error("渲染页面标识无效");
  pruneExpiredTickets();
  const ticket = randomBytes(24).toString("base64url");
  const expiresAt = Date.now() + TICKET_TTL_MS;
  tickets.set(ticket, { threadId, id, intent, expiresAt });
  return { ticket, expiresAt };
}

export function verifyHtmlRenderTicket(
  ticket: string,
  expectedId: string,
): HtmlRenderTicketRecord | null {
  if (!ticket) return null;
  const record = tickets.get(ticket);
  if (!record) return null;
  if (record.expiresAt <= Date.now()) {
    tickets.delete(ticket);
    return null;
  }
  if (record.id !== expectedId) return null;
  return record;
}

function threadHtmlRenderDir(threadId: string): string {
  if (!THREAD_ID_PATTERN.test(threadId)) throw new Error("会话标识无效");
  return path.join(HTML_RENDERS_DIR, threadId);
}

export function htmlRenderFilePath(threadId: string, id: string): string {
  if (!isHtmlRenderId(id)) throw new Error("渲染页面标识无效");
  const dir = threadHtmlRenderDir(threadId);
  const resolved = path.resolve(dir, `${id}.html`);
  const root = path.resolve(dir);
  if (!resolved.startsWith(root + path.sep)) {
    throw new Error("渲染页面路径无效");
  }
  return resolved;
}

export function createHtmlRenderId(prefix: "render" | "mcpapp" = "render"): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

export function saveHtmlRenderDocument(
  threadId: string,
  html: string,
  id = createHtmlRenderId("render"),
): { id: string; filePath: string } {
  const dir = threadHtmlRenderDir(threadId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = htmlRenderFilePath(threadId, id);
  const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, html, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
  return { id, filePath };
}

export function readStoredHtmlRender(threadId: string, id: string): string | null {
  try {
    const filePath = htmlRenderFilePath(threadId, id);
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

export function hasStoredHtmlRender(threadId: string, id: string): boolean {
  try {
    return fs.existsSync(htmlRenderFilePath(threadId, id));
  } catch {
    return false;
  }
}

export function copyThreadHtmlRenders(sourceThreadId: string, destThreadId: string): void {
  const srcDir = threadHtmlRenderDir(sourceThreadId);
  if (!fs.existsSync(srcDir)) return;
  const destDir = threadHtmlRenderDir(destThreadId);
  fs.mkdirSync(path.dirname(destDir), { recursive: true, mode: 0o700 });
  fs.cpSync(srcDir, destDir, { recursive: true, force: true });
}

export function removeThreadHtmlRenders(threadId: string): void {
  try {
    const dir = threadHtmlRenderDir(threadId);
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup failures
  }
}

/** 数据库优先保存 HTML 渲染快照：启用数据库时不写本地磁盘；无数据库时回退本地文件。 */
export async function saveHtmlRenderDocumentAsync(
  threadId: string,
  html: string,
  id = createHtmlRenderId("render"),
): Promise<{ id: string }> {
  if (!THREAD_ID_PATTERN.test(threadId)) throw new Error("会话标识无效");
  if (!isHtmlRenderId(id)) throw new Error("渲染页面标识无效");
  if (!usingDatabase()) {
    saveHtmlRenderDocument(threadId, html, id);
    return { id };
  }
  await flushDbWrites();
  await upsert({
    table: "html_renders",
    values: {
      thread_id: threadId,
      render_id: id,
      html,
      created_at: Date.now(),
    },
    conflictColumns: ["thread_id", "render_id"],
    updateColumns: ["html", "created_at"],
  });
  return { id };
}

export async function readStoredHtmlRenderAsync(
  threadId: string,
  id: string,
): Promise<string | null> {
  if (!THREAD_ID_PATTERN.test(threadId) || !isHtmlRenderId(id)) return null;
  if (usingDatabase()) {
    await flushDbWrites();
    const { rows } = await query<{ html: string }>(
      "SELECT html FROM html_renders WHERE thread_id = ? AND render_id = ?",
      [threadId, id],
    );
    if (rows[0] && typeof rows[0].html === "string") return rows[0].html;
  }
  // 兼容历史会话：数据库未命中时回退读取旧本地文件
  return readStoredHtmlRender(threadId, id);
}

export async function hasStoredHtmlRenderAsync(threadId: string, id: string): Promise<boolean> {
  if (!THREAD_ID_PATTERN.test(threadId) || !isHtmlRenderId(id)) return false;
  if (usingDatabase()) {
    await flushDbWrites();
    const { rows } = await query<{ render_id: string }>(
      "SELECT render_id FROM html_renders WHERE thread_id = ? AND render_id = ?",
      [threadId, id],
    );
    if (rows.length > 0) return true;
  }
  return hasStoredHtmlRender(threadId, id);
}

export async function copyThreadHtmlRendersAsync(
  sourceThreadId: string,
  destThreadId: string,
): Promise<void> {
  if (!THREAD_ID_PATTERN.test(sourceThreadId) || !THREAD_ID_PATTERN.test(destThreadId)) {
    throw new Error("会话标识无效");
  }
  if (!usingDatabase()) {
    copyThreadHtmlRenders(sourceThreadId, destThreadId);
    return;
  }
  await flushDbWrites();
  const { rows } = await query<{ render_id: string; html: string; created_at: number | bigint | string }>(
    "SELECT render_id, html, created_at FROM html_renders WHERE thread_id = ?",
    [sourceThreadId],
  );
  const items = new Map<string, { html: string; createdAt: number }>();
  for (const row of rows) {
    items.set(row.render_id, { html: row.html, createdAt: Number(row.created_at) });
  }
  // 同时把旧本地目录里的 HTML 快照迁入新分叉会话的数据库记录
  const srcDir = threadHtmlRenderDir(sourceThreadId);
  if (fs.existsSync(srcDir)) {
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".html")) continue;
      const renderId = entry.name.slice(0, -5);
      if (!isHtmlRenderId(renderId) || items.has(renderId)) continue;
      try {
        items.set(renderId, {
          html: fs.readFileSync(path.join(srcDir, entry.name), "utf8"),
          createdAt: Date.now(),
        });
      } catch {
        // 忽略不可读文件
      }
    }
  }
  if (items.size === 0) return;
  await transaction(async (execute) => {
    for (const [renderId, item] of items) {
      await upsert(
        {
          table: "html_renders",
          values: {
            thread_id: destThreadId,
            render_id: renderId,
            html: item.html,
            created_at: item.createdAt,
          },
          conflictColumns: ["thread_id", "render_id"],
          updateColumns: ["html", "created_at"],
        },
        execute,
      );
    }
  });
}

export async function removeThreadHtmlRendersAsync(threadId: string): Promise<void> {
  if (usingDatabase()) {
    try {
      await flushDbWrites();
      await query("DELETE FROM html_renders WHERE thread_id = ?", [threadId]);
    } catch {
      // ignore cleanup failures
    }
  }
  removeThreadHtmlRenders(threadId);
}

function isInsideRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))
  );
}

export function rejectViewportHeight(html: string): void {
  for (const [, sheet, doubleQuoted, singleQuoted, unquoted] of html.matchAll(CSS_SOURCE)) {
    const css = sheet ?? doubleQuoted ?? singleQuoted ?? unquoted ?? "";
    const found = VIEWPORT_HEIGHT_UNIT.exec(css)?.[0];
    if (found !== undefined) {
      throw new Error(
        `页面使用了视口高度单位（${found}）。内联容器会自动跟随内容调整高度，使用 vh/vb/vmax 会导致无限增高循环；请改由内容撑开或使用固定像素高度。`,
      );
    }
  }
}

function findLocalImages(html: string) {
  return Array.from(
    html
      .replace(HTML_COMMENT_CONTEXT, (source) =>
        source.startsWith("<!--") ? source.replace(/[^\r\n]/g, " ") : source,
      )
      .matchAll(LOCAL_IMAGE_PATTERN),
  ).flatMap((match) => {
    const span = match.indices?.[2] ?? match.indices?.[3];
    return span ? [{ start: span[0], end: span[1], path: html.slice(span[0], span[1]) }] : [];
  });
}

function unescapeWindowsPath(reference: string): string {
  return /^[a-z]:/i.test(reference) ? reference.replaceAll("\\\\", "\\") : reference;
}

function dataUriPrefix(filePath: string): string {
  const ext = filePath.slice(filePath.lastIndexOf(".") + 1).toLowerCase();
  return `data:${IMAGE_MIME_TYPES[ext] ?? "application/octet-stream"};base64,`;
}

function latin1(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

function after(text: string, token: string, from: number): number {
  const at = text.indexOf(token, from);
  return at === -1 ? -1 : at + token.length;
}

function afterDoctype(text: string, from: number): number {
  let inSubset = false;
  let at = from;
  while (at !== -1 && at < text.length) {
    const char = text[at];
    if (char === '"' || char === "'") at = after(text, char, at + 1);
    else if (inSubset && text.startsWith("<!--", at)) at = after(text, "-->", at + 4);
    else if (inSubset && text.startsWith("<?", at)) at = after(text, "?>", at + 2);
    else if (char === ">" && !inSubset) return at + 1;
    else {
      if (char === "[") inSubset = true;
      else if (char === "]") inSubset = false;
      at += 1;
    }
  }
  return -1;
}

function hasSvgRoot(text: string): boolean {
  let at = 0;
  while (at !== -1) {
    while (/\s/.test(text.charAt(at))) at += 1;
    if (text.startsWith("<?", at)) at = after(text, "?>", at + 2);
    else if (text.startsWith("<!--", at)) at = after(text, "-->", at + 4);
    else if (text.slice(at, at + 9).toLowerCase() === "<!doctype") at = afterDoctype(text, at + 9);
    else return /^<svg[ \t\r\n/>]/.test(text.slice(at, at + 5));
  }
  return false;
}

function isImageBytes(bytes: Uint8Array): boolean {
  const head = latin1(bytes, 0, 12);
  if (
    head.startsWith("\x89PNG") ||
    head.startsWith("\xff\xd8\xff") ||
    head.startsWith("GIF8") ||
    head.startsWith("\0\0\x01\0") ||
    (head.startsWith("BM") && head.slice(6, 10) === "\0\0\0\0") ||
    (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") ||
    /^ftyp(?:avif|avis|mif1)$/.test(head.slice(4, 12))
  ) {
    return true;
  }
  return hasSvgRoot(new TextDecoder().decode(bytes.subarray(0, 4096)));
}

async function inlineLocalImages(
  html: string,
  allowedRoot: string,
): Promise<{ html: string; missing: string[] }> {
  const references = findLocalImages(html);
  if (references.length === 0) return { html, missing: [] };

  const realRoot = await fsp.realpath(allowedRoot);
  const uniquePaths = [...new Set(references.map((ref) => ref.path))];
  const dataUris = new Map<string, string>();
  const missing: string[] = [];
  let totalAddedBytes = 0;

  for (const rawPath of uniquePaths) {
    const candidate = unescapeWindowsPath(rawPath);
    let realPath: string;
    try {
      realPath = await fsp.realpath(candidate);
    } catch {
      missing.push(rawPath);
      continue;
    }
    if (!isInsideRoot(realRoot, realPath)) {
      missing.push(rawPath);
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(realPath);
    } catch {
      missing.push(rawPath);
      continue;
    }
    if (!stat.isFile()) {
      missing.push(rawPath);
      continue;
    }
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new Error(`本地图片过大（超过 10 MiB）：${rawPath}`);
    }
    const bytes = await fsp.readFile(realPath);
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new Error(`本地图片过大（超过 10 MiB）：${rawPath}`);
    }
    if (!isImageBytes(bytes)) {
      missing.push(rawPath);
      continue;
    }
    const dataUri = dataUriPrefix(rawPath) + bytes.toString("base64");
    totalAddedBytes += Buffer.byteLength(dataUri);
    if (Buffer.byteLength(html) + totalAddedBytes > MAX_PAGE_BYTES) {
      throw new Error("内联图片后页面超过 25 MiB 上限，请缩小图片体积");
    }
    dataUris.set(rawPath, dataUri);
  }

  const parts: string[] = [];
  let cursor = 0;
  for (const ref of references) {
    const dataUri = dataUris.get(ref.path);
    if (dataUri === undefined) continue;
    parts.push(html.slice(cursor, ref.start), dataUri);
    cursor = ref.end;
  }
  parts.push(html.slice(cursor));
  const inlined = parts.join("");
  if (Buffer.byteLength(inlined) > MAX_PAGE_BYTES) {
    throw new Error("页面超过 25 MiB 上限");
  }
  return { html: inlined, missing };
}

export async function readWorkspaceHtmlFile(filePath: string, workspaceRoot: string): Promise<string> {
  const trimmed = filePath.trim();
  if (!trimmed) throw new Error("HTML 文件路径不能为空");
  const realRoot = await fsp.realpath(workspaceRoot);
  const candidate = path.isAbsolute(trimmed) ? trimmed : path.resolve(realRoot, trimmed);
  let realPath: string;
  try {
    realPath = await fsp.realpath(candidate);
  } catch {
    throw new Error(`无法读取 HTML 文件：${trimmed}`);
  }
  if (!isInsideRoot(realRoot, realPath)) {
    throw new Error("HTML 文件必须位于当前工作区内");
  }
  if (!HTML_FILE_EXTENSION.test(realPath)) {
    throw new Error("仅支持读取 .html 或 .htm 文件");
  }
  const stat = await fsp.stat(realPath);
  if (!stat.isFile()) {
    throw new Error(`不是普通文件：${trimmed}`);
  }
  if (stat.size > MAX_PAGE_BYTES) {
    throw new Error("HTML 文件超过 25 MiB 上限");
  }
  const content = await fsp.readFile(realPath, "utf8");
  if (!HTML_DOCUMENT_START.test(content)) {
    throw new Error("文件必须是以 <!doctype html> 或 <html> 开头的有效 HTML 文档");
  }
  return content;
}

export async function prepareHtmlRender(
  source: { html?: string; path?: string },
  workspaceRoot: string,
  allowMissingImages = false,
): Promise<{ html: string; missingImages: string[] }> {
  const hasHtml = typeof source.html === "string" && source.html.trim().length > 0;
  const hasPath = typeof source.path === "string" && source.path.trim().length > 0;
  if (hasHtml === hasPath) {
    throw new Error("请仅传入 html 或 path 中的一项");
  }
  const rawHtml = hasPath
    ? await readWorkspaceHtmlFile(source.path!, workspaceRoot)
    : source.html!;
  if (hasHtml && Buffer.byteLength(rawHtml) > MAX_INLINE_HTML_BYTES) {
    throw new Error("内联 html 不能超过 512 KiB，较大页面请写入工作区 .html 文件并传 path");
  }
  rejectViewportHeight(rawHtml);
  const bootstrapped = injectHtmlRenderBootstrap(rawHtml);
  const inlined = await inlineLocalImages(bootstrapped, workspaceRoot);
  if (!allowMissingImages && inlined.missing.length > 0) {
    throw new Error(
      `以下本地图片无法读取（需位于当前工作区且为有效图片）：${inlined.missing.join(", ")}`,
    );
  }
  return { html: inlined.html, missingImages: inlined.missing };
}

// --- Phase 2: Headless Chromium preview & responsive height measurement ---

const PREVIEW_PAGE_ORIGIN = "http://cca-render.localhost";
const PREVIEW_PAGE_URL = `${PREVIEW_PAGE_ORIGIN}/page.html`;

export interface HtmlPreviewConsoleMessage {
  readonly level: "log" | "info" | "warning" | "error";
  readonly text: string;
}

export interface HtmlPreviewResult {
  readonly width: number;
  readonly contentHeight: number;
  readonly capturedHeight: number;
  readonly consoleMessages: HtmlPreviewConsoleMessage[];
  readonly missingImages?: string[];
  readonly pngBase64: string;
}

function findChromiumExecutable(): string | undefined {
  const envCandidates = [
    process.env.CCA_CHROMIUM_PATH,
    process.env.CHROME_PATH,
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  ]
    .map((item) => item?.trim())
    .filter((item): item is string => Boolean(item));
  for (const candidate of envCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  const platformCandidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          ]
        : [
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
          ];
  for (const candidate of platformCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

const MAX_CONCURRENT_PREVIEWS = 2;
let activePreviews = 0;
const previewQueue: Array<() => void> = [];

async function withPreviewSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activePreviews >= MAX_CONCURRENT_PREVIEWS) {
    await new Promise<void>((resolve) => previewQueue.push(resolve));
  }
  activePreviews += 1;
  try {
    return await task();
  } finally {
    activePreviews -= 1;
    const next = previewQueue.shift();
    next?.();
  }
}

function clipConsoleText(text: string): string {
  if (text.length <= MAX_CONSOLE_TEXT_CHARS) return text;
  const last = text.charCodeAt(MAX_CONSOLE_TEXT_CHARS - 1);
  const end =
    last >= 0xd800 && last <= 0xdbff ? MAX_CONSOLE_TEXT_CHARS - 1 : MAX_CONSOLE_TEXT_CHARS;
  return `${text.slice(0, end)}…`;
}

function mapConsoleLevel(type: string): HtmlPreviewConsoleMessage["level"] {
  if (type === "error" || type === "assert") return "error";
  if (type === "warning") return "warning";
  if (type === "info") return "info";
  return "log";
}

async function launchPreviewBrowser() {
  const executablePath = findChromiumExecutable();
  const args = [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
  ];
  try {
    return await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args,
    });
  } catch (error) {
    throw new Error(
      `无法启动无头 Chromium 进行页面预览（请安装 Chromium 或设置 CCA_CHROMIUM_PATH）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function attachSafeHtmlRoutes(
  page: Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launch>>["newPage"]>>,
  html: string,
) {
  await page.route("**/*", async (route) => {
    const requestUrl = route.request().url();
    if (requestUrl.startsWith(PREVIEW_PAGE_URL)) {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: html,
      });
      return;
    }
    if (/^(?:data:|blob:)/i.test(requestUrl)) {
      await route.continue();
      return;
    }
    try {
      await assertSafeBrowserUrl(requestUrl);
      await route.continue();
    } catch {
      await route.abort("blockedbyclient");
    }
  });
}

async function settleAndMeasurePage(
  page: Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launch>>["newPage"]>>,
): Promise<number> {
  const height = await page.evaluate(async () => {
    await document.fonts?.ready?.catch(() => undefined);
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    const root = document.documentElement;
    const raw =
      root.scrollHeight > root.clientHeight
        ? root.scrollHeight
        : root.getBoundingClientRect().height;
    return Number.isFinite(raw) && raw > 0 ? Math.ceil(raw) : 320;
  });
  return Math.max(HTML_RENDER_MIN_HEIGHT, Math.min(HTML_RENDER_MAX_FIT_HEIGHT, height));
}

export async function previewHtmlPage(input: {
  html?: string;
  path?: string;
  workspaceRoot: string;
  width?: number;
  appearance?: HtmlRenderAppearance;
}): Promise<HtmlPreviewResult> {
  const width = Math.min(
    MAX_PREVIEW_WIDTH,
    Math.max(MIN_PREVIEW_WIDTH, Math.round(input.width ?? HTML_RENDER_COLUMN_WIDTH)),
  );
  const appearance: HtmlRenderAppearance = input.appearance === "light" ? "light" : "dark";
  const prepared = await prepareHtmlRender(input, input.workspaceRoot, true);
  const theme =
    appearance === "light" ? HTML_RENDER_DEFAULT_LIGHT_THEME : HTML_RENDER_DEFAULT_DARK_THEME;
  const targetUrl = `${PREVIEW_PAGE_URL}${htmlRenderThemeFragment(theme)}`;

  return withPreviewSlot(async () => {
    const browser = await launchPreviewBrowser();
    try {
      const context = await browser.newContext({
        viewport: { width, height: 800 },
        colorScheme: appearance,
        deviceScaleFactor: 1,
      });
      const page = await context.newPage();
      const consoleMessages: HtmlPreviewConsoleMessage[] = [];
      page.on("console", (msg) => {
        if (consoleMessages.length >= MAX_CONSOLE_MESSAGES) return;
        consoleMessages.push({
          level: mapConsoleLevel(msg.type()),
          text: clipConsoleText(msg.text()),
        });
      });
      page.on("pageerror", (error) => {
        if (consoleMessages.length >= MAX_CONSOLE_MESSAGES) return;
        consoleMessages.push({
          level: "error",
          text: clipConsoleText(error.message || String(error)),
        });
      });
      await attachSafeHtmlRoutes(page, prepared.html);
      await page.goto(targetUrl, { waitUntil: "load", timeout: PREVIEW_TIMEOUT_MS });
      const contentHeight = await settleAndMeasurePage(page);
      const capturedHeight = Math.min(MAX_CAPTURE_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, contentHeight));
      await page.setViewportSize({ width, height: capturedHeight });
      await settleAndMeasurePage(page);
      const screenshot = await page.screenshot({
        type: "png",
        clip: { x: 0, y: 0, width, height: capturedHeight },
      });
      return {
        width,
        contentHeight,
        capturedHeight,
        consoleMessages,
        ...(prepared.missingImages.length > 0 ? { missingImages: prepared.missingImages } : {}),
        pngBase64: screenshot.toString("base64"),
      };
    } finally {
      await browser.close().catch(() => {});
    }
  });
}

export async function measureHtmlHeights(
  preparedHtml: string,
): Promise<Array<readonly [number, number]> | undefined> {
  if (!findChromiumExecutable()) return undefined;
  try {
    return await Promise.race([
      withPreviewSlot(async () => {
        const browser = await launchPreviewBrowser();
        try {
          const context = await browser.newContext({
            viewport: { width: HTML_RENDER_COLUMN_WIDTH, height: 800 },
            colorScheme: "dark",
            deviceScaleFactor: 1,
          });
          const page = await context.newPage();
          await attachSafeHtmlRoutes(page, preparedHtml);
          const url = `${PREVIEW_PAGE_URL}${htmlRenderThemeFragment(HTML_RENDER_DEFAULT_DARK_THEME)}`;
          await page.goto(url, { waitUntil: "load", timeout: MEASURE_TIMEOUT_MS });
          const results: Array<readonly [number, number]> = [];
          for (const width of HTML_RENDER_MEASURE_WIDTHS) {
            await page.setViewportSize({ width, height: 800 });
            const measured = await settleAndMeasurePage(page);
            results.push([width, clampHtmlRenderHeight(measured)] as const);
          }
          return results.sort((left, right) => left[0] - right[0]);
        } finally {
          await browser.close().catch(() => {});
        }
      }),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), MEASURE_TIMEOUT_MS)),
    ]);
  } catch {
    return undefined;
  }
}

// --- Built-in Streamable HTTP MCP Server for Codex & DSH ---

export interface HtmlRenderMcpServerHandle {
  readonly url: string;
  readonly token: string;
  close(): Promise<void>;
}

const PAGE_RULES =
  "Self-contained HTML with inline <style> and <script>. Local workspace images referenced by path are inlined as data URIs; remote URLs load directly.";

const HTML_RENDER_MCP_TOOLS = [
  {
    name: HTML_PREVIEW_TOOL_NAME,
    description: `Preview an HTML page in headless Chromium before calling ${HTML_RENDER_TOOL_NAME}. Returns PNG screenshot, measured contentHeight, and console errors/logs. ${PAGE_RULES} Theme and layout rules are specified in ${HTML_RENDER_TOOL_NAME}.`,
    inputSchema: {
      type: "object",
      properties: {
        html: { type: "string", description: "Inline HTML document string." },
        path: { type: "string", description: "Workspace path to a .html file." },
        width: {
          type: "integer",
          minimum: MIN_PREVIEW_WIDTH,
          maximum: MAX_PREVIEW_WIDTH,
          description: `Viewport width in CSS pixels (${MIN_PREVIEW_WIDTH}-${MAX_PREVIEW_WIDTH}, default ${HTML_RENDER_COLUMN_WIDTH}).`,
        },
        appearance: {
          type: "string",
          enum: ["dark", "light"],
          description: "Theme appearance for screenshot preview (default dark).",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "Preview HTML",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: HTML_RENDER_TOOL_NAME,
    description: `Render a finished interactive HTML page (chart, diagram, dashboard, mockup, comparison card) inline in this thread above your final reply. Do not announce or restate the full page in text. Frame auto-fits up to ${HTML_RENDER_MAX_FIT_HEIGHT}px. ${HTML_RENDER_LAYOUT_GUIDE} ${HTML_RENDER_THEME_GUIDE}`,
    inputSchema: {
      type: "object",
      properties: {
        html: { type: "string", description: "Inline HTML document string." },
        path: { type: "string", description: "Workspace path to a .html file." },
        title: {
          type: "string",
          minLength: 1,
          maxLength: HTML_RENDER_MAX_TITLE_LENGTH,
          description: "Short human-readable title for the rendered visual.",
        },
        height: {
          type: "integer",
          minimum: HTML_RENDER_MIN_HEIGHT,
          maximum: HTML_RENDER_MAX_HEIGHT,
          description: `Initial frame height in CSS pixels (${HTML_RENDER_MIN_HEIGHT}-${HTML_RENDER_MAX_HEIGHT}). Use contentHeight from ${HTML_PREVIEW_TOOL_NAME} when available.`,
        },
      },
      required: ["title", "height"],
      additionalProperties: false,
    },
    annotations: {
      title: "Render HTML",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
] as const;

export async function startHtmlRenderMcpServer(options: {
  threadId: string;
  cwd: string;
  allowPathRead?: boolean;
}): Promise<HtmlRenderMcpServerHandle> {
  const token = randomBytes(32).toString("hex");
  const allowPathRead = options.allowPathRead !== false;

  const server: Server = createServer((req, res) => {
    void (async () => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end();
        return;
      }
      if (req.url !== "/mcp" || req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      let totalLength = 0;
      for await (const chunk of req) {
        totalLength += chunk.length;
        if (totalLength > MAX_MCP_REQUEST_BYTES) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      const request = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: string | number;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (request.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const reply = (result: object) =>
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));

      if (request.method === "initialize") {
        const requested = typeof request.params?.protocolVersion === "string"
          ? request.params.protocolVersion
          : "";
        reply({
          protocolVersion: ["2025-11-25", "2025-06-18", "2025-03-26"].includes(requested)
            ? requested
            : "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "cca-ui", version: "1.0.0" },
        });
        return;
      }
      if (request.method === "ping") {
        reply({});
        return;
      }
      if (request.method === "tools/list") {
        reply({ tools: HTML_RENDER_MCP_TOOLS });
        return;
      }
      if (request.method === "tools/call") {
        const toolName = typeof request.params?.name === "string" ? request.params.name : "";
        const args =
          request.params?.arguments &&
          typeof request.params.arguments === "object" &&
          !Array.isArray(request.params.arguments)
            ? (request.params.arguments as Record<string, unknown>)
            : {};

        try {
          if (typeof args.path === "string" && args.path.trim() && !allowPathRead) {
            throw new Error("当前权限模式不允许通过 path 读取文件，请改为直接传入内联 html");
          }
          if (toolName === HTML_PREVIEW_TOOL_NAME) {
            const preview = await previewHtmlPage({
              html: typeof args.html === "string" ? args.html : undefined,
              path: typeof args.path === "string" ? args.path : undefined,
              workspaceRoot: options.cwd,
              width: typeof args.width === "number" ? args.width : undefined,
              appearance:
                args.appearance === "light" || args.appearance === "dark"
                  ? args.appearance
                  : undefined,
            });
            const summary = {
              width: preview.width,
              contentHeight: preview.contentHeight,
              capturedHeight: preview.capturedHeight,
              consoleMessages: preview.consoleMessages,
              ...(preview.missingImages ? { missingImages: preview.missingImages } : {}),
            };
            reply({
              isError: false,
              content: [
                { type: "text", text: JSON.stringify(summary) },
                { type: "image", mimeType: "image/png", data: preview.pngBase64 },
              ],
            });
            return;
          }
          if (toolName === HTML_RENDER_TOOL_NAME) {
            const title =
              typeof args.title === "string"
                ? args.title.trim().slice(0, HTML_RENDER_MAX_TITLE_LENGTH)
                : "";
            const height = typeof args.height === "number" ? args.height : Number.NaN;
            if (!title) throw new Error("title 不能为空");
            if (!Number.isFinite(height)) throw new Error("height 必须是有效数字");

            const prepared = await prepareHtmlRender(
              {
                html: typeof args.html === "string" ? args.html : undefined,
                path: typeof args.path === "string" ? args.path : undefined,
              },
              options.cwd,
              false,
            );
            const saved = await saveHtmlRenderDocumentAsync(options.threadId, prepared.html);
            const heights = await measureHtmlHeights(prepared.html);
            const htmlRender: HtmlRenderReference = {
              id: saved.id,
              title,
              height: clampHtmlRenderHeight(height),
              ...(heights && heights.length > 0 ? { heights } : {}),
            };
            reply({
              isError: false,
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    htmlRender,
                    message:
                      "页面已内联展示在最终回复上方。无需在正文中重复描述页面内容，只需补充关键说明或结论。",
                  }),
                },
              ],
            });
            return;
          }
          reply({ isError: true, content: [{ type: "text", text: `未知 UI 工具：${toolName}` }] });
          return;
        } catch (error) {
          reply({
            isError: true,
            content: [
              {
                type: "text",
                text: error instanceof Error ? error.message : "页面渲染工具执行失败",
              },
            ],
          });
          return;
        }
      }

      res
        .writeHead(200, { "content-type": "application/json" })
        .end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            error: { code: -32601, message: "Method not found" },
          }),
        );
    })().catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(400).end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("生成式 UI MCP 服务启动失败");
  }
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    token,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
