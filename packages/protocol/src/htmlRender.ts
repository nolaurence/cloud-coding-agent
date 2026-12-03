export const CCA_UI_MCP_SERVER_NAME = "cca_ui";
export const HTML_RENDER_TOOL_NAME = "html_render";
export const HTML_PREVIEW_TOOL_NAME = "html_preview";

export const HTML_RENDER_MIN_HEIGHT = 80;
export const HTML_RENDER_MAX_HEIGHT = 2000;
export const HTML_RENDER_MAX_FIT_HEIGHT = 20_000;
export const HTML_RENDER_MAX_TITLE_LENGTH = 200;
export const HTML_RENDER_COLUMN_WIDTH = 728;
export const HTML_RENDER_MEASURE_WIDTHS = [360, 520, 728, 1000] as const;

export type HtmlRenderAppearance = "light" | "dark";

export interface HtmlRenderReference {
  readonly id: string;
  readonly title: string;
  readonly height: number;
  readonly heights?: ReadonlyArray<readonly [width: number, height: number]>;
}

export interface HtmlRenderTheme {
  readonly appearance: HtmlRenderAppearance;
  readonly variables: Readonly<Record<string, string>>;
}

export interface HtmlRenderImage {
  readonly src: string;
  readonly name: string;
}

const MAX_MEASURED_HEIGHTS = 24;
const RENDER_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export function isHtmlRenderId(value: unknown): value is string {
  return typeof value === "string" && RENDER_ID_PATTERN.test(value);
}

export function clampHtmlRenderHeight(height: number): number {
  if (!Number.isFinite(height)) return 320;
  return Math.min(HTML_RENDER_MAX_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, Math.round(height)));
}

function readMeasuredHeights(
  value: unknown,
): ReadonlyArray<readonly [number, number]> | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MEASURED_HEIGHTS) {
    return undefined;
  }
  const heights: Array<readonly [number, number]> = [];
  for (const entry of value) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      !Number.isInteger(entry[0]) ||
      entry[0] < 1 ||
      entry[0] > 10_000 ||
      typeof entry[1] !== "number" ||
      !Number.isFinite(entry[1])
    ) {
      return undefined;
    }
    heights.push([entry[0], clampHtmlRenderHeight(entry[1])] as const);
  }
  return heights.sort((left, right) => left[0] - right[0]);
}

export function readHtmlRenderReference(value: unknown): HtmlRenderReference | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const id = record.id ?? record.attachmentId;
  const title = record.title;
  const height = record.height;
  if (
    !isHtmlRenderId(id) ||
    typeof title !== "string" ||
    typeof height !== "number" ||
    !Number.isFinite(height)
  ) {
    return undefined;
  }
  const heights = readMeasuredHeights(record.heights);
  return {
    id,
    title: title.trim().slice(0, HTML_RENDER_MAX_TITLE_LENGTH) || "可视化页面",
    height: clampHtmlRenderHeight(height),
    ...(heights ? { heights } : {}),
  };
}

export function htmlRenderReferencesEqual(
  left: HtmlRenderReference,
  right: HtmlRenderReference,
): boolean {
  const leftHeights = left.heights ?? [];
  const rightHeights = right.heights ?? [];
  return (
    left.id === right.id &&
    left.title === right.title &&
    left.height === right.height &&
    leftHeights.length === rightHeights.length &&
    leftHeights.every(
      ([width, height], index) =>
        rightHeights[index]?.[0] === width && rightHeights[index]?.[1] === height,
    )
  );
}

function measuredHeight(
  heights: NonNullable<HtmlRenderReference["heights"]>,
  width: number,
): number {
  const above = heights.findIndex(([measuredWidth]) => measuredWidth >= width);
  const high = above === -1 ? heights.length - 1 : above;
  const low = heights[high]?.[0] === width ? high : Math.max(0, high - 1);
  return Math.max(heights[low]?.[1] ?? 320, heights[high]?.[1] ?? 320);
}

