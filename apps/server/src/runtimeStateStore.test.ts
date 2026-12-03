import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { MessageId, freezeMessage } from "@deepseek-ai/dsh-llm";
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from "@deepseek-ai/dsh-session";
import * as JsonlPersistence from "@deepseek-ai/dsh-session-persistence-jsonl";
import { closeDb, initDb } from "./db.js";
import {
  deleteRuntimeState,
  listPersistedRuntimeThreadIds,
  packDirectorySnapshot,
  readRuntimeState,
  readRuntimeStateMeta,
  saveRuntimeState,
  unpackDirectorySnapshot,
} from "./runtimeStateStore.js";
import {
  copyThreadHtmlRendersAsync,
  hasStoredHtmlRenderAsync,
  readStoredHtmlRenderAsync,
  removeThreadHtmlRendersAsync,
  saveHtmlRenderDocument,
  saveHtmlRenderDocumentAsync,
} from "./htmlRender.js";
import { readDshTrajectory } from "./dsh/dshTrajectory.js";
import { runStorageMaintenance } from "./storageMaintenance.js";
import { ThreadEventStore } from "./threadEvents.js";

test("packs and unpacks nested directory snapshots while skipping locks", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cca-snap-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, "src");
  const dst = path.join(root, "dst");
  fs.mkdirSync(path.join(src, "2026", "12"), { recursive: true });
  fs.writeFileSync(path.join(src, "2026", "12", "rollout.jsonl"), '{"ok":true}\n');
  fs.writeFileSync(path.join(src, "session.lock"), "locked");

  const packed = packDirectorySnapshot(src);
  assert.ok(packed && packed.length > 0);
  const count = unpackDirectorySnapshot(packed, dst);
  assert.equal(count, 1);
  assert.equal(fs.readFileSync(path.join(dst, "2026", "12", "rollout.jsonl"), "utf8"), '{"ok":true}\n');
  assert.equal(fs.existsSync(path.join(dst, "session.lock")), false);
  assert.equal(packDirectorySnapshot(path.join(root, "missing")), null);
});

