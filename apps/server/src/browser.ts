import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { lookup } from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { defineTool, type Tool } from "@github/copilot-sdk";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { DATA_DIR } from "./env.js";
import { blockedResolvedAddress } from "./networkPolicy.js";

const SCREEN = process.env.BROWSER_SCREEN?.trim() || "1280x900x24";
const START_TIMEOUT_MS = 20_000;
const STOP_WAIT_MS = 2_000;
const VNC_TICKET_TTL_MS = 60_000;
const ALLOW_PRIVATE_NETWORK = process.env.BROWSER_ALLOW_PRIVATE_NETWORK === "true";
const BROWSER_THREAD_ID = /^[A-Za-z0-9-]{1,100}$/;
export const NOVNC_ROOT = process.env.NOVNC_ROOT?.trim() || "/usr/share/novnc";
export const BROWSERS_DIR = path.join(DATA_DIR, "browsers");

const BROWSER_CACHE_RELATIVE_PATHS = [
  "BrowserMetrics",
  "BrowserMetrics-spare.pma",
  "component_crx_cache",
  "extensions_crx_cache",
  "Crashpad",
  "GrShaderCache",
  "GraphiteDawnCache",
  "ShaderCache",
  "OnDeviceHeadSuggestModel",
  "OptGuideOnDeviceModel",
  "OptimizationGuidePredictionModels",
  "Subresource Filter",
  "SafetyTips",
  "Safe Browsing",
  "ZxcvbnData",
  "screen_ai",
  "WasmTtsEngine",
  "soda",
  "soda_libs",
  "WidevineCdm",
  "MEIPreload",
  "PKIMetadata",
  "hyphen-data",
  "OriginTrials",
  "PrivacySandboxAttestationsPreloaded",
  "FirstPartySetsPreloaded",
  path.join("Default", "Cache"),
  path.join("Default", "Code Cache"),
  path.join("Default", "GPUCache"),
  path.join("Default", "DawnCache"),
  path.join("Default", "DawnGraphiteCache"),
  path.join("Default", "DawnWebGPUCache"),
  path.join("Default", "Service Worker", "CacheStorage"),
  path.join("Default", "Service Worker", "ScriptCache"),
] as const;

export function browserProfileDir(threadId: string, root = BROWSERS_DIR): string {
  if (!BROWSER_THREAD_ID.test(threadId)) throw new Error("无效的浏览器会话标识");
  return path.join(root, threadId);
}