export function htmlRenderFrameHeight(
  reference: HtmlRenderReference,
  width: number,
  contentHeight?: number,
): number {
  if (contentHeight !== undefined && Number.isFinite(contentHeight) && contentHeight > 0) {
    return Math.min(
      HTML_RENDER_MAX_FIT_HEIGHT,
      Math.max(HTML_RENDER_MIN_HEIGHT, Math.ceil(contentHeight)),
    );
  }
  const heights = reference.heights;
  if (!heights || heights.length === 0) {
    return clampHtmlRenderHeight(reference.height);
  }
  const cap =
    measuredHeight(heights, HTML_RENDER_COLUMN_WIDTH) > reference.height
      ? reference.height
      : HTML_RENDER_MAX_HEIGHT;
  return clampHtmlRenderHeight(Math.min(cap, measuredHeight(heights, width)));
}

export function htmlRenderFileName(title: string): string {
  const name = title
    .replace(/[\\/:*?"<>|\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)
    .replace(/\p{Surrogate}$/u, "")
    .trim();
  return `${name || "Page"}.html`;
}

export function isHtmlRenderToolName(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  return (
    normalized === HTML_RENDER_TOOL_NAME ||
    normalized === `${CCA_UI_MCP_SERVER_NAME}/${HTML_RENDER_TOOL_NAME}` ||
    normalized === `mcp__${CCA_UI_MCP_SERVER_NAME}__${HTML_RENDER_TOOL_NAME}`
  );
}

export function isHtmlPreviewToolName(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  return (
    normalized === HTML_PREVIEW_TOOL_NAME ||
    normalized === `${CCA_UI_MCP_SERVER_NAME}/${HTML_PREVIEW_TOOL_NAME}` ||
    normalized === `mcp__${CCA_UI_MCP_SERVER_NAME}__${HTML_PREVIEW_TOOL_NAME}`
  );
}

function tryParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function readFromEnvelope(value: unknown): HtmlRenderReference | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const direct = readHtmlRenderReference(record.htmlRender);
  if (direct) return direct;

  // Codex mcpToolCall completion item wraps MCP tool output inside `result.content[{ type: "text", text }]`.
  if (record.result && typeof record.result === "object") {
    const nested = readFromEnvelope(record.result);
    if (nested) return nested;
  }
  if (Array.isArray(record.content)) {
    for (const block of record.content) {
      if (block && typeof block === "object") {
        const text = (block as Record<string, unknown>).text;
        if (typeof text === "string") {
          const parsed = tryParseJson(text);
          const found = readFromEnvelope(parsed);
          if (found) return found;
        }
      }
    }
  }
  return undefined;
}

export function extractHtmlRenderFromToolOutput(
  toolName: string,
  result: string | undefined,
): HtmlRenderReference | undefined {
  if (!result || !isHtmlRenderToolName(toolName)) return undefined;
  const parsed = tryParseJson(result);
  return readFromEnvelope(parsed);
}

export const HTML_RENDER_DEFAULT_LIGHT_THEME: HtmlRenderTheme = {
  appearance: "light",
  variables: {
    "--background": "#ffffff",
    "--foreground": "#0f1115",
    "--muted": "#f4f5f7",
    "--muted-foreground": "#61666b",
    "--card": "#ffffff",
    "--card-foreground": "#0f1115",
    "--popover": "#ffffff",
    "--popover-foreground": "#0f1115",
    "--secondary": "#f4f5f7",
    "--secondary-foreground": "#171717",
    "--border": "#e4e4e7",
    "--input": "#e4e4e7",
    "--ring": "#3b82f6",
    "--primary": "#171717",
    "--primary-foreground": "#fafafa",
    "--accent": "#4176e6",
    "--accent-foreground": "#ffffff",
    "--accent-surface": "#edf3fe",
    "--accent-surface-foreground": "#1d4ed8",
    "--destructive": "#dc2626",
    "--destructive-foreground": "#ffffff",
    "--destructive-surface": "#fef2f2",
    "--warning": "#d97706",
    "--warning-foreground": "#ffffff",
    "--warning-surface": "#fffbeb",
    "--success": "#10b981",
    "--success-foreground": "#047857",
    "--info": "#3b82f6",
    "--info-foreground": "#1d4ed8",
    "--code-background": "#f9fafb",
    "--code-foreground": "#0f1115",
    "--chart-1": "#4176e6",
    "--chart-2": "#0d9488",
    "--chart-3": "#d97706",
    "--chart-4": "#9333ea",
    "--chart-5": "#e11d48",
    "--chart-6": "#65a30d",
    "--radius": "0.625rem",
    "--font-sans":
      '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif',
    "--font-mono":
      '"SF Mono", "JetBrains Mono", Menlo, Consolas, "Liberation Mono", monospace',
  },
};

export const HTML_RENDER_DEFAULT_DARK_THEME: HtmlRenderTheme = {
  appearance: "dark",
  variables: {
    "--background": "#151517",
    "--foreground": "#f9fafb",
    "--muted": "#2b2b2b",
    "--muted-foreground": "#adb2b8",
    "--card": "#242424",
    "--card-foreground": "#f9fafb",
    "--popover": "#242424",
    "--popover-foreground": "#f9fafb",
    "--secondary": "#2b2b2b",
    "--secondary-foreground": "#f9fafb",
    "--border": "#343434",
    "--input": "#3a3a3a",
    "--ring": "#7aaaff",
    "--primary": "#ededed",
    "--primary-foreground": "#171717",
    "--accent": "#7aaaff",
    "--accent-foreground": "#0f1115",
    "--accent-surface": "#253147",
    "--accent-surface-foreground": "#93c5fd",
    "--destructive": "#ef4444",
    "--destructive-foreground": "#ffffff",
    "--destructive-surface": "#3b1d1d",
    "--warning": "#f59e0b",
    "--warning-foreground": "#0f1115",
    "--warning-surface": "#3b2c13",
    "--success": "#10b981",
    "--success-foreground": "#34d399",
    "--info": "#3b82f6",
    "--info-foreground": "#60a5fa",
    "--code-background": "#1b1b1c",
    "--code-foreground": "#f9fafb",
    "--chart-1": "#7aaaff",
    "--chart-2": "#2dd4bf",
    "--chart-3": "#fbbf24",
    "--chart-4": "#c084fc",
    "--chart-5": "#fb7185",
    "--chart-6": "#a3e635",
    "--radius": "0.625rem",
    "--font-sans":
      '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif',
    "--font-mono":
      '"SF Mono", "JetBrains Mono", Menlo, Consolas, "Liberation Mono", monospace',
  },
};

export const HTML_RENDER_THEME_GUIDE = [
  "Use theme CSS variables on :root instead of hardcoded light/dark colors:",
  "--background, --foreground, --muted, --muted-foreground, --card, --card-foreground, --popover, --secondary, --border, --input, --ring, --primary, --accent, --destructive, --warning, --success, --info, --code-background,",
  "--chart-1 to --chart-6, --radius, --font-sans, --font-mono.",
  "The host base stylesheet already sets background, text color, and fonts.",
].join(" ");

export const HTML_RENDER_LAYOUT_GUIDE = [
  `Frame width matches the reply column (~${HTML_RENDER_COLUMN_WIDTH}px desktop, ~360px mobile) on the thread background.`,
  "Leave html, body, and the outer container without a page background, outer card border, banner title, or outer side padding.",
  "The host adds an 8px html gutter for focus rings and shadows; use fluid widths inside.",
  "Inner cards that need contrast should use var(--card), 16px padding, and var(--radius) border radius. Give charts explicit pixel heights.",
  "Let content determine height. Do not use vh/vb/vmax units or height:100% on html/body (rejected to prevent resize loops).",
].join(" ");

const HOST_CONTEXT_CHANGED_METHOD = "ui/notifications/host-context-changed";
const OPEN_LINK_METHOD = "ui/open-link";
const SIZE_CHANGED_METHOD = "ui/notifications/size-changed";
const OPEN_IMAGE_METHOD = "cca/notifications/open-image";
const THEME_FRAGMENT_KEY = "cca-theme";
const CONTAIN_SCROLL_FRAGMENT_KEY = "cca-contain-scroll";

export const HTML_RENDER_CONTAIN_SCROLL_FRAGMENT = `&${CONTAIN_SCROLL_FRAGMENT_KEY}`;

export function htmlRenderThemeFragment(theme: HtmlRenderTheme): string {
  return `#${THEME_FRAGMENT_KEY}=${encodeURIComponent(JSON.stringify(theme))}`;
}

export function htmlRenderThemeMessage(theme: HtmlRenderTheme) {
  return {
    jsonrpc: "2.0" as const,
    method: HOST_CONTEXT_CHANGED_METHOD,
    params: { theme: theme.appearance, styles: { variables: theme.variables } },
  };
}

export function htmlRenderResult(id: string | number) {
  return { jsonrpc: "2.0" as const, id, result: {} };
}

export function readHtmlRenderContentHeight(data: unknown): number | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== SIZE_CHANGED_METHOD) return undefined;
  const height =
    typeof params === "object" && params !== null
      ? (params as { height?: unknown }).height
      : undefined;
  return typeof height === "number" && Number.isFinite(height) && height > 0 ? height : undefined;
}

