import assert from "node:assert/strict";
import test from "node:test";
import { formatDayAwareTimestamp, formatDuration } from "./MessageContext.js";

test("formatDayAwareTimestamp adapts output across same day, same year, and cross year", () => {
  const now = new Date(2026, 11, 31, 14, 30, 0).getTime();
  const sameDay = new Date(2026, 11, 31, 9, 5, 0).getTime();
  const earlierMonth = new Date(2026, 4, 8, 18, 20, 0).getTime();
  const previousYear = new Date(2025, 1, 3, 7, 45, 0).getTime();

  assert.equal(formatDayAwareTimestamp(sameDay, now), "09:05");
  assert.equal(formatDayAwareTimestamp(earlierMonth, now), "05/08 18:20");
  assert.equal(formatDayAwareTimestamp(previousYear, now), "2025/02/03 07:45");
  assert.equal(formatDayAwareTimestamp(Number.NaN, now), "");
});

test("formatDuration formats sub-second, seconds, minutes, and hours in Chinese", () => {
  assert.equal(formatDuration(400), "不到 1 秒");
  assert.equal(formatDuration(12_000), "12 秒");
  assert.equal(formatDuration(60_000), "1 分钟");
  assert.equal(formatDuration(125_000), "2 分 5 秒");
  assert.equal(formatDuration(3_600_000), "1 小时");
  assert.equal(formatDuration(3_900_000), "1 小时 5 分");
});