export function chromiumLaunchArgs(display: string, cdpPort: number, profileDir: string): string[] {
  return [
    `--display=${display}`,
    `--remote-debugging-port=${cdpPort}`,
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${profileDir}`,
    "--window-size=1280,900",
    "--window-position=0,0",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-component-update",
    "--disable-background-networking",
    "--disable-breakpad",
    "--disable-crash-reporter",
    "--metrics-recording-only",
    "--disable-features=OptimizationHints,MediaRouter,DialMediaRouteProvider,Translate",
    "--disk-cache-size=20971520",
    "--media-cache-size=10485760",
    "about:blank",
  ];
}

/**
 * 清理 Chromium 用户目录中的指标、组件下载缓存与网页缓存，保留 Cookies/LocalStorage 等登录态。
 * 调用方需确保对应浏览器进程已停止。
 */
export function pruneBrowserProfileCaches(profileDir: string): { removedPaths: number } {
  let removedPaths = 0;
  if (!fs.existsSync(profileDir)) return { removedPaths };
  for (const relative of BROWSER_CACHE_RELATIVE_PATHS) {
    const target = path.join(profileDir, relative);
    if (!fs.existsSync(target)) continue;
    try {
      fs.rmSync(target, { recursive: true, force: true });
      removedPaths += 1;
    } catch {
      // 忽略偶发文件占用，下次维护周期继续清理
    }
  }
  return { removedPaths };
}

export function removeBrowserProfile(threadId: string, root = BROWSERS_DIR): boolean {
  const profileDir = browserProfileDir(threadId, root);
  if (!fs.existsSync(profileDir)) return false;
  fs.rmSync(profileDir, { recursive: true, force: true });
  return true;
}

export type BrowserAction = "navigate" | "inspect" | "click" | "type" | "press" | "scroll" | "back" | "forward" | "reload";

export interface BrowserUseArgs {
  action: BrowserAction;
  url?: string;
  ref?: string;
  selector?: string;
  text?: string;
  key?: string;
  direction?: "up" | "down";
}

export interface BrowserStatus {
  enabled: boolean;
  ready: boolean;
  starting: boolean;
  error?: string;
}

export interface BrowserInspectResult {
  url: string;
  title: string;
  elements: Array<{ ref: string; tag: string; text: string; type?: string }>;
  text: string;
}

interface VncTicket {
  threadId: string;
  username: string;
  expiresAt: number;
}

function executable(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (candidate.includes("/") && fs.existsSync(candidate)) return candidate;
    const found = process.env.PATH?.split(path.delimiter)
      .map((directory) => path.join(directory, candidate))
      .find((file) => fs.existsSync(file));
    if (found) return found;
  }
  return null;
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("无法分配浏览器端口")));
        return;
      }
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

async function waitForUrl(url: string) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }
  throw new Error(`浏览器启动超时: ${lastError instanceof Error ? lastError.message : url}`);
}

export async function assertSafeBrowserUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("浏览器地址无效");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("仅支持不含凭据的 HTTP 或 HTTPS 地址");
  }
  if (ALLOW_PRIVATE_NETWORK) return url;
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = net.isIP(hostname)
    ? [hostname]
    : (await lookup(hostname, { all: true, verbatim: true }).catch(() => [])).map(({ address }) => address);
  if (!addresses.length || blockedResolvedAddress(hostname, addresses)) {
    throw new Error("浏览器默认禁止访问本机、内网和元数据地址");
  }
  return url;
}

export interface BrowserController {
  readonly enabled: boolean;
  status(): BrowserStatus;
  start(): Promise<void>;
  runAction(args: BrowserUseArgs): Promise<BrowserInspectResult>;
  vncWebSocketPort?(): number;
  stop(): Promise<void>;
}

export class BrowserManager implements BrowserController {
  private processes = new Map<ChildProcess, string>();
  private expectedStops = new WeakSet<ChildProcess>();
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private starting: Promise<void> | null = null;
  private stopping = false;
  private error: string | undefined;
  private operation = Promise.resolve();
  private webSocketPort: number | null = null;
  readonly enabled = process.env.BROWSER_ENABLED !== "false";

  constructor(private readonly threadId: string, private readonly slot: number) {}

  status(): BrowserStatus {
    return {
      enabled: this.enabled,
      ready: this.processes.size === 4 && this.browser?.isConnected() === true && this.webSocketPort !== null,
      starting: this.starting !== null,
      error: this.error,
    };
  }

  vncWebSocketPort(): number {
    if (!this.status().ready || this.webSocketPort === null) throw new Error(this.error || "浏览器未就绪");
    return this.webSocketPort;
  }

  async start() {
    if (!this.enabled) throw new Error("浏览器功能已禁用");
    if (this.status().ready) return;
    if (!this.starting) {
      this.starting = this.startProcesses().catch(async (error) => {
        this.error = error instanceof Error ? error.message : String(error);
        await this.stopProcesses();
        throw error;
      }).finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  private launch(command: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
    const name = path.basename(command);
    const child = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe"] });
    this.processes.set(child, name);
    child.stderr?.on("data", (chunk) => {
      const message = String(chunk).trim();
      if (message) console.error(`[browser:${this.threadId}:${name}] ${message}`);
    });
    child.once("error", (error) => this.handleProcessFailure(child, `${name} 启动失败: ${error.message}`));
    child.once("exit", (code, signal) => {
      this.processes.delete(child);
      if (!this.expectedStops.has(child) && !this.stopping) {
        this.handleProcessFailure(child, `${name} 意外退出 (${signal ?? code ?? "unknown"})`);
      }
    });
  }

  private handleProcessFailure(_child: ChildProcess, message: string) {
    if (this.stopping) return;
    this.error = message;
    void this.stopProcesses();
  }

  private async startProcesses() {
    await this.stopProcesses();
    const xvfb = executable(["Xvfb"]);
    const chrome = executable([process.env.BROWSER_EXECUTABLE_PATH?.trim() || "", "chromium", "chromium-browser", "google-chrome"].filter(Boolean));
    const x11vnc = executable(["x11vnc"]);
    const websockify = executable(["websockify"]);
    const missing = [!xvfb && "Xvfb", !chrome && "Chromium", !x11vnc && "x11vnc", !websockify && "websockify"].filter(Boolean);
    if (missing.length) throw new Error(`缺少浏览器运行依赖: ${missing.join(", ")}`);

    const display = `:${100 + this.slot}`;
    const [cdpPort, vncPort, webSocketPort] = await Promise.all([freePort(), freePort(), freePort()]);
    const profileDir = browserProfileDir(this.threadId);
    fs.mkdirSync(profileDir, { recursive: true });
    this.launch(xvfb!, [display, "-screen", "0", SCREEN, "-ac", "-nolisten", "tcp"]);
    await delay(500);
    this.launch(chrome!, chromiumLaunchArgs(display, cdpPort, profileDir), { ...process.env, DISPLAY: display });
    this.launch(x11vnc!, ["-display", display, "-nopw", "-shared", "-forever", "-localhost", "-rfbport", String(vncPort)]);
    this.launch(websockify!, [`127.0.0.1:${webSocketPort}`, `127.0.0.1:${vncPort}`]);

    await waitForUrl(`http://127.0.0.1:${cdpPort}/json/version`);
    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    this.context = this.browser.contexts()[0] ?? await this.browser.newContext();
    await this.context.route("**/*", async (route) => {
      const requestUrl = route.request().url();
      if (!requestUrl.startsWith("http://") && !requestUrl.startsWith("https://")) return route.continue();
      try {
        await assertSafeBrowserUrl(requestUrl);
        await route.continue();
      } catch {
        await route.abort("blockedbyclient");
      }
    });
    this.page = this.context.pages()[0] ?? await this.context.newPage();
    this.webSocketPort = webSocketPort;
    this.error = undefined;
    console.log(`[cca] browser ready for thread ${this.threadId} on ${display}`);
  }

  async run<T>(operation: (page: Page) => Promise<T>): Promise<T> {
    const pending = this.operation.then(async () => {
      await this.start();
      if (!this.page || !this.status().ready) throw new Error(this.error || "浏览器未就绪");
      return operation(this.page);
    });
    this.operation = pending.then(() => undefined, () => undefined);
    return pending;
  }

  private async stopProcesses() {
    this.stopping = true;
    const browser = this.browser;
    this.browser = null;
    this.context = null;
    this.page = null;
    this.webSocketPort = null;
    if (browser) await browser.close().catch(() => undefined);
    const children = [...this.processes.keys()].reverse();
    const exits: Promise<void>[] = [];
    for (const child of children) {
      this.expectedStops.add(child);
      if (child.pid && child.exitCode === null) {
        exits.push(new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (child.exitCode === null) child.kill("SIGKILL");
            resolve();
          }, STOP_WAIT_MS);
          timer.unref();
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        }));
        child.kill("SIGTERM");
      }
    }
    if (exits.length) await Promise.all(exits);
    this.processes.clear();
    this.stopping = false;
  }

  async runAction(args: BrowserUseArgs): Promise<BrowserInspectResult> {
    return this.run((page) => runPlaywrightAction(page, args));
  }

  async stop() {
    await this.stopProcesses();
    try {
      pruneBrowserProfileCaches(browserProfileDir(this.threadId));
    } catch {
      // 忽略测试中非标准 threadId 或清理异常
    }
  }
}