export function readHtmlRenderLinkRequest(data: unknown):
  | {
      readonly id: string | number;
      readonly url: string;
      readonly metaKey: boolean;
      readonly ctrlKey: boolean;
    }
  | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, id, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== OPEN_LINK_METHOD) return undefined;
  if (typeof id !== "string" && typeof id !== "number") return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { url, metaKey, ctrlKey } = params as Record<string, unknown>;
  return typeof url === "string" && /^https?:\/\//i.test(url)
    ? { id, url, metaKey: metaKey === true, ctrlKey: ctrlKey === true }
    : undefined;
}

function readHtmlRenderImage(src: unknown, name: unknown): HtmlRenderImage | undefined {
  if (typeof src !== "string" || !/^(?:https?:\/\/|data:image\/)/i.test(src)) return undefined;
  const trimmed = typeof name === "string" ? name.trim() : "";
  const last = trimmed.charCodeAt(HTML_RENDER_MAX_TITLE_LENGTH - 1);
  const end = HTML_RENDER_MAX_TITLE_LENGTH - (last >= 0xd800 && last <= 0xdbff ? 1 : 0);
  const label = trimmed.slice(0, end);
  return { src, name: label || "图片" };
}

export function readHtmlRenderImageRequest(
  data: unknown,
): { readonly images: ReadonlyArray<HtmlRenderImage>; readonly index: number } | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== OPEN_IMAGE_METHOD) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { src, name, images, index } = params as Record<string, unknown>;
  const clicked = readHtmlRenderImage(src, name);
  if (!clicked) return undefined;
  const gallery: HtmlRenderImage[] = [];
  let at = -1;
  if (Array.isArray(images)) {
    images.forEach((entry: unknown, position) => {
      if (typeof entry !== "object" || entry === null) return;
      const image = readHtmlRenderImage(
        (entry as Record<string, unknown>).src,
        (entry as Record<string, unknown>).name,
      );
      if (!image) return;
      if (position === index) at = gallery.length;
      gallery.push(image);
    });
  }
  return at >= 0 && gallery[at]?.src === clicked.src
    ? { images: gallery, index: at }
    : { images: [clicked], index: 0 };
}

