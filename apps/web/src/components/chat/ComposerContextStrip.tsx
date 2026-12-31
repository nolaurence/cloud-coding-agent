import { useEffect, useState, type ReactNode } from "react";
import { Cpu, Folder, GitBranch, Sparkles } from "lucide-react";
import type { AgentRuntime, GitWorkspaceStatus } from "@cca/protocol";
import { request } from "../../lib/client";
import { cn } from "../../lib/utils";

/**
 * 对齐 t3code-chinese ComposerSurface.ContextStrip + BranchToolbar：
 * 位于输入卡片正下方的透明极简环境条：左侧工作区，右侧引擎/分支/上下文。
 */
export function ComposerContextStrip({
  projectId,
  projectName,
  runtime,
  onToggleRuntime,
  onOpenFiles,
  onOpenDiff,
  trailing,
}: {
  projectId?: string;
  projectName?: string;
  runtime?: AgentRuntime;
  /** 新建页提供快速切换 Codex / DeepSeek Harness 的便捷入口。 */
  onToggleRuntime?: (next: AgentRuntime) => void;
  onOpenFiles?: () => void;
  onOpenDiff?: () => void;
  trailing?: ReactNode;
}) {
  const [branch, setBranch] = useState<string | null>(null);

  useEffect(() => {
    if (!projectId) {
      setBranch(null);
      return;
    }
    let cancelled = false;
    void request<GitWorkspaceStatus>({ type: "project.git.status", projectId })
      .then((status) => {
        if (cancelled) return;
        setBranch(status.branch ?? (status.detached ? "detached HEAD" : null));
      })
      .catch(() => {
        if (!cancelled) setBranch(null);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const workspaceLabel = projectName || "工作区";
  const runtimeLabel = runtime === "dsh" ? "Harness" : "Codex";

  return (
    <div
      data-slot="composer-context-strip"
      className="flex items-center justify-between gap-3 px-2 pt-2 text-xs text-muted-foreground"
    >
      <div className="flex min-w-0 items-center gap-2">
        {onOpenFiles ? (
          <button
            type="button"
            onClick={onOpenFiles}
            title={`打开工作区：${workspaceLabel}`}
            className="inline-flex min-w-0 items-center gap-1.5 rounded-md px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <Folder className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            <span className="truncate">{workspaceLabel}</span>
          </button>
        ) : (
          <span className="inline-flex min-w-0 items-center gap-1.5 px-1 py-0.5">
            <Folder className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            <span className="truncate">{workspaceLabel}</span>
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {runtime && onToggleRuntime && (
          <button
            type="button"
            onClick={() => onToggleRuntime(runtime === "dsh" ? "codex" : "dsh")}
            title={`当前引擎：${runtime === "dsh" ? "DeepSeek Harness" : "Codex"}，点击切换`}
            className={cn(
              "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs transition-colors hover:bg-accent hover:text-foreground",
              runtime === "dsh" && "text-info-foreground",
            )}
          >
            {runtime === "dsh" ? (
              <Sparkles className="size-3 shrink-0" aria-hidden="true" />
            ) : (
              <Cpu className="size-3 shrink-0" aria-hidden="true" />
            )}
            <span>{runtimeLabel}</span>
          </button>
        )}

        {trailing}

        {branch && (
          onOpenDiff ? (
            <button
              type="button"
              onClick={onOpenDiff}
              title={`当前分支：${branch}（点击查看 Git 差异）`}
              className="inline-flex max-w-36 items-center gap-1 rounded-md px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <GitBranch className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              <span className="truncate font-mono text-[11.5px]">{branch}</span>
            </button>
          ) : (
            <span className="inline-flex max-w-36 items-center gap-1 px-1 py-0.5">
              <GitBranch className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              <span className="truncate font-mono text-[11.5px]">{branch}</span>
            </span>
          )
        )}
      </div>
    </div>
  );
}
