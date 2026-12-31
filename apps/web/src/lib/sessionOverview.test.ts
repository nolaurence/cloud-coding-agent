import assert from "node:assert/strict";
import test from "node:test";
import type { ChatMessage, ToolActivity } from "@cca/protocol";
import { currentOverviewStep, overviewArtifacts, overviewChecks, overviewPlan, shortOverviewText } from "./sessionOverview.js";
import {
  inlineOverviewWidth,
  pruneOverviewTabs,
  shouldPromoteOverviewToInline,
} from "./sessionOverviewLayout.js";

test("inline overview only uses the spare right gutter without narrowing the conversation", () => {
  for (const width of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 390, 1024, 1280, 1319]) {
    assert.equal(inlineOverviewWidth(width), null, `width ${width}`);
  }
  for (const width of [1400, 1440, 1680, 1920, 2560]) {
    assert.equal(inlineOverviewWidth(width), 300, `width ${width}`);
  }
  assert.equal(inlineOverviewWidth(1320), 260);
  assert.equal(inlineOverviewWidth(1360), 280);
  assert.equal(inlineOverviewWidth(1920 - 540 - 8), 286);
  assert.equal(inlineOverviewWidth(1640 - 540 - 8), null);
  assert.equal(inlineOverviewWidth(2560 - 540 - 8), 300);
});

test("pruneOverviewTabs drops ghost overview tab when switching back to inline overview", () => {
  const onlyOverview = [{ id: "overview" }];
  assert.deepEqual(pruneOverviewTabs(onlyOverview, false), []);
  assert.equal(pruneOverviewTabs(onlyOverview, true), onlyOverview);

  const mixed = [{ id: "overview" }, { id: "files" }];
  assert.deepEqual(pruneOverviewTabs(mixed, false), [{ id: "files" }]);

  const noOverview = [{ id: "files" }];
  assert.equal(pruneOverviewTabs(noOverview, false), noOverview);
});

test("shouldPromoteOverviewToInline never closes an empty right panel", () => {
  assert.equal(
    shouldPromoteOverviewToInline({
      inlineOverviewAvailable: true,
      panelOpen: true,
      activePanelTab: null,
      panelTabCount: 0,
    }),
    false,
  );
  assert.equal(
    shouldPromoteOverviewToInline({
      inlineOverviewAvailable: true,
      panelOpen: true,
      activePanelTab: "overview",
      panelTabCount: 2,
    }),
    false,
  );
  assert.equal(
    shouldPromoteOverviewToInline({
      inlineOverviewAvailable: true,
      panelOpen: true,
      activePanelTab: "overview",
      panelTabCount: 1,
    }),
    true,
  );
});

function activity(overrides: Partial<ToolActivity> = {}): ToolActivity {
  return { id: "tool-1", turnId: "turn-1", toolName: "update_plan", startedAt: 1, status: "complete", ...overrides };
}
function message(text: string): ChatMessage {
  return { id: "message-1", turnId: "turn-1", role: "assistant", text, createdAt: 1 };
}

test("overview uses the latest native plan and respects an explicitly cleared plan", () => {
  const first = activity({ args: JSON.stringify({ plan: [{ step: "旧计划", status: "completed" }] }) });
  const second = activity({ id: "tool-2", startedAt: 2, args: JSON.stringify({ todos: [{ content: "新任务", status: "in_progress" }] }), toolName: "todo_write" });
  assert.deepEqual(overviewPlan([], [first, second]), { origin: "native", steps: [{ text: "新任务", status: "in_progress", turnId: "turn-1" }] });
  const cleared = activity({ startedAt: 3, args: '{"plan":[]}' });
  assert.deepEqual(overviewPlan([], [first, cleared]), { origin: "native", steps: [] });
  assert.deepEqual(overviewPlan([], [first, { ...cleared, startedAt: first.startedAt }]), { origin: "native", steps: [] });
});

test("overview supports nested Codex arguments and ignores failed updates", () => {
  const native = activity({ args: JSON.stringify({ arguments: { plan: [{ step: "确认", status: "completed" }] } }) });
  const failed = activity({ status: "error", startedAt: 2, args: '{"plan":[]}' });
  assert.equal(overviewPlan([], [native, failed]).steps[0]?.text, "确认");
  assert.equal(overviewPlan([], [activity({ args: "broken json" })]).origin, "none");
});

test("markdown fallback only extracts actual checklists outside code fences", () => {
  const source = message("```md\n- [x] 示例\n```\n- [x] 已验证\n- [ ] 待验收");
  const plan = overviewPlan([source], []);
  assert.equal(plan.origin, "markdown");
  assert.deepEqual(plan.steps.map((step) => step.text), ["已验证", "待验收"]);
  assert.equal(overviewPlan([{ ...source, streaming: true }], []).origin, "none");
});

test("artifacts include successful edits and patches, not reads or failed writes", () => {
  const tools = [activity({ toolName: "apply_patch", args: JSON.stringify({ changes: [{ path: "src/a.ts" }] }) }),
    activity({ toolName: "edit_file", args: '{"file_path":"src/b.ts"}' }),
    activity({ toolName: "apply_patch", args: JSON.stringify({ input: "*** Begin Patch\n*** Add File: doc.md\n+hi\n*** End Patch" }) }),
    activity({ toolName: "read_file", args: '{"path":"secret.txt"}' }),
    activity({ toolName: "write_file", status: "error", args: '{"path":"failed.ts"}' }),
    activity({ toolName: "todo_write", args: '{"path":"fake.ts"}' })];
  assert.deepEqual(overviewArtifacts(tools).map((entry) => entry.path), ["src/a.ts", "src/b.ts", "doc.md"]);
});

test("verification is derived from execution records, not assistant claims", () => {
  const tools = [activity({ toolName: "bash", args: '{"command":"npm run typecheck"}' }),
    activity({ toolName: "exec_command", args: '{"cmd":"node --import tsx --test src/example.test.ts"}', status: "error" }),
    activity({ toolName: "read_file", args: '{"path":"test.ts"}' }),
    activity({ toolName: "bash", args: '{"command":"echo tests passed"}' })];
  assert.equal(overviewChecks(tools).length, 2);
  assert.equal(overviewChecks(tools)[1]?.status, "error");
});

test("current step does not leave a completed tool or stale plan spinning", () => {
  assert.equal(currentOverviewStep([{ text: "计划步骤", status: "in_progress", turnId: "t" }], [], [], false), "当前没有运行中的任务");
  assert.match(currentOverviewStep([], [activity({ status: "running", toolName: "exec_command", args: '{"cmd":"npm test"}' })], [], true), /npm test/);
});

test("shortOverviewText strips markdown links and images down to readable labels", () => {
  assert.equal(
    shortOverviewText("已更新 [architecture.md](docs/architecture.md:1) 并核对 [官网文档](https://example.com/spec \"说明\")"),
    "已更新 architecture.md 并核对 官网文档",
  );
  assert.equal(
    shortOverviewText("修改了 [`sessionOverview.ts`](apps/web/src/lib/sessionOverview.ts#L10) 与 [Wiki](https://en.wikipedia.org/wiki/Rust_(lang))"),
    "修改了 sessionOverview.ts 与 Wiki",
  );
  assert.equal(
    shortOverviewText("![结构图](https://example.com/diagram.png) 与 ![](https://example.com/empty.png) 完成"),
    "结构图 与 完成",
  );
  assert.equal(
    shortOverviewText("保留普通方括号 [待确认] 文本与 <https://example.com>"),
    "保留普通方括号 [待确认] 文本与 <https://example.com",
  );
});