const BASE_CSS =
  "html{box-sizing:border-box;padding:8px;background:var(--background);color:var(--foreground);font-family:var(--font-sans);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;scrollbar-width:none}" +
  "html::-webkit-scrollbar{display:none}body{margin:0}code,kbd,pre,samp{font-family:var(--font-mono)}" +
  ":where(:focus-visible){outline:2px solid var(--ring)}:focus-visible{outline-width:2px!important;outline-offset:-2px!important}" +
  ":where(img:not(a[href] img,button img)){cursor:zoom-in}";

function rootRule(theme: HtmlRenderTheme): string {
  const declarations = Object.entries(theme.variables)
    .map(([name, value]) => `${name}:${value};`)
    .join("");
  return `:root{color-scheme:${theme.appearance};${declarations}}`;
}

const CONTAINED_SCROLL_INTO_VIEW = `Element.prototype.scrollIntoView=function(v){var o=v!==null&&(typeof v==="object"||typeof v==="function")?v:{block:v===undefined||v===null||v?"start":"end"},B=o.block||"start",I=o.inline||"nearest",H=o.behavior||"auto",m=function(z){return parseFloat(z)||0;},g=getComputedStyle(this),r=this.getBoundingClientRect(),t=r.top-m(g.scrollMarginTop),b=r.bottom+m(g.scrollMarginBottom),l=r.left-m(g.scrollMarginLeft),R=r.right+m(g.scrollMarginRight),x=0,y=0,e=this,f=g.position==="fixed",d=function(a,z,lo,hi,k){var L=z-a>hi-lo;return k==="start"?a-lo:k==="end"?z-hi:k==="center"?(a+z-lo-hi)/2:a<lo&&z>hi?0:a<lo?L?z-hi:a-lo:z>hi?L?a-lo:z-hi:0;},w=function(top,left,c,s,go){var p=function(n){return m(s["scrollPadding"+n]);},n=s.direction==="rtl"?c.clientWidth-c.scrollWidth:0,dy=d(t-y,b-y,top+p("Top"),top+c.clientHeight-p("Bottom"),B),dx=d(l-x,R-x,left+p("Left"),left+c.clientWidth-p("Right"),I);dy=Math.max(-c.scrollTop,Math.min(c.scrollHeight-c.clientHeight-c.scrollTop,dy));dx=Math.max(n-c.scrollLeft,Math.min(n+c.scrollWidth-c.clientWidth-c.scrollLeft,dx));if(dx||dy)go({left:dx,top:dy,behavior:H});x+=dx;y+=dy;},u=document.scrollingElement||document.documentElement;while(!f){e=e.parentElement||(e.getRootNode&&e.getRootNode().host);if(!e)break;if(e===u||e===document.documentElement)continue;var h=getComputedStyle(document.documentElement),s=getComputedStyle(e),c=e.getBoundingClientRect();if(e===document.body&&h.overflowX+h.overflowY==="visiblevisible")continue;if(/auto|scroll|hidden/.test(s.overflowX+s.overflowY))w(c.top+e.clientTop,c.left+e.clientLeft,e,s,e.scrollBy.bind(e));f=s.position==="fixed";}if(!f)w(0,0,u,getComputedStyle(u),window.scrollBy.bind(window));};`;

