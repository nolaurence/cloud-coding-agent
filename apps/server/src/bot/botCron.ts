import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BOT_CRON_FILE } from "../env.js";
import { databaseDialect, query, transaction, upsert, usingDatabase } from "../db.js";
import { botStore, type BotStore } from "./botStore.js";
import type { BotCronJob } from "./botTypes.js";

const DEFAULT_TICK_MS = 30_000;
const MAX_CRON_JOBS_PER_USER = 30;
const MAX_SCAN_DAYS = 366;

interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

interface CronRow {
  id: string;
  user_id: string;
  name: string;
  cron_expr: string;
  prompt: string;
  enabled: number | boolean;
  last_run_at: number | string | null;
  last_status: string | null;
  last_error: string | null;
  next_run_at: number | string | null;
  created_at: number | string;
  updated_at: number | string;
}

function toNum(value: number | string | null | undefined, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function toNullableNum(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = toNum(value, Number.NaN);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  fieldLabel: string,
  normalizeValue?: (n: number) => number,
): Set<number> {
  const out = new Set<number>();
  const parts = raw.split(",");
  for (const part of parts) {
    const token = part.trim();
    if (!token) throw new Error(`Cron 表达式「${fieldLabel}」字段格式无效`);
    const [rangePart, stepPart, extra] = token.split("/");
    if (extra !== undefined) throw new Error(`Cron 表达式「${fieldLabel}」字段步长格式无效`);
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Cron 表达式「${fieldLabel}」字段步长必须为正整数`);
    }

    let start = min;
    let end = max;
    if (rangePart === "*") {
      // keep [min, max]
    } else if (rangePart && rangePart.includes("-")) {
      const [rawStart, rawEnd, more] = rangePart.split("-");
      if (more !== undefined || !rawStart || !rawEnd) {
        throw new Error(`Cron 表达式「${fieldLabel}」字段范围无效`);
      }
      start = Number(rawStart);
      end = Number(rawEnd);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) {
        throw new Error(`Cron 表达式「${fieldLabel}」字段范围无效`);
      }
    } else {
      const single = Number(rangePart);
      if (!Number.isInteger(single)) {
        throw new Error(`Cron 表达式「${fieldLabel}」字段包含非数字值`);
      }
      start = single;
      end = stepPart !== undefined ? max : single;
    }

    if (start < min || end > max) {
      throw new Error(`Cron 表达式「${fieldLabel}」字段取值范围应为 ${min}-${max}`);
    }

    for (let value = start; value <= end; value += step) {
      out.add(normalizeValue ? normalizeValue(value) : value);
    }
  }
  if (out.size === 0) throw new Error(`Cron 表达式「${fieldLabel}」字段未匹配任何时间`);
  return out;
}

export function parseCronExpression(expr: string): ParsedCron {
  const trimmed = expr.trim().replace(/\s+/g, " ");
  const fields = trimmed.split(" ");
  if (fields.length !== 5) {
    throw new Error("Cron 表达式必须是 5 段格式：分 时 日 月 周（例如：0 9 * * *）");
  }
  const [minF, hourF, domF, monthF, dowF] = fields as [string, string, string, string, string];
  return {
    minutes: parseCronField(minF, 0, 59, "分"),
    hours: parseCronField(hourF, 0, 23, "时"),
    daysOfMonth: parseCronField(domF, 1, 31, "日"),
    months: parseCronField(monthF, 1, 12, "月"),
    daysOfWeek: parseCronField(dowF, 0, 7, "周", (v) => (v === 7 ? 0 : v)),
    domWildcard: domF === "*",
    dowWildcard: dowF === "*",
  };
}

export function computeNextCronRun(expr: string, fromMs = Date.now()): number {
  const parsed = parseCronExpression(expr);
  const cursor = new Date(fromMs);
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const deadline = fromMs + MAX_SCAN_DAYS * 24 * 60 * 60 * 1000;

  while (cursor.getTime() <= deadline) {
    const month = cursor.getMonth() + 1;
    if (!parsed.months.has(month)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    const dom = cursor.getDate();
    const dow = cursor.getDay();
    const dayMatches =
      parsed.domWildcard && parsed.dowWildcard
        ? true
        : parsed.domWildcard
          ? parsed.daysOfWeek.has(dow)
          : parsed.dowWildcard
            ? parsed.daysOfMonth.has(dom)
            : parsed.daysOfMonth.has(dom) || parsed.daysOfWeek.has(dow);

    if (!dayMatches) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    if (!parsed.hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }

    if (!parsed.minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }

    return cursor.getTime();
  }

  throw new Error("Cron 表达式在未来一年内没有匹配的执行时间");
}

function rowToJob(row: CronRow): BotCronJob {
  const status =
    row.last_status === "ok" || row.last_status === "error" ? row.last_status : null;
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    cronExpr: row.cron_expr,
    prompt: row.prompt,
    enabled: Boolean(row.enabled),
    lastRunAt: toNullableNum(row.last_run_at),
    lastStatus: status,
    lastError: row.last_error ?? null,
    nextRunAt: toNullableNum(row.next_run_at),
    createdAt: toNum(row.created_at, Date.now()),
    updatedAt: toNum(row.updated_at, Date.now()),
  };
}

function normalizeJob(raw: unknown): BotCronJob | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.id !== "string" ||
    !obj.id ||
    typeof obj.userId !== "string" ||
    !obj.userId ||
    typeof obj.name !== "string" ||
    typeof obj.cronExpr !== "string" ||
    typeof obj.prompt !== "string"
  ) {
    return null;
  }
  return {
    id: obj.id,
    userId: obj.userId,
    name: obj.name,
    cronExpr: obj.cronExpr,
    prompt: obj.prompt,
    enabled: obj.enabled !== false,
    lastRunAt: typeof obj.lastRunAt === "number" ? obj.lastRunAt : null,
    lastStatus: obj.lastStatus === "ok" || obj.lastStatus === "error" ? obj.lastStatus : null,
    lastError: typeof obj.lastError === "string" ? obj.lastError : null,
    nextRunAt: typeof obj.nextRunAt === "number" ? obj.nextRunAt : null,
    createdAt: typeof obj.createdAt === "number" ? obj.createdAt : Date.now(),
    updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : Date.now(),
  };
}

export class BotCronStore {
  private readonly filePath: string;
  private readonly targetBotStore: BotStore;
  private fileJobs: BotCronJob[] = [];
  private fileQueue: Promise<void> = Promise.resolve();
  private initialized = false;

  constructor(filePath = BOT_CRON_FILE, targetBotStore = botStore) {
    this.filePath = filePath;
    this.targetBotStore = targetBotStore;
  }

  private readJsonFile(): BotCronJob[] {
    try {
      if (!fs.existsSync(this.filePath)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.map(normalizeJob).filter((job): job is BotCronJob => job !== null);
    } catch {
      return [];
    }
  }

  private writeJsonFile(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.fileJobs, null, 2), "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  private enqueueFileTask<T>(task: () => T): Promise<T> {
    const result = this.fileQueue.then(task, task);
    this.fileQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async init(): Promise<void> {
    if (usingDatabase()) {
      const { rows } = await query<{ count: number | string }>(
        "SELECT COUNT(*) AS count FROM bot_cron_jobs",
      );
      const dbEmpty = toNum(rows[0]?.count, 0) === 0;
      if (dbEmpty && fs.existsSync(this.filePath)) {
        const legacy = this.readJsonFile();
        if (legacy.length > 0) {
          console.log(`[cca] migrating bot cron jobs -> ${databaseDialect()}`);
          await transaction(async (txQuery) => {
            for (const job of legacy) {
              await upsert(
                {
                  table: "bot_cron_jobs",
                  values: {
                    id: job.id,
                    user_id: job.userId,
                    name: job.name,
                    cron_expr: job.cronExpr,
                    prompt: job.prompt,
                    enabled: job.enabled ? 1 : 0,
                    last_run_at: job.lastRunAt,
                    last_status: job.lastStatus,
                    last_error: job.lastError,
                    next_run_at: job.nextRunAt,
                    created_at: job.createdAt,
                    updated_at: job.updatedAt,
                  },
                  conflictColumns: ["id"],
                },
                txQuery,
              );
            }
          });
        }
      }
      this.initialized = true;
      return;
    }

    this.fileJobs = this.readJsonFile();
    this.initialized = true;
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) await this.init();
  }

  async notifyCronsChanged(userId: string): Promise<void> {
    const crons = await this.listJobs(userId);
    this.targetBotStore.emitLive(userId, { type: "crons_changed", crons });
  }

  async listJobs(userId: string): Promise<BotCronJob[]> {
    await this.ensureInitialized();
    if (usingDatabase()) {
      const { rows } = await query<CronRow>(
        "SELECT id, user_id, name, cron_expr, prompt, enabled, last_run_at, last_status, last_error, next_run_at, created_at, updated_at FROM bot_cron_jobs WHERE user_id = ? ORDER BY created_at DESC",
        [userId],
      );
      return rows.map(rowToJob);
    }
    return this.enqueueFileTask(() =>
      this.fileJobs
        .filter((job) => job.userId === userId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((job) => ({ ...job })),
    );
  }

  async getJob(userId: string, jobId: string): Promise<BotCronJob | null> {
    await this.ensureInitialized();
    if (usingDatabase()) {
      const { rows } = await query<CronRow>(
        "SELECT id, user_id, name, cron_expr, prompt, enabled, last_run_at, last_status, last_error, next_run_at, created_at, updated_at FROM bot_cron_jobs WHERE id = ? AND user_id = ?",
        [jobId, userId],
      );
      return rows[0] ? rowToJob(rows[0]) : null;
    }
    return this.enqueueFileTask(() => {
      const found = this.fileJobs.find((job) => job.id === jobId && job.userId === userId);
      return found ? { ...found } : null;
    });
  }

  async listDueJobs(now = Date.now()): Promise<BotCronJob[]> {
    await this.ensureInitialized();
    if (usingDatabase()) {
      const { rows } = await query<CronRow>(
        "SELECT id, user_id, name, cron_expr, prompt, enabled, last_run_at, last_status, last_error, next_run_at, created_at, updated_at FROM bot_cron_jobs WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
        [now],
      );
      return rows.map(rowToJob);
    }
    return this.enqueueFileTask(() =>
      this.fileJobs
        .filter((job) => job.enabled && job.nextRunAt !== null && job.nextRunAt <= now)
        .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0))
        .map((job) => ({ ...job })),
    );
  }

  async createJob(
    userId: string,
    input: { name: string; cronExpr: string; prompt: string; enabled?: boolean },
    now = Date.now(),
  ): Promise<BotCronJob> {
    await this.ensureInitialized();
    const existing = await this.listJobs(userId);
    if (existing.length >= MAX_CRON_JOBS_PER_USER) {
      throw new Error(`最多可创建 ${MAX_CRON_JOBS_PER_USER} 个定时任务`);
    }

    const name = input.name.replace(/\s+/g, " ").trim();
    const cronExpr = input.cronExpr.trim().replace(/\s+/g, " ");
    const prompt = input.prompt.trim();
    if (!name) throw new Error("定时任务名称不能为空");
    if (name.length > 80) throw new Error("定时任务名称不能超过 80 个字符");
    if (!prompt) throw new Error("定时任务内容不能为空");
    if (prompt.length > 4000) throw new Error("定时任务内容不能超过 4000 个字符");

    const enabled = input.enabled !== false;
    const nextRunAt = enabled ? computeNextCronRun(cronExpr, now) : null;
    // Validate cron even if created disabled
    if (!enabled) parseCronExpression(cronExpr);

    const job: BotCronJob = {
      id: `bot_cron_${crypto.randomUUID()}`,
      userId,
      name,
      cronExpr,
      prompt,
      enabled,
      lastRunAt: null,
      lastStatus: null,
      lastError: null,
      nextRunAt,
      createdAt: now,
      updatedAt: now,
    };

    if (usingDatabase()) {
      await upsert({
        table: "bot_cron_jobs",
        values: {
          id: job.id,
          user_id: job.userId,
          name: job.name,
          cron_expr: job.cronExpr,
          prompt: job.prompt,
          enabled: job.enabled ? 1 : 0,
          last_run_at: job.lastRunAt,
          last_status: job.lastStatus,
          last_error: job.lastError,
          next_run_at: job.nextRunAt,
          created_at: job.createdAt,
          updated_at: job.updatedAt,
        },
        conflictColumns: ["id"],
      });
    } else {
      await this.enqueueFileTask(() => {
        this.fileJobs.push({ ...job });
        this.writeJsonFile();
      });
    }

    await this.notifyCronsChanged(userId);
    return job;
  }

  async updateJob(
    userId: string,
    jobId: string,
    patch: { name?: string; cronExpr?: string; prompt?: string; enabled?: boolean },
    now = Date.now(),
  ): Promise<BotCronJob> {
    const current = await this.getJob(userId, jobId);
    if (!current) throw new Error("定时任务不存在");

    const name = patch.name !== undefined ? patch.name.replace(/\s+/g, " ").trim() : current.name;
    const cronExpr =
      patch.cronExpr !== undefined ? patch.cronExpr.trim().replace(/\s+/g, " ") : current.cronExpr;
    const prompt = patch.prompt !== undefined ? patch.prompt.trim() : current.prompt;
    const enabled = patch.enabled !== undefined ? patch.enabled : current.enabled;

    if (!name) throw new Error("定时任务名称不能为空");
    if (name.length > 80) throw new Error("定时任务名称不能超过 80 个字符");
    if (!prompt) throw new Error("定时任务内容不能为空");
    parseCronExpression(cronExpr);

    const scheduleChanged = cronExpr !== current.cronExpr || enabled !== current.enabled;
    const nextRunAt = enabled
      ? scheduleChanged || current.nextRunAt === null
        ? computeNextCronRun(cronExpr, now)
        : current.nextRunAt
      : null;

    const updated: BotCronJob = {
      ...current,
      name,
      cronExpr,
      prompt,
      enabled,
      nextRunAt,
      updatedAt: now,
    };

    await this.saveJobState(updated);
    await this.notifyCronsChanged(userId);
    return updated;
  }

  async saveJobState(job: BotCronJob): Promise<void> {
    await this.ensureInitialized();
    if (usingDatabase()) {
      await upsert({
        table: "bot_cron_jobs",
        values: {
          id: job.id,
          user_id: job.userId,
          name: job.name,
          cron_expr: job.cronExpr,
          prompt: job.prompt,
          enabled: job.enabled ? 1 : 0,
          last_run_at: job.lastRunAt,
          last_status: job.lastStatus,
          last_error: job.lastError,
          next_run_at: job.nextRunAt,
          created_at: job.createdAt,
          updated_at: job.updatedAt,
        },
        conflictColumns: ["id"],
        updateColumns: [
          "name",
          "cron_expr",
          "prompt",
          "enabled",
          "last_run_at",
          "last_status",
          "last_error",
          "next_run_at",
          "updated_at",
        ],
      });
      return;
    }

    await this.enqueueFileTask(() => {
      const idx = this.fileJobs.findIndex((item) => item.id === job.id);
      if (idx === -1) this.fileJobs.push({ ...job });
      else this.fileJobs[idx] = { ...job };
      this.writeJsonFile();
    });
  }

  async deleteJob(userId: string, jobId: string): Promise<boolean> {
    await this.ensureInitialized();
    let deleted = false;
    if (usingDatabase()) {
      const existing = await this.getJob(userId, jobId);
      if (existing) {
        await query("DELETE FROM bot_cron_jobs WHERE id = ? AND user_id = ?", [jobId, userId]);
        deleted = true;
      }
    } else {
      deleted = await this.enqueueFileTask(() => {
        const before = this.fileJobs.length;
        this.fileJobs = this.fileJobs.filter(
          (item) => !(item.id === jobId && item.userId === userId),
        );
        if (this.fileJobs.length !== before) {
          this.writeJsonFile();
          return true;
        }
        return false;
      });
    }
    if (deleted) await this.notifyCronsChanged(userId);
    return deleted;
  }
}

export const botCronStore = new BotCronStore();

export type BotCronExecutor = (job: BotCronJob) => Promise<void>;

export class BotCronScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly runningJobs = new Set<string>();

  constructor(
    private readonly cronStore: BotCronStore,
    private readonly executor: BotCronExecutor,
  ) {}

  start(intervalMs = DEFAULT_TICK_MS): void {
    this.stop();
    this.timer = setInterval(() => {
      void this.tick().catch((error) => {
        console.error("[cca-bot-cron] 定时巡检异常", error);
      });
    }, intervalMs);
    this.timer.unref?.();
    void this.tick().catch((error) => {
      console.error("[cca-bot-cron] 启动巡检异常", error);
    });
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(now = Date.now()): Promise<number> {
    const due = await this.cronStore.listDueJobs(now);
    let started = 0;
    for (const job of due) {
      if (this.runningJobs.has(job.id)) continue;
      started += 1;
      void this.runJob(job, now);
    }
    return started;
  }

  async runJob(job: BotCronJob, now = Date.now()): Promise<BotCronJob> {
    if (this.runningJobs.has(job.id)) {
      throw new Error("该定时任务正在执行中");
    }
    this.runningJobs.add(job.id);

    // Advance nextRunAt immediately so overlapping ticks do not double-fire
    const nextRunAt = job.enabled ? computeNextCronRun(job.cronExpr, now) : null;
    const runningSnapshot: BotCronJob = {
      ...job,
      nextRunAt,
      updatedAt: now,
    };
    await this.cronStore.saveJobState(runningSnapshot);

    try {
      await this.executor(runningSnapshot);
      const finished: BotCronJob = {
        ...runningSnapshot,
        lastRunAt: Date.now(),
        lastStatus: "ok",
        lastError: null,
        updatedAt: Date.now(),
      };
      await this.cronStore.saveJobState(finished);
      await this.cronStore.notifyCronsChanged(job.userId);
      return finished;
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      const failed: BotCronJob = {
        ...runningSnapshot,
        lastRunAt: Date.now(),
        lastStatus: "error",
        lastError: errMsg.slice(0, 500),
        updatedAt: Date.now(),
      };
      await this.cronStore.saveJobState(failed);
      await this.cronStore.notifyCronsChanged(job.userId);
      throw error;
    } finally {
      this.runningJobs.delete(job.id);
    }
  }
}
