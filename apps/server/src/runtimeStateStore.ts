import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unzipSync, zipSync } from "fflate";
import { flushDbWrites, query, upsert, usingDatabase } from "./db.js";

export type PersistedRuntimeKind = "codex" | "dsh";

export interface ThreadRuntimeState {
  threadId: string;
  runtime: PersistedRuntimeKind;
  nativeThreadId: string;
  cwd: string;
  snapshot: Buffer | null;
  updatedAt: number;
}

const SAFE_SESSION_ID = /^[A-Za-z0-9-]{1,100}$/;
const SKIPPED_SNAPSHOT_NAMES = new Set(["lock"]);

function assertSessionId(id: string): string {
  if (!SAFE_SESSION_ID.test(id)) throw new Error("无效的会话标识");
  return id;
}

/** 临时运行时根目录：启用数据库时引擎会话在此目录运行，断开落库后立即删除。 */
export function runtimeTempRoot(): string {
  const override = process.env.CCA_RUNTIME_TEMP_DIR?.trim();
  return override ? path.resolve(override) : path.join(os.tmpdir(), "cca-runtime");
}

export function runtimeTempHome(runtime: PersistedRuntimeKind, threadId: string): string {
  return path.join(runtimeTempRoot(), runtime, assertSessionId(threadId));
}

/** 带重试清理临时目录（Windows 上子进程刚退出时句柄释放可能有短暂延迟）。 */
export function cleanupRuntimeTempHome(dir: string): void {
  if (!fs.existsSync(dir)) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    console.warn(`[cca] cleanup temp runtime home failed dir=${dir}`, error);
  }
}

function isSafeRelativeEntry(entryName: string): boolean {
  if (!entryName || entryName.includes("\\") || entryName.startsWith("/") || entryName.includes("\0")) {
    return false;
  }
  return entryName.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * 把目录中的普通文件打包成紧凑的 zip Buffer（忽略锁文件、socket 与软链）。
 * 目录不存在或没有文件时返回 null。
 */
export function packDirectorySnapshot(rootDir: string): Buffer | null {
  if (!fs.existsSync(rootDir)) return null;
  const files: Record<string, Uint8Array> = {};
  let count = 0;

  const walk = (dir: string, prefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        entry.isSymbolicLink() ||
        SKIPPED_SNAPSHOT_NAMES.has(entry.name) ||
        entry.name.endsWith(".lock") ||
        entry.name.endsWith(".sock")
      ) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(fullPath, rel);
      } else if (entry.isFile()) {
        try {
          files[rel] = fs.readFileSync(fullPath);
          count += 1;
        } catch {
          // 文件并发消失或不可读时跳过
        }
      }
    }
  };

  walk(rootDir, "");
  if (count === 0) return null;
  return Buffer.from(zipSync(files, { level: 6 }));
}

/** 把 zip Buffer 安全解压到目标目录（先校验路径无穿越，覆盖写入）。 */
export function unpackDirectorySnapshot(snapshot: Buffer | Uint8Array | null, targetDir: string): number {
  if (!snapshot || snapshot.byteLength === 0) return 0;
  const bytes = snapshot instanceof Uint8Array ? snapshot : new Uint8Array(snapshot);
  const unpacked = unzipSync(bytes);
  const resolvedRoot = path.resolve(targetDir);
  fs.mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });
  let written = 0;
  for (const [entryName, data] of Object.entries(unpacked)) {
    if (entryName.endsWith("/")) continue;
    if (!isSafeRelativeEntry(entryName)) {
      throw new Error(`快照包含非法路径: ${entryName}`);
    }
    const dest = path.resolve(resolvedRoot, ...entryName.split("/"));
    if (!dest.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`快照路径越界: ${entryName}`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.writeFileSync(dest, data, { mode: 0o600 });
    written += 1;
  }
  return written;
}

function toBuffer(value: unknown): Buffer | null {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === "string") return Buffer.from(value, "base64");
  return null;
}

export async function readRuntimeState(threadId: string): Promise<ThreadRuntimeState | null> {
  if (!usingDatabase()) return null;
  await flushDbWrites();
  const { rows } = await query<{
    thread_id: string;
    runtime: string;
    native_thread_id: string;
    cwd: string;
    snapshot: unknown;
    updated_at: number | bigint | string;
  }>(
    "SELECT thread_id, runtime, native_thread_id, cwd, snapshot, updated_at FROM thread_runtime_state WHERE thread_id = ?",
    [threadId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    threadId: row.thread_id,
    runtime: row.runtime === "dsh" ? "dsh" : "codex",
    nativeThreadId: row.native_thread_id,
    cwd: row.cwd,
    snapshot: toBuffer(row.snapshot),
    updatedAt: Number(row.updated_at),
  };
}

/** 仅读取元信息（不含 snapshot BLOB），用于轻量 revision 判断。 */
export async function readRuntimeStateMeta(
  threadId: string,
): Promise<Omit<ThreadRuntimeState, "snapshot"> | null> {
  if (!usingDatabase()) return null;
  await flushDbWrites();
  const { rows } = await query<{
    thread_id: string;
    runtime: string;
    native_thread_id: string;
    cwd: string;
    updated_at: number | bigint | string;
  }>(
    "SELECT thread_id, runtime, native_thread_id, cwd, updated_at FROM thread_runtime_state WHERE thread_id = ?",
    [threadId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    threadId: row.thread_id,
    runtime: row.runtime === "dsh" ? "dsh" : "codex",
    nativeThreadId: row.native_thread_id,
    cwd: row.cwd,
    updatedAt: Number(row.updated_at),
  };
}

export async function listPersistedRuntimeThreadIds(
  runtime?: PersistedRuntimeKind,
): Promise<Set<string>> {
  if (!usingDatabase()) return new Set();
  await flushDbWrites();
  const { rows } = runtime
    ? await query<{ thread_id: string }>(
        "SELECT thread_id FROM thread_runtime_state WHERE runtime = ?",
        [runtime],
      )
    : await query<{ thread_id: string }>("SELECT thread_id FROM thread_runtime_state");
  return new Set(rows.map((row) => row.thread_id));
}

export async function saveRuntimeState(state: ThreadRuntimeState): Promise<void> {
  if (!usingDatabase()) return;
  await flushDbWrites();
  await upsert({
    table: "thread_runtime_state",
    values: {
      thread_id: state.threadId,
      runtime: state.runtime,
      native_thread_id: state.nativeThreadId,
      cwd: state.cwd,
      snapshot: state.snapshot,
      updated_at: state.updatedAt,
    },
    conflictColumns: ["thread_id"],
    updateColumns: ["runtime", "native_thread_id", "cwd", "snapshot", "updated_at"],
  });
}

export async function deleteRuntimeState(threadId: string): Promise<void> {
  if (!usingDatabase()) return;
  await flushDbWrites();
  await query("DELETE FROM thread_runtime_state WHERE thread_id = ?", [threadId]);
}
