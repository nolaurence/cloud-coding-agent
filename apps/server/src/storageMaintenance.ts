import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./env.js";
import { pruneCodexSessionArtifacts } from "./codex.js";
import { pruneBrowserProfileCaches } from "./browser.js";
import { pruneSandboxRecoveryDir } from "./dockerSandbox.js";
import { usingDatabase } from "./db.js";
import {
  cleanupRuntimeTempHome,
  listPersistedRuntimeThreadIds,
  runtimeTempRoot,
} from "./runtimeStateStore.js";

const UUID_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_ORPHAN_GRACE_MS = 60 * 60 * 1000;
const SESSION_TOOLCHAIN_CACHE_DIRS = [".cargo", ".rustup", ".npm", ".cache"] as const;

export interface StorageMaintenanceOptions {
  dataDir?: string;
  tempRuntimeDir?: string;
  knownThreadIds: ReadonlySet<string>;
  persistedRuntimeThreadIds?: ReadonlySet<string>;
  activeRuntimeThreadIds?: ReadonlySet<string>;
  activeBrowserThreadIds?: ReadonlySet<string>;
  now?: number;
  orphanGraceMs?: number;
}

export interface StorageMaintenanceReport {
  codexArtifactsRemoved: number;
  codexOrphansRemoved: number;
  browserCachesRemoved: number;
  browserOrphansRemoved: number;
  dshCachesRemoved: number;
  dshOrphansRemoved: number;
  migratedHomesRemoved: number;
  staleTempHomesRemoved: number;
  htmlRenderOrphansRemoved: number;
  sandboxRecoveryFilesRemoved: number;
  sandboxRecoveryReclaimedBytes: number;
}

function readSubdirectories(root: string): fs.Dirent[] {
  if (!fs.existsSync(root)) return [];
  try {
    return fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return [];
  }
}

function isExpiredOrphanDirectory(
  name: string,
  fullPath: string,
  knownThreadIds: ReadonlySet<string>,
  activeIds: ReadonlySet<string>,
  now: number,
  orphanGraceMs: number,
): boolean {
  if (!UUID_SESSION_ID.test(name)) return false;
  if (knownThreadIds.has(name) || activeIds.has(name)) return false;
  try {
    const stat = fs.statSync(fullPath);
    return now - stat.mtimeMs >= orphanGraceMs;
  } catch {
    return false;
  }
}

