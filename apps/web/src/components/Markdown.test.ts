import assert from "node:assert/strict";
import test from "node:test";
import { classifyMarkdownHref, parseWorkspaceFileHref } from "./Markdown.js";

test("classifies external http(s), mailto, and hash anchors", () => {
  assert.deepEqual(classifyMarkdownHref("https://example.com/docs"), {
    kind: "external",
    href: "https://example.com/docs",
  });
  assert.deepEqual(classifyMarkdownHref("http://localhost:8787/health"), {
    kind: "external",
    href: "http://localhost:8787/health",
  });
  assert.deepEqual(classifyMarkdownHref("mailto:dev@example.com"), {
    kind: "mailto",
    href: "mailto:dev@example.com",
  });
  assert.deepEqual(classifyMarkdownHref("#section-1"), {
    kind: "anchor",
    href: "#section-1",
  });
});

test("intercepts relative and local workspace paths with optional line numbers", () => {
  assert.deepEqual(classifyMarkdownHref("docs/architecture.md:1"), {
    kind: "workspace",
    raw: "docs/architecture.md:1",
    path: "docs/architecture.md",
    line: 1,
  });
  assert.deepEqual(classifyMarkdownHref("./src/App.tsx#L42-L50"), {
    kind: "workspace",
    raw: "./src/App.tsx#L42-L50",
    path: "src/App.tsx",
    line: 42,
  });
  assert.deepEqual(classifyMarkdownHref("/workspace/project/src/index.ts:18:4"), {
    kind: "workspace",
    raw: "/workspace/project/src/index.ts:18:4",
    path: "/workspace/project/src/index.ts",
    line: 18,
  });
  assert.deepEqual(classifyMarkdownHref("Makefile:10"), {
    kind: "workspace",
    raw: "Makefile:10",
    path: "Makefile",
    line: 10,
  });
  assert.deepEqual(classifyMarkdownHref("file:///workspace/demo/README.md:3"), {
    kind: "workspace",
    raw: "file:///workspace/demo/README.md:3",
    path: "/workspace/demo/README.md",
    line: 3,
  });
  assert.deepEqual(parseWorkspaceFileHref("C:\\projects\\app\\src\\main.ts:9"), {
    path: "C:/projects/app/src/main.ts",
    line: 9,
  });
});

test("blocks unsafe URI schemes from navigating", () => {
  assert.equal(classifyMarkdownHref("javascript:alert(1)").kind, "blocked");
  assert.equal(classifyMarkdownHref("data:text/html,<script>").kind, "blocked");
  assert.equal(classifyMarkdownHref("").kind, "blocked");
});
