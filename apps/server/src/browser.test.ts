import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Page } from "playwright-core";
import {
  BrowserPool,
  assertSafeBrowserUrl,
  chromiumLaunchArgs,
  createBrowserUseTool,
  pruneBrowserProfileCaches,
  removeBrowserProfile,
  BrowserManager,
} from "./browser.js";

function toolWithPage(page: Partial<Page>) {
  const manager = new BrowserManager("test", 0);
  manager.run = async <T>(operation: (activePage: Page) => Promise<T>) => operation(page as Page);
  return createBrowserUseTool(manager) as unknown as {
    handler: (args: Record<string, unknown>) => Promise<unknown>;
  };
}

test("browser navigate requires a URL", async () => {
  const tool = toolWithPage({});
  await assert.rejects(tool.handler({ action: "navigate" }), /需要 url/);
});

test("browser click requires an inspected ref or selector", async () => {
  const tool = toolWithPage({});
  await assert.rejects(tool.handler({ action: "click" }), /需要 ref 或 selector/);
});

test("browser press defaults to Enter", async () => {
  let pressed = "";
  const locator = (selector: string) => selector === "body"
    ? { innerText: async () => "page" }
    : { evaluateAll: async () => [] };
  const tool = toolWithPage({
    keyboard: { press: async (key: string) => { pressed = key; } } as Page["keyboard"],
    locator: locator as unknown as Page["locator"],
    url: () => "about:blank",
    title: async () => "Blank",
  });
  await tool.handler({ action: "press" });
  assert.equal(pressed, "Enter");
});

test("browser pool isolates managers by thread and consumes VNC tickets once", () => {
  const pool = new BrowserPool();
  assert.notEqual(pool.forThread("thread-a"), pool.forThread("thread-b"));
  assert.equal(pool.forThread("thread-a"), pool.forThread("thread-a"));

  const ticket = pool.issueTicket("thread-a", "alice");
  const consumed = pool.consumeTicket(ticket);
  assert.equal(consumed?.threadId, "thread-a");
  assert.equal(consumed?.username, "alice");
  assert.equal(typeof consumed?.expiresAt, "number");
  assert.equal(pool.consumeTicket(ticket), null);
});

test("browser pool rejects expired VNC tickets", () => {
  const pool = new BrowserPool();
  const now = Date.now;
  try {
    Date.now = () => 1_000;
    const ticket = pool.issueTicket("thread-a", "alice");
    Date.now = () => 62_000;
    assert.equal(pool.consumeTicket(ticket), null);
  } finally {
    Date.now = now;
  }
});

test("browser navigation blocks IPv4-mapped IPv6 loopback", async () => {
  await assert.rejects(assertSafeBrowserUrl("http://[::ffff:127.0.0.1]:8787"), /禁止访问/);
});

test("browser navigation blocks loopback and URL credentials", async () => {
  await assert.rejects(assertSafeBrowserUrl("http://127.0.0.1:8787"), /禁止访问/);
  await assert.rejects(assertSafeBrowserUrl("https://user:pass@example.com"), /不含凭据/);
});

test("browser navigation blocks Fake-IP literals but not private-looking metadata gaps", async () => {
  await assert.rejects(assertSafeBrowserUrl("http://198.18.0.1/"), /禁止访问/);
  await assert.rejects(assertSafeBrowserUrl("http://169.254.169.254/"), /禁止访问/);
});

test("chromium launch args disable component updates and cap disk caches", () => {
  const args = chromiumLaunchArgs(":100", 9222, "/tmp/profile");
  assert.ok(args.includes("--disable-component-update"));
  assert.ok(args.includes("--disable-background-networking"));
  assert.ok(args.includes("--disable-breakpad"));
  assert.ok(args.includes("--disable-crash-reporter"));
  assert.ok(args.includes("--disk-cache-size=20971520"));
  assert.ok(args.includes("--media-cache-size=10485760"));
});

test("browser cache pruning removes metrics and component caches while keeping cookies", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cca-browser-prune-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, "thread-1");
  fs.mkdirSync(path.join(profile, "BrowserMetrics"), { recursive: true });
  fs.writeFileSync(path.join(profile, "BrowserMetrics", "huge.pma"), "metrics");
  fs.mkdirSync(path.join(profile, "component_crx_cache"), { recursive: true });
  fs.writeFileSync(path.join(profile, "component_crx_cache", "pkg"), "crx");
  fs.mkdirSync(path.join(profile, "WasmTtsEngine"), { recursive: true });
  fs.writeFileSync(path.join(profile, "WasmTtsEngine", "voice.bin"), "tts");
  fs.mkdirSync(path.join(profile, "Default", "Cache"), { recursive: true });
  fs.writeFileSync(path.join(profile, "Default", "Cache", "data_0"), "cache");
  fs.writeFileSync(path.join(profile, "Default", "Cookies"), "keep-cookies");
  fs.writeFileSync(path.join(profile, "Local State"), "keep-state");

  const result = pruneBrowserProfileCaches(profile);
  assert.equal(result.removedPaths, 4);
  assert.equal(fs.existsSync(path.join(profile, "BrowserMetrics")), false);
  assert.equal(fs.existsSync(path.join(profile, "component_crx_cache")), false);
  assert.equal(fs.existsSync(path.join(profile, "WasmTtsEngine")), false);
  assert.equal(fs.existsSync(path.join(profile, "Default", "Cache")), false);
  assert.equal(fs.existsSync(path.join(profile, "Default", "Cookies")), true);
  assert.equal(fs.existsSync(path.join(profile, "Local State")), true);

  assert.equal(removeBrowserProfile("thread-1", root), true);
  assert.equal(fs.existsSync(profile), false);
});
