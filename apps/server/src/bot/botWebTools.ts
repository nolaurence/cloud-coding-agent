import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchResponse {
  provider: "tavily" | "brave" | "searxng" | "bing" | "duckduckgo";
  query: string;
  results: WebSearchResultItem[];
}

export interface WebFetchResponse {
  url: string;
  title?: string;
  content: string;
  truncated: boolean;
}

const DEFAULT_MAX_RESULTS = 6;
const MAX_RESULTS_LIMIT = 10;
const DEFAULT_FETCH_MAX_CHARS = 10_000;
const MAX_FETCH_CHARS = 24_000;
const SEARCH_TIMEOUT_MS = 10_000;
const FETCH_TIMEOUT_MS = 12_000;
const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#([0-9]+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function extractReadableTextFromHtml(html: string): { title?: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1] ? stripTags(titleMatch[1]).slice(0, 200) : undefined;
  const cleaned = html
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<(?:br|p|div|li|tr|h[1-6]|section|article)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const text = decodeHtmlEntities(cleaned)
    .replace(/[ \t\r]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { ...(title ? { title } : {}), text };
}

function isBlockedIp(address: string, allowFakeIp: boolean): boolean {
  const host = address.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  if (family === 4) {
    const [a = 0, b = 0] = host.split(".").map(Number);
    if (allowFakeIp && a === 198 && b >= 18 && b <= 19) return false;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224 ||
      (a === 198 && b >= 18 && b <= 19)
    );
  }
  if (family === 6) {
    const normalized = host.toLowerCase();
    if (normalized.startsWith("::ffff:")) {
      const mapped = normalized.slice(7);
      return isIP(mapped) === 4 ? isBlockedIp(mapped, allowFakeIp) : true;
    }
    if (allowFakeIp && normalized.startsWith("2001:2:")) return false;
    return (
      normalized === "::1" ||
      normalized === "::" ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      /^fe[89ab]/.test(normalized) ||
      normalized.startsWith("ff")
    );
  }
  return true;
}

async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new Error("URL 格式无效");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("仅支持 HTTP/HTTPS 链接");
  }
  if (url.username || url.password) {
    throw new Error("链接不能包含账号密码");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (hostname === "localhost" || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new Error("不允许访问本地或内网地址");
  }
  const literalFamily = isIP(hostname);
  if (literalFamily !== 0) {
    if (isBlockedIp(hostname, false)) {
      throw new Error("不允许访问非公网 IP 地址");
    }
    return url;
  }
  const records = await lookup(hostname, { all: true, verbatim: true });
  if (records.length === 0) throw new Error("域名无法解析");
  for (const record of records) {
    if (isBlockedIp(record.address, true)) {
      throw new Error("域名解析到非公网地址，已拒绝访问");
    }
  }
  return url;
}

async function searchWithTavily(
  queryText: string,
  maxResults: number,
  apiKey: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<WebSearchResponse> {
  const res = await fetchImpl("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: apiKey,
      query: queryText,
      max_results: maxResults,
      search_depth: "basic",
    }),
    signal: signal ?? AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
  const data = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };
  const results = (data.results ?? [])
    .filter((item) => item.url && item.title)
    .slice(0, maxResults)
    .map((item) => ({
      title: String(item.title ?? "").trim(),
      url: String(item.url ?? "").trim(),
      snippet: String(item.content ?? "").replace(/\s+/g, " ").trim().slice(0, 320),
    }));
  return { provider: "tavily", query: queryText, results };
}

async function searchWithBrave(
  queryText: string,
  maxResults: number,
  apiKey: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<WebSearchResponse> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(queryText)}&count=${maxResults}`;
  const res = await fetchImpl(url, {
    headers: { Accept: "application/json", "X-Subscription-Token": apiKey },
    signal: signal ?? AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Brave HTTP ${res.status}`);
  const data = (await res.json()) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
  };
  const results = (data.web?.results ?? [])
    .filter((item) => item.url && item.title)
    .slice(0, maxResults)
    .map((item) => ({
      title: String(item.title ?? "").trim(),
      url: String(item.url ?? "").trim(),
      snippet: stripTags(String(item.description ?? "")).slice(0, 320),
    }));
  return { provider: "brave", query: queryText, results };
}

async function searchWithSearxng(
  queryText: string,
  maxResults: number,
  baseUrl: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<WebSearchResponse> {
  const root = baseUrl.replace(/\/+$/, "");
  const res = await fetchImpl(
    `${root}/search?q=${encodeURIComponent(queryText)}&format=json`,
    {
      headers: { Accept: "application/json" },
      signal: signal ?? AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    },
  );
  if (!res.ok) throw new Error(`SearXNG HTTP ${res.status}`);
  const data = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };
  const results = (data.results ?? [])
    .filter((item) => item.url && item.title)
    .slice(0, maxResults)
    .map((item) => ({
      title: String(item.title ?? "").trim(),
      url: String(item.url ?? "").trim(),
      snippet: stripTags(String(item.content ?? "")).slice(0, 320),
    }));
  return { provider: "searxng", query: queryText, results };
}

export function parseBingRssXml(xml: string, maxResults: number): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRegex.exec(xml)) !== null && results.length < maxResults) {
    const block = match[1] ?? "";
    const title = stripTags(block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? "");
    const link = stripTags(block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? "");
    const desc = stripTags(block.match(/<description>([\s\S]*?)<\/description>/i)?.[1] ?? "");
    if (!title || !link || !/^https?:\/\//i.test(link)) continue;
    results.push({ title, url: link, snippet: desc.slice(0, 320) });
  }
  return results;
}