test("database stores runtime snapshots, html renders, DSH trajectories and lazy thread history without local files", async (t) => {
  await initDb("sqlite::memory:");
  t.after(async () => {
    await closeDb();
  });

  // 1. thread_runtime_state CRUD + DSH trajectory read directly from DB snapshot
  const dshThreadId = randomUUID();
  const tempSessions = fs.mkdtempSync(path.join(os.tmpdir(), "cca-dsh-db-traj-"));
  t.after(() => fs.rmSync(tempSessions, { recursive: true, force: true }));
  const writer = new Context();
  await writer.plugin(JsonlPersistence, { root: tempSessions });
  try {
    const handle = await writer.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id: SessionId(dshThreadId),
      createdAt: 1_000,
      cwd: "/workspace/demo",
      isSeeded: false,
    });
    try {
      await handle.append([
        { type: "turn/start", seq: SessionSeq(0), time: 1_000, data: { turn: 1 } },
        {
          type: "user/message",
          seq: SessionSeq(1),
          time: 1_010,
          surfaceOp: "append",
          data: freezeMessage({
            id: MessageId("u1"),
            role: "user",
            content: [{ type: "text", text: "from mysql snapshot" }],
            source: { kind: "user" },
          }),
        },
      ]);
      await handle.flush();
    } finally {
      await handle.close();
    }
  } finally {
    await writer.fiber.dispose();
  }

  const dshSnapshot = packDirectorySnapshot(tempSessions);
  assert.ok(dshSnapshot);
  await saveRuntimeState({
    threadId: dshThreadId,
    runtime: "dsh",
    nativeThreadId: dshThreadId,
    cwd: "/workspace/demo",
    snapshot: dshSnapshot,
    updatedAt: 123_456,
  });

  const meta = await readRuntimeStateMeta(dshThreadId);
  assert.deepEqual(meta, {
    threadId: dshThreadId,
    runtime: "dsh",
    nativeThreadId: dshThreadId,
    cwd: "/workspace/demo",
    updatedAt: 123_456,
  });
  assert.equal((await listPersistedRuntimeThreadIds("dsh")).has(dshThreadId), true);

  const traj = await readDshTrajectory(dshThreadId);
  assert.equal(traj.events.length, 2);
  assert.equal(traj.revision, "db:123456");
  const unchanged = await readDshTrajectory(dshThreadId, { afterSeq: 1, knownRevision: "db:123456" });
  assert.equal(unchanged.unchanged, true);

  // 2. html_renders saved to DB with legacy local file fallback & fork copy
  const renderThreadId = randomUUID();
  const forkedRenderThreadId = randomUUID();
  const dbRender = await saveHtmlRenderDocumentAsync(renderThreadId, "<h1>DB Render</h1>");
  assert.equal(await hasStoredHtmlRenderAsync(renderThreadId, dbRender.id), true);
  assert.equal(await readStoredHtmlRenderAsync(renderThreadId, dbRender.id), "<h1>DB Render</h1>");
  // Legacy file written directly to disk should still be readable & copied into DB on fork
  const legacyRender = saveHtmlRenderDocument(renderThreadId, "<h1>Legacy Render</h1>");
  assert.equal(await readStoredHtmlRenderAsync(renderThreadId, legacyRender.id), "<h1>Legacy Render</h1>");
  await copyThreadHtmlRendersAsync(renderThreadId, forkedRenderThreadId);
  assert.equal(await readStoredHtmlRenderAsync(forkedRenderThreadId, dbRender.id), "<h1>DB Render</h1>");
  assert.equal(await readStoredHtmlRenderAsync(forkedRenderThreadId, legacyRender.id), "<h1>Legacy Render</h1>");
  await removeThreadHtmlRendersAsync(renderThreadId);
  await removeThreadHtmlRendersAsync(forkedRenderThreadId);
  assert.equal(await hasStoredHtmlRenderAsync(renderThreadId, dbRender.id), false);
  assert.equal(await hasStoredHtmlRenderAsync(forkedRenderThreadId, legacyRender.id), false);

  // 3. storage maintenance removes migrated legacy homes & stale temp homes
  const fakeDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cca-maint-migrated-"));
  const fakeTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cca-maint-temp-"));
  t.after(() => {
    fs.rmSync(fakeDataDir, { recursive: true, force: true });
    fs.rmSync(fakeTempDir, { recursive: true, force: true });
  });
  const migratedDir = path.join(fakeDataDir, "dsh-home", dshThreadId);
  fs.mkdirSync(migratedDir, { recursive: true });
  fs.writeFileSync(path.join(migratedDir, "cca-thread.json"), "{}");
  const staleTemp = path.join(fakeTempDir, "codex", randomUUID());
  fs.mkdirSync(staleTemp, { recursive: true });
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(staleTemp, twoHoursAgo, twoHoursAgo);

  const report = await runStorageMaintenance({
    dataDir: fakeDataDir,
    tempRuntimeDir: fakeTempDir,
    knownThreadIds: new Set([dshThreadId]),
  });
  assert.equal(report.migratedHomesRemoved, 1);
  assert.equal(report.staleTempHomesRemoved, 1);
  assert.equal(fs.existsSync(migratedDir), false);
  assert.equal(fs.existsSync(staleTemp), false);

  // 4. lazy subscribe reads history from thread_events without starting Codex/DSH engine
  const lazyThreadId = randomUUID();
  const { store } = await import("./store.js");
  const { CopilotManager } = await import("./copilot.js");
  store.upsertThread({
    id: lazyThreadId,
    projectId: "proj-lazy",
    title: "懒加载测试",
    runtime: "codex",
    userId: "alice",
    archived: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  const evStore = new ThreadEventStore(lazyThreadId, () => {});
  evStore.append(
    {
      id: "msg-user-1",
      parentId: null,
      timestamp: new Date().toISOString(),
      type: "user.message",
      data: { content: "你好历史记录" },
    } as never,
    1,
  );
  evStore.append(
    {
      id: "msg-asst-1",
      parentId: null,
      timestamp: new Date().toISOString(),
      type: "assistant.message",
      data: { messageId: "asst-1", content: "直接从 MySQL 读取，未启动引擎" },
    } as never,
    2,
  );
  await evStore.flush();

  const manager = new CopilotManager();
  t.after(async () => {
    await manager.shutdown();
    store.deleteThread(lazyThreadId);
  });
  const snapshot = await manager.subscribe(lazyThreadId, "alice");
  assert.equal(snapshot.kind, "snapshot");
  if (snapshot.kind === "snapshot") {
    assert.deepEqual(
      snapshot.messages.map((m) => m.text),
      ["你好历史记录", "直接从 MySQL 读取，未启动引擎"],
    );
  }
  // 确认未启动/附着任何底层引擎进程
  assert.deepEqual(manager.attachedThreadIds(), []);
  manager.unsubscribe(lazyThreadId);

  await deleteRuntimeState(dshThreadId);
  assert.equal(await readRuntimeState(dshThreadId), null);
});
