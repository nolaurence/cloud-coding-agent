import assert from "node:assert/strict";
import test from "node:test";
import {
  clearTimelinePositionsForTest,
  readTimelinePosition,
  rememberTimelinePosition,
} from "./timelinePositionStore.js";

test("rememberTimelinePosition stores and merges scroll and disclosure state per thread", () => {
  clearTimelinePositionsForTest();
  assert.equal(readTimelinePosition("t-1"), undefined);

  rememberTimelinePosition("t-1", {
    atEnd: false,
    scrollOffset: 420,
    expandedTurnIds: ["turn-1"],
  });
  rememberTimelinePosition("t-1", {
    expandedGroupIds: ["turn-1:process:tool:1"],
  });

  const saved = readTimelinePosition("t-1");
  assert.ok(saved);
  assert.equal(saved.atEnd, false);
  assert.equal(saved.scrollOffset, 420);
  assert.deepEqual(saved.expandedTurnIds, ["turn-1"]);
  assert.deepEqual(saved.expandedGroupIds, ["turn-1:process:tool:1"]);
});