export function parseDuckDuckGoHtml(html: string, maxResults: number): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const linkRegex = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRegex = /<(?:a|div|span)[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;
  const snippets: string[] = [];
  let sm: RegExpExecArray | null;
  while ((sm = snippetRegex.exec(html)) !== null) {
    snippets.push(stripTags(sm[1] ?? ""));
  }
  let lm: RegExpExecArray | null;
  let index = 0;
  while ((lm = linkRegex.exec(html)) !== null && results.length < maxResults) {
    let href = decodeHtmlEntities(lm[1] ?? "").trim();
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    if (uddg?.[1]) {
      try {
        href = decodeURIComponent(uddg[1]);
      } catch {
        // keep original
      }
    }
    const title = stripTags(lm[2] ?? "");
    const snippet = (snippets[index] ?? "").slice(0, 320);
    index += 1;
    if (!title || !/^https?:\/\//i.test(href)) continue;
    results.push({ title, url: href, snippet });
  }
  return results;
}

async function searchWithBingRss(
  queryText: string,
  maxResults: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<WebSearchResponse> {
  const url = `https://www.bing.com/search?format=rss&q=${encodeURIComponent(queryText)}&count=${maxResults}`;
  const res = await fetchImpl(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/rss+xml, application/xml, text/xml" },
    signal: signal ?? AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Bing RSS HTTP ${res.status}`);
  const xml = await res.text();
  return {
    provider: "bing",
    query: queryText,
    results: parseBingRssXml(xml, maxResults),
  };
}

async function searchWithDuckDuckGo(
  queryText: string,
  maxResults: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<WebSearchResponse> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(queryText)}`;
  const res = await fetchImpl(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "text/html" },
    signal: signal ?? AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`DuckDuckGo HTTP ${res.status}`);
  const html = await res.text();
  return {
    provider: "duckduckgo",
    query: queryText,
    results: parseDuckDuckGoHtml(html, maxResults),
  };
}

export async function runBotWebSearch(
  queryText: string,
  options: {
    maxResults?: number;
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<WebSearchResponse> {
  const trimmed = queryText.trim();
  if (!trimmed) throw new Error("搜索关键词不能为空");
  const maxResults = Math.max(
    1,
    Math.min(Math.floor(options.maxResults ?? DEFAULT_MAX_RESULTS), MAX_RESULTS_LIMIT),
  );
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;

  const tavilyKey = env.TAVILY_API_KEY?.trim();
  if (tavilyKey) {
    try {
      return await searchWithTavily(trimmed, maxResults, tavilyKey, fetchImpl, options.signal);
    } catch {
      // fall through
    }
  }

  const braveKey = env.BRAVE_API_KEY?.trim();
  if (braveKey) {
    try {
      return await searchWithBrave(trimmed, maxResults, braveKey, fetchImpl, options.signal);
    } catch {
      // fall through
    }
  }

  const searxngUrl = env.SEARXNG_URL?.trim();
  if (searxngUrl) {
    try {
      return await searchWithSearxng(trimmed, maxResults, searxngUrl, fetchImpl, options.signal);
    } catch {
      // fall through
    }
  }

  // Zero-config fallback: Bing RSS -> DuckDuckGo HTML
  try {
    const bing = await searchWithBingRss(trimmed, maxResults, fetchImpl, options.signal);
    if (bing.results.length > 0) return bing;
  } catch {
    // fall through
  }

  return searchWithDuckDuckGo(trimmed, maxResults, fetchImpl, options.signal);
}

export async function runBotWebFetch(
  rawUrl: string,
  options: {
    maxChars?: number;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    skipDnsCheck?: boolean;
  } = {},
): Promise<WebFetchResponse> {
  const url = options.skipDnsCheck ? new URL(rawUrl.trim()) : await assertSafePublicUrl(rawUrl);
  const maxChars = Math.max(
    500,
    Math.min(Math.floor(options.maxChars ?? DEFAULT_FETCH_MAX_CHARS), MAX_FETCH_CHARS),
  );
  const fetchImpl = options.fetchImpl ?? fetch;

  const res = await fetchImpl(url.toString(), {
    method: "GET",
    redirect: "follow",
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "text/html, text/plain, application/json;q=0.9, */*;q=0.5",
    },
    signal: options.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`抓取网页失败 (HTTP ${res.status})`);
  }

  const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
  let rawText = "";
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_FETCH_BYTES) {
          chunks.push(value.slice(0, value.byteLength - (total - MAX_FETCH_BYTES)));
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(Math.min(total, MAX_FETCH_BYTES));
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    rawText = new TextDecoder().decode(merged);
  } else {
    rawText = await res.text();
  }

  let title: string | undefined;
  let text = rawText;
  if (contentType.includes("html") || /^\s*<!doctype\s+html|<html\b/i.test(rawText)) {
    const parsed = extractReadableTextFromHtml(rawText);
    title = parsed.title;
    text = parsed.text;
  } else {
    text = rawText.trim();
  }

  const truncated = text.length > maxChars;
  return {
    url: res.url || url.toString(),
    ...(title ? { title } : {}),
    content: truncated ? `${text.slice(0, maxChars)}…` : text,
    truncated,
  };
}
