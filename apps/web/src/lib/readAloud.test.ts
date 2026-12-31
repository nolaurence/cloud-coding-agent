import assert from "node:assert/strict";
import test from "node:test";
import { splitSpeechChunks, stripMarkdownForSpeech } from "./readAloud.js";

test("stripMarkdownForSpeech removes markdown syntax and collapses fenced code blocks", () => {
  const input = [
    "# 标题",
    "",
    "这里有 **加粗** 和 [链接](https://example.com) 以及 `code()`。",
    "",
    "```ts",
    "const x = 1;",
    "```",
  ].join("\n");

  const result = stripMarkdownForSpeech(input);
  assert.equal(result.includes("```"), false);
  assert.equal(result.includes("**"), false);
  assert.equal(result.includes("加粗"), true);
  assert.equal(result.includes("链接"), true);
  assert.equal(result.includes("代码块已省略"), true);
});

test("splitSpeechChunks breaks long text into bounded chunks", () => {
  const text = "第一句话很清晰。第二句话也比较短。第三句话说明了最终结果。";
  const chunks = splitSpeechChunks(text, 20);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((chunk) => chunk.length <= 20));
});