export class BrowserPool {
  private managers = new Map<string, BrowserController>();
  private tickets = new Map<string, VncTicket>();
  private nextSlot = 0;

  forThread(threadId: string): BrowserController {
    let manager = this.managers.get(threadId);
    if (!manager) {
      manager = new BrowserManager(threadId, this.nextSlot++);
      this.managers.set(threadId, manager);
    }
    return manager;
  }

  issueTicket(threadId: string, username: string): string {
    const ticket = crypto.randomUUID();
    this.tickets.set(ticket, { threadId, username, expiresAt: Date.now() + VNC_TICKET_TTL_MS });
    return ticket;
  }

  consumeTicket(ticket: string): VncTicket | null {
    const value = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    return value && value.expiresAt >= Date.now() ? value : null;
  }

  activeThreadIds(): string[] {
    const active: string[] = [];
    for (const [threadId, manager] of this.managers) {
      const state = manager.status();
      if (state.ready || state.starting) active.push(threadId);
    }
    return active;
  }

  async stopThread(threadId: string) {
    const manager = this.managers.get(threadId);
    this.managers.delete(threadId);
    if (manager) await manager.stop();
    for (const [ticket, value] of this.tickets) if (value.threadId === threadId) this.tickets.delete(ticket);
  }

  async deleteThread(threadId: string) {
    await this.stopThread(threadId);
    try {
      removeBrowserProfile(threadId);
    } catch (error) {
      console.warn(`[cca] remove browser profile failed thread=${threadId}`, error);
    }
  }

