import assert from "node:assert/strict";
import test from "node:test";
import {
  findAssistantCitationText,
  parseUserMessageCitations,
  rawTextOffset,
  serializeCitationToMarkdown,
  stripBasicMarkdown,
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

test("finds multi-line citation text across block newlines and maps back to exact raw offsets", () => {
  const rendered =
    "2. T3 Code 较重的平台级特性（架构不同，未照搬）\n" +
    "@legendapp/list 虚拟滚动与跨会话精确阅读位置记忆\n" +
    "对话内查找高亮（ThreadFindBar）\n" +
    "划词引用工具栏 / 侧边子对话（SideChat）/ 语音朗读（ReadAloud）\n" +
    "思考过程自动翻译";

  const quote =
    "@legendapp/list 虚拟滚动与跨会话精确阅读位置记忆\n\n" +
    "对话内查找高亮（ThreadFindBar）\n" +
    "划词引用工具栏 / 侧边子对话（SideChat）/ 语音朗读（ReadAloud）";

  const match = findAssistantCitationText(rendered, {
    text: quote,
    prefix: "2. T3 Code 较重的平台级特性（架构不同，未照搬） ",
    suffix: " 思考过程自动翻译",
  });
  assert.ok(match);
  const rawStart = rawTextOffset(rendered, match.start);
  const rawEnd = rawTextOffset(rendered, match.end);
  assert.equal(
    rendered.slice(rawStart, rawEnd),
    "@legendapp/list 虚拟滚动与跨会话精确阅读位置记忆\n对话内查找高亮（ThreadFindBar）\n划词引用工具栏 / 侧边子对话（SideChat）/ 语音朗读（ReadAloud）",
  );
});

test("disambiguates repeated phrases using prefix and suffix", () => {
  const text = "第一段：配置完成。\n第二段：配置完成。\n第三段：结束。";
  const match = findAssistantCitationText(text, {
    text: "配置完成。",
    prefix: "第二段：",
    suffix: " 第三段：",
  });
  assert.ok(match);
  const rawStart = rawTextOffset(text, match.start);
  const rawEnd = rawTextOffset(text, match.end);
  assert.equal(text.slice(0, rawStart).endsWith("第二段："), true);
  assert.equal(text.slice(rawStart, rawEnd), "配置完成。");
});

test("strips basic markdown syntax for legacy reply quotes", () => {
  assert.equal(
    stripBasicMarkdown("- **完全一致**：指向 `d6682e5` 的 [提交](https://example.com)"),
    "完全一致：指向 d6682e5 的 提交",
  );
});
