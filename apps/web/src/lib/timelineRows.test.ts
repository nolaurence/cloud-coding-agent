import assert from "node:assert/strict";
import test from "node:test";
import type { ChatMessage, ToolActivity } from "@cca/protocol";
import { deriveChatTimeline } from "./chatTimeline.js";
import { deriveTimelineRows, findTurnFirstRowIndex } from "./timelineRows.js";

function message(
  id: string,
  role: ChatMessage["role"],
  turnId: string,
  createdAt: number,
  text = id,
): ChatMessage {
  return { id, role, turnId, createdAt, text };
}

function tool(
  id: string,
  turnId: string,
  startedAt: number,
  endedAt?: number,
): ToolActivity {
  return {
    id,
    turnId,
    startedAt,
    endedAt,
    toolName: "read_file",
    status: endedAt ? "complete" : "running",
  };
}

test("deriveTimelineRows places working row under user while running and turn-fold when settled", () => {
  const runningBlocks = deriveChatTimeline(
    [message("u1", "user", "t1", 100)],
    [],
  );
  const runningRows = deriveTimelineRows({
    blocks: runningBlocks,
    running: true,
    activeTurnId: "t1",
    activeTurnStartedAt: 100,
    live: null,
    expandedTurnIds: new Set(),
    expandedGroupIds: new Set(),
  });
  assert.deepEqual(
    runningRows.map((row) => row.kind),
    ["user", "working", "thinking"],
  );

  const settledBlocks = deriveChatTimeline(
    [
      message("u1", "user", "t1", 100),
      message("a1", "assistant", "t1", 300, "最终回复"),
    ],
    [tool("tool-1", "t1", 150, 250)],
  );
  const foldedRows = deriveTimelineRows({
    blocks: settledBlocks,
    running: false,
    activeTurnId: null,
    activeTurnStartedAt: null,
    live: null,
    expandedTurnIds: new Set(),
    expandedGroupIds: new Set(),
  });
  assert.deepEqual(
    foldedRows.map((row) => row.kind),
    ["user", "turn-fold", "assistant"],
  );
  assert.equal(findTurnFirstRowIndex(foldedRows, "t1"), 0);

  const expandedTurnRows = deriveTimelineRows({
    blocks: settledBlocks,
    running: false,
    activeTurnId: null,
    activeTurnStartedAt: null,
    live: null,
    expandedTurnIds: new Set(["t1"]),
    expandedGroupIds: new Set(),
  });
  assert.deepEqual(
    expandedTurnRows.map((row) => row.kind),
    ["user", "turn-fold", "process-header", "assistant"],
  );

  const groupId = expandedTurnRows.find((row) => row.kind === "process-header")?.groupId;
  assert.ok(groupId);
  const expandedGroupRows = deriveTimelineRows({
    blocks: settledBlocks,
    running: false,
    activeTurnId: null,
    activeTurnStartedAt: null,
    live: null,
    expandedTurnIds: new Set(["t1"]),
    expandedGroupIds: new Set([groupId]),
  });
  assert.deepEqual(
    expandedGroupRows.map((row) => row.kind),
    ["user", "turn-fold", "process-header", "process-entries", "assistant"],
  );
});

test("deriveTimelineRows marks consecutive user messages and appends thread errors", () => {
  const blocks = deriveChatTimeline(
    [
      message("u1", "user", "t1", 100),
      message("u2", "user", "t1", 120),
    ],
    [],
  );
  const rows = deriveTimelineRows({
    blocks,
    running: false,
    activeTurnId: null,
    activeTurnStartedAt: null,
    live: null,
    expandedTurnIds: new Set(),
    expandedGroupIds: new Set(),
    error: "连接超时",
  });
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["user", "user", "error"],
  );
  assert.equal(rows[0]?.kind === "user" && rows[0].groupedWithNext, true);
  assert.equal(rows[1]?.kind === "user" && rows[1].groupedWithPrevious, true);
});
