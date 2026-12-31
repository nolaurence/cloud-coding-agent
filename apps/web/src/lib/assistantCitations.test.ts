import assert from "node:assert/strict";
import test from "node:test";
import {
  parseUserMessageCitations,
  serializeCitationToMarkdown,
} from "./assistantCitations.js";

test("serializes and parses structured assistant citations with prefix and suffix", () => {
  const serialized =
    serializeCitationToMarkdown({
      messageId: "msg-42",
      text: "@legendapp/list 虚拟滚动",
      prefix: "2. T3 Code 较重的平台级特性 ",
      suffix: " 对话内查找高亮",
    }) + "这三个也抄一下";

  const parsed = parseUserMessageCitations(serialized);
  assert.equal(parsed.citations.length, 1);
  assert.deepEqual(parsed.citations[0], {
    messageId: "msg-42",
    text: "@legendapp/list 虚拟滚动",
    prefix: "2. T3 Code 较重的平台级特性 ",
    suffix: " 对话内查找高亮",
  });
  assert.equal(parsed.body, "这三个也抄一下");
});

test("parses legacy leading markdown blockquote citations while keeping standalone blockquotes intact", () => {
  const legacy = "> 同步完成，本地 main 已与 origin/main 完全一致。\n\n这是啥";
  const parsed = parseUserMessageCitations(legacy);
  assert.equal(parsed.citations.length, 1);
  assert.equal(parsed.citations[0]?.text, "同步完成，本地 main 已与 origin/main 完全一致。");
  assert.equal(parsed.body, "这是啥");

  const standalone = "> 单独的一段引用说明";
  const standaloneParsed = parseUserMessageCitations(standalone);
  assert.equal(standaloneParsed.citations.length, 0);
  assert.equal(standaloneParsed.body, standalone);
});