  async stop() {
    await Promise.all([...this.managers.values()].map((manager) => manager.stop()));
    this.managers.clear();
    this.tickets.clear();
  }
}

async function inspectPage(page: Page) {
  const elements = await page.locator("a,button,input,textarea,select,[role=button],[contenteditable=true]").evaluateAll((nodes) =>
    nodes.slice(0, 150).map((node, index) => {
      const element = node as HTMLElement;
      const ref = `e${index + 1}`;
      element.dataset.ccaRef = ref;
      return { ref, tag: element.tagName.toLowerCase(), text: (element.innerText || element.getAttribute("aria-label") || element.getAttribute("placeholder") || "").trim().slice(0, 200), type: element.getAttribute("type") || undefined };
    }),
  );
  return { url: page.url(), title: await page.title(), elements, text: (await page.locator("body").innerText()).trim().slice(0, 8_000) };
}

function targetSelector(args: BrowserUseArgs) {
  if (args.ref?.trim()) return `[data-cca-ref="${args.ref.trim().replaceAll('"', '\\"')}"]`;
  if (args.selector?.trim()) return args.selector.trim();
  throw new Error("click/type 操作需要 ref 或 selector");
}

async function runPlaywrightAction(page: Page, args: BrowserUseArgs): Promise<BrowserInspectResult> {
  switch (args.action) {
    case "navigate": {
      if (!args.url?.trim()) throw new Error("navigate 需要 url");
      const url = await assertSafeBrowserUrl(args.url.trim());
      await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 30_000 });
      break;
    }
    case "inspect": break;
    case "click": await page.locator(targetSelector(args)).click({ timeout: 10_000 }); break;
    case "type": await page.locator(targetSelector(args)).fill(args.text ?? "", { timeout: 10_000 }); break;
    case "press": await page.keyboard.press(args.key?.trim() || "Enter"); break;
    case "scroll": await page.mouse.wheel(0, args.direction === "up" ? -700 : 700); break;
    case "back": await page.goBack({ waitUntil: "domcontentloaded" }); break;
    case "forward": await page.goForward({ waitUntil: "domcontentloaded" }); break;
    case "reload": await page.reload({ waitUntil: "domcontentloaded" }); break;
  }
  return inspectPage(page);
}

export function createBrowserUseTool(manager: BrowserController): Tool<BrowserUseArgs> {
  return defineTool<BrowserUseArgs>("browser_use", {
    description: "操作当前会话专属的可视化 Chromium 浏览器。先 inspect 获取页面内容和元素 ref,再使用 ref 点击或输入。",
    parameters: {
      type: "object", required: ["action"], properties: {
        action: { type: "string", enum: ["navigate", "inspect", "click", "type", "press", "scroll", "back", "forward", "reload"] },
        url: { type: "string", description: "navigate 的目标 URL" }, ref: { type: "string", description: "inspect 返回的元素 ref" },
        selector: { type: "string", description: "可选 CSS selector" }, text: { type: "string", description: "type 输入的文本" },
        key: { type: "string", description: "press 的按键,如 Enter、Tab、Control+A" }, direction: { type: "string", enum: ["up", "down"], description: "scroll 方向" },
      },
    } as const,
    defer: "never",
    handler: (args) => manager.runAction(args),
  });
}

export const browserPool = new BrowserPool();
