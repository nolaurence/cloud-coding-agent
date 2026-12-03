import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { SessionId } from "@deepseek-ai/dsh-session";
import { SessionPersistenceNotFoundError, type SessionHandle } from "@deepseek-ai/dsh-session-persistence";
import * as JsonlPersistence from "@deepseek-ai/dsh-session-persistence-jsonl";
import type { DshTrajectoryPage, DshTrajectoryQuery } from "@cca/protocol";
import { DATA_DIR } from "../env.js";
import { usingDatabase } from "../db.js";
import {
  cleanupRuntimeTempHome,
  readRuntimeState,
  readRuntimeStateMeta,
  runtimeTempHome,
  unpackDirectorySnapshot,
} from "../runtimeStateStore.js";
import {
  assertTrajectoryThreadId,
  resolveTrajectoryQuery,
  trajectoryPage,
  unchangedTrajectoryPage,
} from "../trajectoryPaging.js";

async function readTrajectoryFromRoot(
  root: string,
  threadId: string,
  resolved: ReturnType<typeof resolveTrajectoryQuery>,
  revisionOverride?: string,
): Promise<DshTrajectoryPage> {
  const ctx = new Context();
  try {
    await ctx.plugin(JsonlPersistence, { root });
    const id = SessionId(threadId);
    const snapshot = await ctx.sessionPersistence.stat(id);
    const revision = revisionOverride ?? snapshot?.revision ?? "empty";
    if (resolved.afterSeq !== undefined && resolved.knownRevision === revision) {
      return unchangedTrajectoryPage(revision);
    }
    if (!snapshot) return trajectoryPage([], resolved, revision);
    let handle: SessionHandle;
    try {
      handle = await ctx.sessionPersistence.open(id, "read");
    } catch (error) {
      if (error instanceof SessionPersistenceNotFoundError) return trajectoryPage([], resolved, "empty");
      throw error;
    }
    try {
      return trajectoryPage((await handle.read()).events, resolved, revision);
    } finally {
      await handle.close();
    }
  } finally {
    await ctx.fiber.dispose();
  }
}

/** Read native durable events without attaching or launching an agent runtime. */
export async function readDshTrajectory(
  threadId: string,
  query: DshTrajectoryQuery = {},
): Promise<DshTrajectoryPage> {
  assertTrajectoryThreadId(threadId);
  const resolved = resolveTrajectoryQuery(query);
  if (usingDatabase()) {
    // 若会话当前处于运行中，优先读临时运行目录里的最新原生日志（实时可见）
    const activeSessions = path.join(runtimeTempHome("dsh", threadId), "sessions");
    if (fs.existsSync(activeSessions)) {
      return readTrajectoryFromRoot(activeSessions, threadId, resolved);
    }
    const meta = await readRuntimeStateMeta(threadId);
    if (meta && meta.runtime === "dsh") {
      const revision = `db:${meta.updatedAt}`;
      if (resolved.afterSeq !== undefined && resolved.knownRevision === revision) {
        return unchangedTrajectoryPage(revision);
      }
      const state = await readRuntimeState(threadId);
      if (!state?.snapshot) return trajectoryPage([], resolved, revision);
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cca-dsh-traj-"));
      try {
        unpackDirectorySnapshot(state.snapshot, tempDir);
        return await readTrajectoryFromRoot(tempDir, threadId, resolved, revision);
      } finally {
        cleanupRuntimeTempHome(tempDir);
      }
    }
  }
  return readTrajectoryFromRoot(path.join(DATA_DIR, "dsh-home", threadId, "sessions"), threadId, resolved);
}
