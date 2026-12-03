import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CCA_UI_MCP_SERVER_NAME,
  extractHtmlRenderFromToolOutput,
  HTML_PREVIEW_TOOL_NAME,
  HTML_RENDER_TOOL_NAME,
  htmlRenderFrameHeight,
  injectHtmlRenderBootstrap,
} from "@cca/protocol";
import {
  copyThreadHtmlRenders,
  hasStoredHtmlRender,
  issueHtmlRenderTicket,
  prepareHtmlRender,
  readStoredHtmlRender,
  rejectViewportHeight,
  removeThreadHtmlRenders,
  startHtmlRenderMcpServer,
  verifyHtmlRenderTicket,
} from "./htmlRender.js";

test("rejectViewportHeight blocks vh/vb/vmax units in styles but allows pixel heights and comments", () => {
  assert.throws(() => rejectViewportHeight("<style>body { min-height: 100vh; }</style>"));
  assert.throws(() => rejectViewportHeight('<div style="height: 50dvh"></div>'));
  assert.throws(() => rejectViewportHeight("<style>.box { height: 20vmax; }</style>"));
  assert.doesNotThrow(() => rejectViewportHeight("<!-- 100vh inside comment --><style>.a{height:320px}</style>"));
  assert.doesNotThrow(() => rejectViewportHeight('<img src="data:image/png;base64,abc1vhdef" />'));
});

test("injectHtmlRenderBootstrap inserts theme style and bootstrap script into head", () => {
  const output = injectHtmlRenderBootstrap("<!doctype html><html><head><title>Demo</title></head><body>Hi</body></html>");
  assert.match(output, /<style id="cca-theme">/);
  assert.match(output, /cca-theme/);
  assert.match(output, /ui\/notifications\/size-changed/);
  assert.ok(output.indexOf('<style id="cca-theme">') < output.indexOf("<title>Demo</title>"));
});

test("prepareHtmlRender inlines local workspace SVG images and blocks outside paths", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cca-html-render-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "cca-html-outside-"));
  try {
    const svgPath = path.join(dir, "chart.svg");
    fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
    const secretPath = path.join(outside, "secret.svg");
    fs.writeFileSync(secretPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

    const prepared = await prepareHtmlRender(
      { html: `<!doctype html><html><body><img src="${svgPath.replaceAll("\\", "\\\\")}" /></body></html>` },
      dir,
    );
    assert.match(prepared.html, /data:image\/svg\+xml;base64,/);
    assert.deepEqual(prepared.missingImages, []);

    await assert.rejects(
      () => prepareHtmlRender({ html: `<img src="${secretPath.replaceAll("\\", "\\\\")}" />` }, dir),
      /本地图片无法读取/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("startHtmlRenderMcpServer lists tools, renders HTML, persists file, and supports ticket & lifecycle", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cca-html-mcp-"));
  const threadId = `test-thread-${Date.now()}`;
  const forkedId = `${threadId}-fork`;
  const server = await startHtmlRenderMcpServer({ threadId, cwd: dir, allowPathRead: true });
  try {
    const callMcp = async (id: number, method: string, params: Record<string, unknown> = {}) => {
      const response = await fetch(server.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${server.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      assert.equal(response.status, 200);
      return (await response.json()) as { result: Record<string, unknown> };
    };

    const init = await callMcp(1, "initialize", { protocolVersion: "2025-06-18" });
    assert.equal(init.result.protocolVersion, "2025-06-18");

    const listed = await callMcp(2, "tools/list");
    const tools = listed.result.tools as Array<{ name: string }>;
    assert.deepEqual(
      tools.map((t) => t.name),
      [HTML_PREVIEW_TOOL_NAME, HTML_RENDER_TOOL_NAME],
    );

    const rendered = await callMcp(3, "tools/call", {
      name: HTML_RENDER_TOOL_NAME,
      arguments: {
        title: "季度营收对比",
        height: 420,
        html: "<!doctype html><html><body><h1>营收趋势</h1><p>Q1-Q4</p></body></html>",
      },
    });
    assert.equal(rendered.result.isError, false);
    const content = rendered.result.content as Array<{ type: string; text: string }>;
    const textOutput = content[0]?.text ?? "";
    const ref = extractHtmlRenderFromToolOutput(
      `${CCA_UI_MCP_SERVER_NAME}/${HTML_RENDER_TOOL_NAME}`,
      textOutput,
    );
    assert.ok(ref, "should extract HtmlRenderReference from tool output");
    assert.equal(ref.title, "季度营收对比");
    assert.equal(ref.height, 420);
    assert.equal(hasStoredHtmlRender(threadId, ref.id), true);
    assert.match(readStoredHtmlRender(threadId, ref.id) ?? "", /营收趋势/);

    const { ticket } = issueHtmlRenderTicket(threadId, ref.id, "html-render");
    const verified = verifyHtmlRenderTicket(ticket, ref.id);
    assert.equal(verified?.threadId, threadId);
    assert.equal(verifyHtmlRenderTicket(ticket, "render_otherid0000"), null);

    assert.equal(htmlRenderFrameHeight(ref, 728, 512), 512);

    copyThreadHtmlRenders(threadId, forkedId);
    assert.equal(hasStoredHtmlRender(forkedId, ref.id), true);
  } finally {
    await server.close();
    removeThreadHtmlRenders(threadId);
    removeThreadHtmlRenders(forkedId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