const BOOTSTRAP_SCRIPT = `(function(){var s=document.getElementById("cca-theme"),n=0,P=/[#&]${CONTAIN_SCROLL_FRAGMENT_KEY}(?:&|$)/.test(location.hash);if(!s)return;var b=${JSON.stringify(BASE_CSS)};function a(t){if(!t||typeof t!=="object"||!t.variables||typeof t.variables!=="object")return;var c=":root{color-scheme:"+(t.appearance==="light"?"light":"dark")+";";for(var k in t.variables){if(/^--[a-z0-9-]+$/.test(k))c+=k+":"+String(t.variables[k]).replace(/[;{}<>]/g,"")+";";}s.textContent=c+"}"+b;}try{var m=/[#&]${THEME_FRAGMENT_KEY}=([^&]*)/.exec(location.hash);if(m){a(JSON.parse(decodeURIComponent(m[1])));history.replaceState(history.state,"",location.pathname+location.search);}}catch(e){}window.addEventListener("message",function(e){var d=e.data,p=d&&d.params;if(d&&d.jsonrpc==="2.0"&&d.method===${JSON.stringify(HOST_CONTEXT_CHANGED_METHOD)}&&p&&p.styles)a({appearance:p.theme,variables:p.styles.variables});});document.addEventListener("click",function(e){var l=e.isTrusted?e.composedPath().find(function(t){return t&&t.matches&&t.matches("a[href]");}):null,u;if(!l)return;try{u=new URL(l.getAttribute("href"),document.baseURI);}catch(x){return;}if(!/^https?:$/.test(u.protocol)||u.href.split("#")[0]===location.href.split("#")[0])return;if(window.parent!==window){e.preventDefault();window.parent.postMessage({jsonrpc:"2.0",id:"cca-link-"+(++n),method:${JSON.stringify(OPEN_LINK_METHOD)},params:{url:u.href,metaKey:e.metaKey,ctrlKey:e.ctrlKey}},"*");}else{l.setAttribute("target","_blank");l.setAttribute("rel","noopener");}},true);if(window.parent!==window){if(P){${CONTAINED_SCROLL_INTO_VIEW}}var h,o,z=function(){var r=document.documentElement,v=Math.ceil(r.scrollHeight>r.clientHeight?r.scrollHeight:r.getBoundingClientRect().height);if(v===h)return;h=v;window.parent.postMessage({jsonrpc:"2.0",method:${JSON.stringify(SIZE_CHANGED_METHOD)},params:{height:v}},"*");};if(window.ResizeObserver){o=new ResizeObserver(z);o.observe(document.documentElement);}document.addEventListener("DOMContentLoaded",function(){if(o&&document.body)o.observe(document.body);z();});window.addEventListener("load",z);window.addEventListener("click",function(e){var t=e.composedPath()[0],u;if(!e.isTrusted||e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||!t||t.tagName!=="IMG"||t.closest("a[href],button"))return;u=t.currentSrc||t.src;if(u)setTimeout(function(){var g=[],i=-1;if(e.defaultPrevented)return;Array.prototype.forEach.call(document.images,function(m){var v=m.currentSrc||m.src;if(!v||m.closest("a[href],button"))return;if(m===t)i=g.length;g.push({src:v,name:m.alt||m.title||""});});window.parent.postMessage({jsonrpc:"2.0",method:${JSON.stringify(OPEN_IMAGE_METHOD)},params:{src:u,name:t.alt||t.title||"",images:g,index:i}},"*");});});}})();`;

