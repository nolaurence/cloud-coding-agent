import assert from "node:assert/strict";
import test from "node:test";
import type { ChatMessage, ToolActivity } from "@cca/protocol";
import { deriveChatTimeline } from "./chatTimeline.js";
import { findMatchesInTimeline, formatThreadFindCount } from "./threadFind.js";

test("findMatchesInTimeline finds matches across messages, folded tool output, and live replies", () => {
  const messages: ChatMessage[] = [
    { id: "u1", role: "user", turnId: "t1", createdAt: 100, text: "帮我检查 Foo 和 foo" },
    { id: "a1", role: "assistant", turnId: "t1", createdAt: 300, text: "已修复 foo 的逻辑" },
  ];
  const activities: ToolActivity[] = [
    {
      id: "tool-1",
      turnId: "t1",
      startedAt: 150,
      endedAt: 200,
      toolName: "read_file",
      args: '{"path":"foo.ts"}',
      result: "export const foo = 1;",
      status: "complete",
    },
  ];
  const blocks = deriveChatTimeline(messages, activities);
  const matches = findMatchesInTimeline(blocks, "foo", "正在验证 foo", "t2");

  assert.equal(matches.length, 6);
  assert.equal(matches[0]?.rowId, "message:u1");
  assert.equal(matches[0]?.occurrenceInRow, 0);
  assert.equal(matches[1]?.rowId, "message:u1");
  assert.equal(matches[1]?.occurrenceInRow, 1);
  assert.equal(matches[2]?.groupId, "t1:process:tool:tool-1");
  assert.equal(matches[2]?.rowId, "process-entries:t1:process:tool:tool-1");
  assert.equal(matches[4]?.rowId, "message:a1");
  assert.equal(matches[5]?.rowId, "live-assistant:t2");
});

test("formatThreadFindCount handles empty and cyclic indices", () => {
  assert.equal(formatThreadFindCount(0, 0), "0/0");
  assert.equal(formatThreadFindCount(0, 5), "1/5");
  assert.equal(formatThreadFindCount(4, 5), "5/5");
  assert.equal(formatThreadFindCount(-1, 5), "5/5");
});
