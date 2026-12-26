import { useState } from "react";
import { Check, ChevronLeft, Loader2, Pause, Play, Trash2, X } from "lucide-react";
import type { BotCronJob } from "../../lib/botClient";
import { cn } from "../../lib/utils";
import { CRON_PRESETS, dateTimeFormatter } from "./botUtils";

export interface BotCronsPanelProps {
  crons: readonly BotCronJob[];
  busy: boolean;
  runningCronId: string | null;
  error: string;
  onBack: () => void;
  onClose: () => void;
  onCreateCron: (input: { name: string; cronExpr: string; prompt: string }) => Promise<boolean>;
  onToggleCron: (job: BotCronJob) => Promise<void>;
  onDeleteCron: (jobId: string) => Promise<void>;
  onRunCronNow: (jobId: string) => Promise<void>;
}

export function BotCronsPanel({
  crons,
  busy,
  runningCronId,
  error,
  onBack,
  onClose,
  onCreateCron,
  onToggleCron,
  onDeleteCron,
  onRunCronNow,
}: BotCronsPanelProps) {
  const [cronName, setCronName] = useState("");
  const [cronExpr, setCronExpr] = useState("0 9 * * *");
  const [cronPrompt, setCronPrompt] = useState("");

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const ok = await onCreateCron({
      name: cronName,
      cronExpr,
      prompt: cronPrompt,
    });
    if (ok) {
      setCronName("");
      setCronPrompt("");
    }
  };

  return (
    <>
      <div className="flex h-[var(--workspace-topbar-height,52px)] shrink-0 items-center justify-between gap-2 border-b border-[var(--bt-line)] px-3.5">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[13px] font-medium text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
        >
          <ChevronLeft className="size-4" strokeWidth={1.75} />
          <span>定时任务</span>
        </button>
        <button
          type="button"
          aria-label="关闭详情"
          onClick={onClose}
          className="dsb-round-btn flex size-8 items-center justify-center rounded-full"
        >
          <X className="size-4" strokeWidth={1.75} />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <p className="mb-3 text-[12px] leading-5 text-[var(--bt-ink-3)]">
          到期时自动在后台运行（支持联网搜索与历史会话检索）并主动推送进你的个人对话流。也可以直接在聊天里让助手帮你创建。
        </p>

        {error && (
          <div className="mb-3 rounded-xl border border-[var(--bt-danger)]/25 bg-red-50 px-3 py-2 text-[12px] text-red-700 dark:bg-red-950/50 dark:text-red-300">
            {error}
          </div>
        )}

        {/* 新建定时任务表单 */}
        <form onSubmit={(e) => void handleSubmit(e)} className="dsb-detail-card mb-4 space-y-2.5 p-3">
          <div className="text-[12px] font-medium text-[var(--bt-ink)]">新建定时推送</div>
          <input
            type="text"
            value={cronName}
            onChange={(e) => setCronName(e.target.value)}
            placeholder="任务名称（如：每日 AI 早报）"
            required
            className="w-full rounded-lg border border-[var(--bt-line-2)] bg-transparent px-2.5 py-1.5 text-[12.5px] text-[var(--bt-ink)] outline-none placeholder:text-[var(--bt-ink-3)] focus:border-[var(--bt-accent-fg)]"
          />
          <div>
            <input
              type="text"
              value={cronExpr}
              onChange={(e) => setCronExpr(e.target.value)}
              placeholder="5 段 Cron：分 时 日 月 周"
              required
              className="w-full rounded-lg border border-[var(--bt-line-2)] bg-transparent px-2.5 py-1.5 font-mono text-[12px] text-[var(--bt-ink)] outline-none placeholder:text-[var(--bt-ink-3)] focus:border-[var(--bt-accent-fg)]"
            />
            <div className="mt-1.5 flex flex-wrap gap-1">
              {CRON_PRESETS.map((preset) => (
                <button
                  key={preset.expr}
                  type="button"
                  onClick={() => setCronExpr(preset.expr)}
                  className={cn(
                    "rounded-full border px-2 py-0.5 text-[11px] transition-colors",
                    cronExpr === preset.expr
                      ? "border-[var(--bt-accent-fg)] bg-[var(--bt-accent-soft)] text-[var(--bt-accent-fg)]"
                      : "border-[var(--bt-line)] text-[var(--bt-ink-3)] hover:text-[var(--bt-ink)]",
                  )}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>
          <textarea
            rows={2}
            value={cronPrompt}
            onChange={(e) => setCronPrompt(e.target.value)}
            placeholder="到期时要执行的内容（如：搜索今天最重要的 3 条 AI 新闻并用要点总结）"
            required
            className="w-full resize-none rounded-lg border border-[var(--bt-line-2)] bg-transparent px-2.5 py-1.5 text-[12.5px] leading-5 text-[var(--bt-ink)] outline-none placeholder:text-[var(--bt-ink-3)] focus:border-[var(--bt-accent-fg)]"
          />
          <button
            type="submit"
            disabled={busy || !cronName.trim() || !cronExpr.trim() || !cronPrompt.trim()}
            className="flex h-8 w-full items-center justify-center rounded-lg bg-[var(--bt-accent)] text-[12.5px] font-medium text-white transition-colors hover:bg-[var(--bt-accent-hover)] disabled:opacity-45"
          >
            {busy ? "创建中…" : "添加定时任务"}
          </button>
        </form>

        {/* 已有定时任务列表 */}
        {crons.length === 0 ? (
          <div className="dsb-detail-card px-4 py-6 text-center text-[12.5px] text-[var(--bt-ink-3)]">
            暂无定时任务
          </div>
        ) : (
          <div className="space-y-2.5">
            {crons.map((job) => (
              <div key={job.id} className="dsb-detail-card space-y-1.5 p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          job.enabled ? "bg-emerald-500" : "bg-[var(--bt-ink-3)]",
                        )}
                      />
                      <span className="truncate text-[13px] font-medium text-[var(--bt-ink)]">
                        {job.name}
                      </span>
                    </div>
                    <div className="mt-0.5 font-mono text-[11.5px] text-[var(--bt-ink-3)]">
                      {job.cronExpr}
                      {job.enabled && job.nextRunAt
                        ? ` · 下次 ${dateTimeFormatter.format(new Date(job.nextRunAt))}`
                        : " · 已暂停"}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      title="立即运行一次"
                      aria-label="立即运行一次"
                      disabled={runningCronId !== null}
                      onClick={() => void onRunCronNow(job.id)}
                      className="flex size-6 items-center justify-center rounded-md text-[var(--bt-ink-2)] hover:bg-[var(--bt-hover)] hover:text-[var(--bt-accent-fg)] disabled:opacity-40"
                    >
                      {runningCronId === job.id ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Play className="size-3.5" strokeWidth={1.75} />
                      )}
                    </button>
                    <button
                      type="button"
                      title={job.enabled ? "暂停" : "启用"}
                      aria-label={job.enabled ? "暂停" : "启用"}
                      onClick={() => void onToggleCron(job)}
                      className="flex size-6 items-center justify-center rounded-md text-[var(--bt-ink-2)] hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink)]"
                    >
                      {job.enabled ? (
                        <Pause className="size-3.5" strokeWidth={1.75} />
                      ) : (
                        <Check className="size-3.5" strokeWidth={1.75} />
                      )}
                    </button>
                    <button
                      type="button"
                      title="删除"
                      aria-label="删除"
                      onClick={() => void onDeleteCron(job.id)}
                      className="flex size-6 items-center justify-center rounded-md text-[var(--bt-ink-3)] hover:bg-[var(--bt-hover)] hover:text-[var(--bt-danger)]"
                    >
                      <Trash2 className="size-3.5" strokeWidth={1.75} />
                    </button>
                  </div>
                </div>

                <p className="line-clamp-2 text-[12px] leading-5 text-[var(--bt-ink-2)]">
                  {job.prompt}
                </p>

                {job.lastRunAt && (
                  <div className="text-[11px] text-[var(--bt-ink-3)]">
                    上次执行：{dateTimeFormatter.format(new Date(job.lastRunAt))}
                    {job.lastStatus === "error" && job.lastError
                      ? ` · 失败：${job.lastError}`
                      : " · 成功"}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