function bootstrapMarkup(markup: string): string {
  const defaultCss = `${rootRule(HTML_RENDER_DEFAULT_DARK_THEME)}@media (prefers-color-scheme: light){${rootRule(HTML_RENDER_DEFAULT_LIGHT_THEME)}}${BASE_CSS}`;
  return [
    /<meta\s[^<>]*charset/i.test(markup.slice(0, 4096)) ? "" : '<meta charset="utf-8">',
    /<meta\s(?:[^"'<>]|"[^"]*"|'[^']*')*name\s*=\s*["']?viewport/i.test(markup)
      ? ""
      : '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style id="cca-theme">${defaultCss}</style>`,
    `<script>${BOOTSTRAP_SCRIPT}</script>`,
  ].join("");
}

function blankNonMarkup(html: string): string {
  const scan = html.replace(
    /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)|<plaintext\b[\s\S]*$/gi,
    (match) => " ".repeat(match.length),
  );
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let at = 0;
  for (const match of scan.matchAll(/<(\/?)template(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/gi)) {
    if (!match[1]) {
      if (depth++ === 0) start = match.index;
    } else if (depth > 0 && --depth === 0) {
      const end = match.index + match[0].length;
      parts.push(scan.slice(at, start), " ".repeat(end - start));
      at = end;
    }
  }
  if (depth > 0) {
    parts.push(scan.slice(at, start), " ".repeat(scan.length - start));
    at = scan.length;
  }
  parts.push(scan.slice(at));
  return parts.join("");
}

export function injectHtmlRenderBootstrap(html: string): string {
  const scan = blankNonMarkup(html);
  const markup = bootstrapMarkup(scan);
  const headOpen = /<head(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (headOpen) {
    const at = headOpen.index + headOpen[0].length;
    return html.slice(0, at) + markup + html.slice(at);
  }
  const htmlOpen = /<html(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (htmlOpen) {
    const at = htmlOpen.index + htmlOpen[0].length;
    return `${html.slice(0, at)}<head>${markup}</head>${html.slice(at)}`;
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) {
    const at = doctype[0].length;
    return `${html.slice(0, at)}<head>${markup}</head>${html.slice(at)}`;
  }
  return `<!doctype html><head>${markup}</head>${html}`;
}