function removeDirectoryQuietly(target: string): boolean {
  try {
    fs.rmSync(target, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** 清理遗留在会话 home 里的包管理器/工具链缓存目录，保留会话历史与配置。 */
function pruneSessionToolchainCaches(homeDir: string): number {
  let removed = 0;
  for (const name of SESSION_TOOLCHAIN_CACHE_DIRS) {
    const target = path.join(homeDir, name);
    if (!fs.existsSync(target)) continue;
    if (removeDirectoryQuietly(target)) removed += 1;
  }
  return removed;
}

/**
 * 定期清理 `/data` 下可安全回收的运行缓存、调试日志、孤儿会话目录与过期沙箱快照，
 * 保持容器磁盘占用长期受控，同时保留所有有效会话历史、登录态与用户文件。
 */
export async function runStorageMaintenance(
  options: StorageMaintenanceOptions,
): Promise<StorageMaintenanceReport> {
  const dataDir = options.dataDir ?? DATA_DIR;
  const tempRuntimeDir = options.tempRuntimeDir ?? runtimeTempRoot();
  const knownThreadIds = options.knownThreadIds;
  const persistedRuntime =
    options.persistedRuntimeThreadIds ??
    (usingDatabase() ? await listPersistedRuntimeThreadIds() : new Set<string>());
  const activeRuntime = options.activeRuntimeThreadIds ?? new Set<string>();
  const activeBrowser = options.activeBrowserThreadIds ?? new Set<string>();
  const now = options.now ?? Date.now();
  const orphanGraceMs = options.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS;

  const report: StorageMaintenanceReport = {
    codexArtifactsRemoved: 0,
    codexOrphansRemoved: 0,
    browserCachesRemoved: 0,
    browserOrphansRemoved: 0,
    dshCachesRemoved: 0,
    dshOrphansRemoved: 0,
    migratedHomesRemoved: 0,
    staleTempHomesRemoved: 0,
    htmlRenderOrphansRemoved: 0,
    sandboxRecoveryFilesRemoved: 0,
    sandboxRecoveryReclaimedBytes: 0,
  };

  // 1. Codex 会话目录：清孤儿目录与已迁移入库的旧目录；对未迁移的闲置会话仅清 `.tmp/`、`logs_*.sqlite*` 与工具链缓存
  const codexRoot = path.join(dataDir, "codex-home");
  for (const entry of readSubdirectories(codexRoot)) {
    const dir = path.join(codexRoot, entry.name);
    if (activeRuntime.has(entry.name)) continue;
    if (isExpiredOrphanDirectory(entry.name, dir, knownThreadIds, activeRuntime, now, orphanGraceMs)) {
      if (removeDirectoryQuietly(dir)) report.codexOrphansRemoved += 1;
      continue;
    }
    if (UUID_SESSION_ID.test(entry.name) && persistedRuntime.has(entry.name)) {
      if (removeDirectoryQuietly(dir)) report.migratedHomesRemoved += 1;
      continue;
    }
    report.codexArtifactsRemoved += pruneCodexSessionArtifacts(dir).removedPaths + pruneSessionToolchainCaches(dir);
  }

  // 2. 浏览器目录：清孤儿目录；对闲置会话清指标、组件下载缓存与网页缓存（保留 Cookies/LocalStorage）
  const browsersRoot = path.join(dataDir, "browsers");
  for (const entry of readSubdirectories(browsersRoot)) {
    const dir = path.join(browsersRoot, entry.name);
    if (activeBrowser.has(entry.name)) continue;
    if (isExpiredOrphanDirectory(entry.name, dir, knownThreadIds, activeBrowser, now, orphanGraceMs)) {
      if (removeDirectoryQuietly(dir)) report.browserOrphansRemoved += 1;
      continue;
    }
    report.browserCachesRemoved += pruneBrowserProfileCaches(dir).removedPaths;
  }

  // 3. DSH 会话目录：清孤儿目录与已迁移入库的旧目录；对未迁移的闲置会话清历史工具链缓存
  const dshRoot = path.join(dataDir, "dsh-home");
  for (const entry of readSubdirectories(dshRoot)) {
    const dir = path.join(dshRoot, entry.name);
    if (activeRuntime.has(entry.name)) continue;
    if (isExpiredOrphanDirectory(entry.name, dir, knownThreadIds, activeRuntime, now, orphanGraceMs)) {
      if (removeDirectoryQuietly(dir)) report.dshOrphansRemoved += 1;
      continue;
    }
    if (UUID_SESSION_ID.test(entry.name) && persistedRuntime.has(entry.name)) {
      if (removeDirectoryQuietly(dir)) report.migratedHomesRemoved += 1;
      continue;
    }
    report.dshCachesRemoved += pruneSessionToolchainCaches(dir);
  }

  // 4. 清理异常崩溃残留的非活跃临时运行目录（/tmp/cca-runtime/{codex,dsh}/*）
  for (const engine of ["codex", "dsh"] as const) {
    const engineTempRoot = path.join(tempRuntimeDir, engine);
    for (const entry of readSubdirectories(engineTempRoot)) {
      if (activeRuntime.has(entry.name)) continue;
      const dir = path.join(engineTempRoot, entry.name);
      try {
        const stat = fs.statSync(dir);
        if (now - stat.mtimeMs < orphanGraceMs) continue;
      } catch {
        continue;
      }
      cleanupRuntimeTempHome(dir);
      if (!fs.existsSync(dir)) report.staleTempHomesRemoved += 1;
    }
  }

  // 4. HTML 渲染快照孤儿目录
  const htmlRoot = path.join(dataDir, "html-renders");
  for (const entry of readSubdirectories(htmlRoot)) {
    const dir = path.join(htmlRoot, entry.name);
    if (isExpiredOrphanDirectory(entry.name, dir, knownThreadIds, activeRuntime, now, orphanGraceMs)) {
      if (removeDirectoryQuietly(dir)) report.htmlRenderOrphansRemoved += 1;
    }
  }

  // 5. 沙箱同步失败恢复快照裁剪
  const sandbox = await pruneSandboxRecoveryDir(path.join(dataDir, "sandbox-recovery"), { now });
  report.sandboxRecoveryFilesRemoved = sandbox.removedFiles;
  report.sandboxRecoveryReclaimedBytes = sandbox.reclaimedBytes;

  return report;
}

export function hasStorageMaintenanceWork(report: StorageMaintenanceReport): boolean {
  return (
    report.codexArtifactsRemoved > 0 ||
    report.codexOrphansRemoved > 0 ||
    report.browserCachesRemoved > 0 ||
    report.browserOrphansRemoved > 0 ||
    report.dshCachesRemoved > 0 ||
    report.dshOrphansRemoved > 0 ||
    report.migratedHomesRemoved > 0 ||
    report.staleTempHomesRemoved > 0 ||
    report.htmlRenderOrphansRemoved > 0 ||
    report.sandboxRecoveryFilesRemoved > 0
  );
}
