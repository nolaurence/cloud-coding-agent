import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { pruneSandboxRecoveryDir } from "./dockerSandbox.js";
import { hasStorageMaintenanceWork, runStorageMaintenance } from "./storageMaintenance.js";

test("storage maintenance cleans idle caches and expired orphan dirs while preserving active and recent sessions", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cca-storage-maint-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const now = 1_800_000_000_000;
  const oldDate = new Date(now - 2 * 60 * 60 * 1000);
  const recentDate = new Date(now - 5 * 60 * 1000);

  const idleKnown = randomUUID();
  const activeKnown = randomUUID();
  const oldOrphan = randomUUID();
  const recentOrphan = randomUUID();

  // Codex: idle known (prune .tmp & logs_*.sqlite*, keep sessions), active known (untouched), old orphan (deleted), recent orphan (kept)
  for (const id of [idleKnown, activeKnown, oldOrphan, recentOrphan]) {
    const dir = path.join(dataDir, "codex-home", id);
    fs.mkdirSync(path.join(dir, ".tmp", "plugins"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".tmp", "plugins", "a"), "plugin");
    fs.writeFileSync(path.join(dir, "logs_1.sqlite"), "log");
    fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(dir, "sessions", "s.jsonl"), "{}\n");
    const stamp = id === recentOrphan ? recentDate : oldDate;
    fs.utimesSync(dir, stamp, stamp);
  }
  // Non-UUID dir like model-discovery should never be deleted as orphan, only pruned.
  const modelDiscovery = path.join(dataDir, "codex-home", "model-discovery");
  fs.mkdirSync(path.join(modelDiscovery, ".tmp", "plugins"), { recursive: true });
  fs.utimesSync(modelDiscovery, oldDate, oldDate);

  // Browsers: idle known (prune metrics/cache, keep cookies), active known (untouched), old orphan (deleted)
  for (const id of [idleKnown, activeKnown, oldOrphan]) {
    const dir = path.join(dataDir, "browsers", id);
    fs.mkdirSync(path.join(dir, "BrowserMetrics"), { recursive: true });
    fs.writeFileSync(path.join(dir, "BrowserMetrics", "m.pma"), "metrics");
    fs.mkdirSync(path.join(dir, "Default"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Default", "Cookies"), "cookies");
    fs.utimesSync(dir, oldDate, oldDate);
  }

  // DSH: idle known (prune .cargo/.rustup while keeping sessions), old orphan (deleted)
  const dshIdle = path.join(dataDir, "dsh-home", idleKnown);
  fs.mkdirSync(path.join(dshIdle, ".cargo"), { recursive: true });
  fs.writeFileSync(path.join(dshIdle, ".cargo", "registry"), "cargo");
  fs.mkdirSync(path.join(dshIdle, ".rustup"), { recursive: true });
  fs.writeFileSync(path.join(dshIdle, ".rustup", "toolchain"), "rustup");
  fs.mkdirSync(path.join(dshIdle, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(dshIdle, "sessions", "events.jsonl.zstd"), "keep");
  fs.utimesSync(dshIdle, oldDate, oldDate);

  const dshOrphan = path.join(dataDir, "dsh-home", oldOrphan);
  fs.mkdirSync(dshOrphan, { recursive: true });
  fs.utimesSync(dshOrphan, oldDate, oldDate);

  const htmlOrphan = path.join(dataDir, "html-renders", oldOrphan);
  fs.mkdirSync(htmlOrphan, { recursive: true });
  fs.utimesSync(htmlOrphan, oldDate, oldDate);

  // Sandbox recovery: one expired file, one fresh file
  const recoveryDir = path.join(dataDir, "sandbox-recovery");
  fs.mkdirSync(recoveryDir, { recursive: true });
  const expiredRecovery = path.join(recoveryDir, "old.json");
  const freshRecovery = path.join(recoveryDir, "fresh.json");
  fs.writeFileSync(expiredRecovery, "x".repeat(1024));
  fs.writeFileSync(freshRecovery, "y".repeat(512));
  const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60 * 1000);
  fs.utimesSync(expiredRecovery, tenDaysAgo, tenDaysAgo);
  fs.utimesSync(freshRecovery, recentDate, recentDate);

  const report = await runStorageMaintenance({
    dataDir,
    knownThreadIds: new Set([idleKnown, activeKnown]),
    activeRuntimeThreadIds: new Set([activeKnown]),
    activeBrowserThreadIds: new Set([activeKnown]),
    now,
  });

  assert.equal(hasStorageMaintenanceWork(report), true);
  assert.equal(report.codexOrphansRemoved, 1);
  assert.equal(report.browserOrphansRemoved, 1);
  assert.equal(report.dshCachesRemoved, 2);
  assert.equal(report.dshOrphansRemoved, 1);
  assert.equal(report.htmlRenderOrphansRemoved, 1);
  assert.equal(report.sandboxRecoveryFilesRemoved, 1);
  assert.equal(report.sandboxRecoveryReclaimedBytes, 1024);

  // Idle known codex: pruned but session kept
  assert.equal(fs.existsSync(path.join(dataDir, "codex-home", idleKnown, ".tmp")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "codex-home", idleKnown, "logs_1.sqlite")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "codex-home", idleKnown, "sessions", "s.jsonl")), true);
  // Active known codex: untouched
  assert.equal(fs.existsSync(path.join(dataDir, "codex-home", activeKnown, ".tmp")), true);
  assert.equal(fs.existsSync(path.join(dataDir, "codex-home", activeKnown, "logs_1.sqlite")), true);
  // Old orphan deleted, recent orphan kept, model-discovery kept but pruned
  assert.equal(fs.existsSync(path.join(dataDir, "codex-home", oldOrphan)), false);
  assert.equal(fs.existsSync(path.join(dataDir, "codex-home", recentOrphan)), true);
  assert.equal(fs.existsSync(modelDiscovery), true);
  assert.equal(fs.existsSync(path.join(modelDiscovery, ".tmp")), false);

  // Browsers: idle pruned & cookies kept, active untouched, old orphan deleted
  assert.equal(fs.existsSync(path.join(dataDir, "browsers", idleKnown, "BrowserMetrics")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "browsers", idleKnown, "Default", "Cookies")), true);
  assert.equal(fs.existsSync(path.join(dataDir, "browsers", activeKnown, "BrowserMetrics")), true);
  assert.equal(fs.existsSync(path.join(dataDir, "browsers", oldOrphan)), false);

  // DSH idle caches pruned & sessions kept; orphans deleted
  assert.equal(fs.existsSync(path.join(dshIdle, ".cargo")), false);
  assert.equal(fs.existsSync(path.join(dshIdle, ".rustup")), false);
  assert.equal(fs.existsSync(path.join(dshIdle, "sessions", "events.jsonl.zstd")), true);
  assert.equal(fs.existsSync(dshOrphan), false);
  assert.equal(fs.existsSync(htmlOrphan), false);

  // Sandbox recovery: expired deleted, fresh kept
  assert.equal(fs.existsSync(expiredRecovery), false);
  assert.equal(fs.existsSync(freshRecovery), true);
});

test("sandbox recovery pruning enforces max bytes and max file count newest-first", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cca-recovery-quota-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = 1_800_000_000_000;
  for (let i = 1; i <= 4; i++) {
    const file = path.join(dir, `run-${i}.json`);
    fs.writeFileSync(file, "a".repeat(100));
    const stamp = new Date(now - (5 - i) * 1000);
    fs.utimesSync(file, stamp, stamp);
  }
  const result = await pruneSandboxRecoveryDir(dir, { now, maxBytes: 250, maxFiles: 3, maxAgeMs: 60_000 });
  assert.equal(result.removedFiles, 2);
  assert.equal(result.reclaimedBytes, 200);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["run-3.json", "run-4.json"]);
});
