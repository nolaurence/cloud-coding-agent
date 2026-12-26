import assert from "node:assert/strict";
import test from "node:test";
import type { DshTrajectoryEvent } from "@cca/protocol";
import {
  normalizeTrajectoryEvents,
  summarizeTrajectoryToolArgs,
  summarizeTrajectoryToolResultText,
} from "./trajectorySummary.js";

test("extracts readable command from Codex commandExecution envelope", () => {
  const raw = JSON.stringify({
    id: "call_00_abc123",
    type: "commandExecution",
    command: "/bin/bash -lc 'npm run typecheck'",
    cwd: "/workspace/demo",
    status: "inProgress",
    commandActions: [],
  });
  assert.equal(summarizeTrajectoryToolArgs("commandExecution", raw, "codex"), "npm run typecheck");
  assert.equal(summarizeTrajectoryToolArgs("commandExecution", raw), "npm run typecheck");
});

test("extracts file paths from Codex fileChange and apply_patch payloads", () => {
  const fileChange = JSON.stringify({
    id: "call_00_def456",
    type: "fileChange",
    changes: [
      { path: "apps/web/src/index.css", kind: "update" },
      { path: "apps/web/src/components/Markdown.tsx", kind: "update" },
    ],
    status: "completed",
  });
  assert.equal(
    summarizeTrajectoryToolArgs("fileChange", fileChange, "codex"),
    "apps/web/src/index.css, apps/web/src/components/Markdown.tsx",
  );

  const patch = JSON.stringify({
    input: "*** Begin Patch\n*** Update File: src/a.ts\n*** Add File: src/b.ts\n*** End Patch",
  });
  assert.equal(summarizeTrajectoryToolArgs("apply_patch", patch, "codex"), "src/a.ts, src/b.ts");
});

test("extracts MCP server/tool and nested arguments cleanly", () => {
  const mcp = JSON.stringify({
    id: "call_00_mcp",
    type: "mcpToolCall",
    server: "cca_git",
    tool: "clone_repo",
    arguments: { url: "https://github.com/org/repo" },
  });
  assert.equal(
    summarizeTrajectoryToolArgs("mcpToolCall", mcp, "codex"),
    "cca_git/clone_repo · https://github.com/org/repo",
  );
});

test("preserves DSH run_code JSON and non-envelope DSH payloads", () => {
  const ptc = JSON.stringify({ description: "计算统计", code: "print(1)" });
  assert.equal(summarizeTrajectoryToolArgs("run_code", ptc, "dsh"), ptc);

  const dshRead = JSON.stringify({ path: "src/app.ts", offset: 1, limit: 50 });
  assert.equal(summarizeTrajectoryToolArgs("read_file", dshRead, "dsh"), dshRead);
  assert.equal(summarizeTrajectoryToolArgs("read_file", dshRead, "codex"), "src/app.ts");
});

test("normalizes Codex tool/call and tool/result envelopes in trajectory stream", () => {
  const events: DshTrajectoryEvent[] = [
    {
      seq: 1,
      time: 1000,
      type: "tool/call",
      data: {
        turn: 1,
        step: 1,
        callId: "call_00_1",
        name: "commandExecution",
        arguments: JSON.stringify({
          id: "call_00_1",
          type: "commandExecution",
          command: "git status -sb",
          status: "inProgress",
        }),
      },
    },
    {
      seq: 2,
      time: 1100,
      type: "tool/result",
      data: {
        turn: 1,
        step: 1,
        message: {
          id: "m1",
          role: "tool",
          content: [
            {
              type: "text",
              text: JSON.stringify({
                id: "call_00_2",
                type: "fileChange",
                changes: [{ path: "docs/architecture.md" }],
                status: "completed",
              }),
            },
          ],
          source: { kind: "tool", callId: "call_00_1" },
          isError: false,
        },
      },
    },
  ];

  const normalized = normalizeTrajectoryEvents(events, "codex");
  assert.equal((normalized[0]?.data as { arguments: string }).arguments, "git status -sb");
  assert.equal(
    ((normalized[1]?.data as { message: { content: Array<{ text: string }> } }).message.content[0]?.text),
    "已更新 docs/architecture.md",
  );
  assert.equal(
    summarizeTrajectoryToolResultText(JSON.stringify({ id: "call_00_3", type: "fileChange", status: "completed" })),
    "已完成",
  );
});
