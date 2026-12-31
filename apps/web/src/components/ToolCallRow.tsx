import { memo, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  Brain,
  ChevronRight,
  Eye,
  Globe2,
  Search,
  SquarePen,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { isHtmlPreviewToolName, isHtmlRenderToolName, type ToolActivity } from "@cca/protocol";
import { cn } from "../lib/utils";
import {
  TimelineRowTimestamp,
  WorkLogDetails,
  WorkLogRow,
} from "./chat/WorkLog";

export type ToolKind = "reasoning" | "modify" | "read" | "search" | "command" | "web" | "other";

const targetKeys = [
  "path",
  "filePath",
  "filename",
  "file",
  "command",
  "cmd",
  "query",
  "pattern",
  "url",
];

/** 每种工具在行首显示的动作名。 */
export const TOOL_LABELS: Record<ToolKind, string> = {
  reasoning: "思考",
  modify: "编辑文件",
  read: "读取文件",
  search: "搜索代码",
  command: "运行命令",
  web: "访问网页",
  other: "调用工具",
};

function parseArgs(raw?: string): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function toolTarget(args: Record<string, unknown> | null): string | null {
  if (!args) return null;
  const records = [
    args,
    ...Object.values(args).filter(
      (value): value is Record<string, unknown> =>
        Boolean(value) && typeof value === "object" && !Array.isArray(value),
    ),
  ];
  for (const record of records) {
    for (const key of targetKeys) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return null;
}

export function toolKind(activity: ToolActivity): ToolKind {
  const name = activity.toolName.toLowerCase();
  if (/(reason|think|thought)/.test(name)) return "reasoning";
  if (/(bash|shell|terminal|exec|command)/.test(name)) return "command";
  if (/(edit|write|create|patch|replace|insert|delete|rename|move|apply)/.test(name)) {
    return "modify";
  }
  if (/(grep|glob|search|find|rg)/.test(name)) return "search";
  if (/(read|view|open_file|cat_file)/.test(name)) return "read";
  if (/(web|browser|fetch|http|url)/.test(name)) return "web";
  return "other";
}

/** 按调用次数排序，同次数保留首次出现的顺序。 */
export function toolCategoryKinds(activities: readonly ToolActivity[]): ToolKind[] {
  const counts = new Map<ToolKind, number>();
  const seen = new Set<string>();
  for (const activity of activities) {
    if (seen.has(activity.id)) continue;
    seen.add(activity.id);
    const kind = toolKind(activity);
    if (kind === "reasoning") continue;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [...counts.keys()].sort((left, right) => counts.get(right)! - counts.get(left)!);
}

export function processToolTitle(kinds: readonly ToolKind[], hasSubagents = false): string {
  const labels: Record<ToolKind, string> = {
    reasoning: "已完成分析",
    modify: "修改了文件",
    read: "已读取文件",
    search: "已搜索代码",
    command: "执行了命令",
    web: "已访问网页",
    other: "已调用工具",
  };
  const titles = kinds.map((kind) => labels[kind]);
  if (hasSubagents) titles.push("已协调子代理");
  if (titles.length === 0) return "已完成分析";
  if (titles.length === 1) return titles[0]!;
  if (titles.length === 2) {
    const [first, second] = titles as [string, string];
    return `${first}并${first.startsWith("已") && second.startsWith("已") ? second.slice(1) : second}`;
  }
  return `${titles.slice(0, 3).join("，")}${titles.length > 3 ? "等" : ""}`;
}

export function toolCategoryLabels(activities: readonly ToolActivity[]): string[] {
  return toolCategoryKinds(activities).map((kind) => TOOL_LABELS[kind]);
}

export function liveToolLabel(activity: ToolActivity): string {
  if (isHtmlRenderToolName(activity.toolName)) return "正在生成可视化页面";
  if (isHtmlPreviewToolName(activity.toolName)) return "正在预览可视化页面";
  const kind = toolKind(activity);
  const args = parseArgs(activity.args);
  const target = toolTarget(args);
  if (kind === "reasoning") return "正在思考";
  if (kind === "command") {
    const program = target?.trim().match(/^(?:cd\s+[^&;]+\s*&&\s*)?([\w./-]+)/)?.[1];
    return program ? `正在运行 ${program.split("/").at(-1)}` : "正在运行命令";
  }
  if (kind === "modify") return "正在更改文件";
  if (kind === "read") return "正在读取文件";
  if (kind === "search") return "正在搜索代码";
  if (kind === "web") return "正在搜索网页";
  return "正在调用工具";
}

export function ToolKindIcon({ kind, className }: { kind: ToolKind; className?: string }) {
  const iconClassName = cn("block size-4 shrink-0 stroke-[1.8]", className);
  if (kind === "reasoning") return <Brain className={iconClassName} />;
  if (kind === "modify") return <SquarePen className={iconClassName} />;
  if (kind === "read") return <Eye className={iconClassName} />;
  if (kind === "search") return <Search className={iconClassName} />;
  if (kind === "command") return <Terminal className={iconClassName} />;
  if (kind === "web") return <Globe2 className={iconClassName} />;
  return <Wrench className={iconClassName} />;
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
}

function formatPayload(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function firstLine(text: string, limit = 160): string {
  const line = text.split("\n").map((part) => part.trim()).find((part) => part.length > 0) ?? "";
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
}

function lineCount(text: string): number {
  return text.split("\n").length;
}

/** 对齐 t3code-chinese ShellCommandBlock：顶部 $ 命令栏（超长可折叠）+ 分割输出区。 */
function ShellCommandBody({
  command,
  output,
  failed,
}: {
  command: string;
  output: string;
  failed: boolean;
}) {
  const [commandExpanded, setCommandExpanded] = useState(false);
  const longCommand = command.includes("\n") ? command.split("\n").length > 4 : command.length > 260;

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-code text-xs select-text">
      <div className="flex items-baseline gap-2 bg-foreground/5 px-3 py-1.5">
        <span aria-hidden="true" className="select-none font-mono text-muted-foreground">
          $
        </span>
        <div className="min-w-0 flex-1">
          <div
            className={cn(
              "font-mono text-[11px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] text-foreground/85",
              !commandExpanded && longCommand && "line-clamp-4",
            )}
          >
            {command}
          </div>
          {longCommand && (
            <button
              type="button"
              onClick={() => setCommandExpanded((value) => !value)}
              className="mt-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
            >
              {commandExpanded ? "收起命令" : "展开完整命令"}
            </button>
          )}
        </div>
        {output && (
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
            {lineCount(output)} 行
          </span>
        )}
      </div>
      {output && (
        <pre
          className={cn(
            "max-h-64 overflow-auto border-t border-border px-3 py-1.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]",
            failed ? "text-destructive" : "text-secondary-label",
          )}
        >
          {output}
        </pre>
      )}
    </div>
  );
}

/** 对齐 t3code-chinese FileReadResult：顶部文件路径 + L1-N 行范围，下方行号代码网格。 */
function FileReadBody({
  path,
  content,
  failed,
}: {
  path: string;
  content: string;
  failed: boolean;
}) {
  const lines = content.split("\n");
  const shown = lines.slice(0, 120);
  return (
    <section className="overflow-hidden rounded-lg border border-border bg-code text-[11px] leading-relaxed select-text">
      <div className="flex min-w-0 items-baseline justify-between gap-2 border-b border-border/60 px-2.5 py-1.5 font-mono">
        <span className="min-w-0 truncate text-foreground" title={path}>
          {path}
        </span>
        <span className="shrink-0 tabular-nums text-muted-foreground">
          L1-{lines.length}
        </span>
      </div>
      <div className="max-h-64 cursor-text overflow-auto overscroll-contain px-2.5 py-1.5 font-mono">
        {shown.map((line, index) => (
          <div key={index} className="flex min-w-0">
            <span className="w-9 shrink-0 select-none pr-3 text-right tabular-nums text-muted-foreground/75">
              {index + 1}
            </span>
            <span
              className={cn(
                "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]",
                failed ? "text-destructive" : "text-foreground/90",
              )}
            >
              {line || " "}
            </span>
          </div>
        ))}
        {lines.length > shown.length && (
          <div className="mt-1 pl-9 text-[11px] text-muted-foreground">
            还有 {lines.length - shown.length} 行未显示
          </div>
        )}
      </div>
    </section>
  );
}

function ToolPanelFrame({ children }: { children: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-code text-[11px] leading-relaxed select-text">
      {children}
    </div>
  );
}

function TextBody({
  title,
  content,
  failed,
  meta,
}: {
  title: string;
  content: string;
  failed: boolean;
  meta?: string;
}) {
  return (
    <ToolPanelFrame>
      <div className="flex min-w-0 items-baseline justify-between gap-2 border-b border-border/60 px-2.5 py-1.5 font-mono">
        <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-foreground">{title}</span>
        {meta && <span className="shrink-0 tabular-nums text-muted-foreground">{meta}</span>}
      </div>
      {content && (
        <div
          className={cn(
            "max-h-64 overflow-auto px-2.5 py-1.5 font-mono whitespace-pre-wrap [overflow-wrap:anywhere]",
            failed ? "text-destructive" : "text-secondary-label",
          )}
        >
          {content}
        </div>
      )}
    </ToolPanelFrame>
  );
}

function IoBody({ input, output, failed }: { input: string; output: string; failed: boolean }) {
  return (
    <ToolPanelFrame>
      <div className="grid max-h-40 grid-cols-[max-content_1fr] items-baseline gap-x-3 overflow-auto px-2.5 py-1.5 font-mono">
        <span className="sticky top-0 self-start text-[10px] text-muted-foreground">IN</span>
        <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] text-secondary-label">
          {input}
        </span>
      </div>
      {output && (
        <>
          <div className="h-px bg-border/60" />
          <div className="grid max-h-40 grid-cols-[max-content_1fr] items-baseline gap-x-3 overflow-auto px-2.5 py-1.5 font-mono">
            <span className="sticky top-0 self-start text-[10px] text-muted-foreground">OUT</span>
            <span
              className={cn(
                "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]",
                failed ? "text-destructive" : "text-secondary-label",
              )}
            >
              {output}
            </span>
          </div>
        </>
      )}
    </ToolPanelFrame>
  );
}

/** 对齐 t3code-chinese WorkEntryLogRow：固定左侧工具图标 + 行尾 hover 时间戳与展开箭头 + WorkLogDetails 面板。 */
export const ToolCallRow = memo(function ToolCallRow({ activity }: { activity: ToolActivity }) {
  const [expanded, setExpanded] = useState(false);
  const args = useMemo(() => parseArgs(activity.args), [activity.args]);
  const target = useMemo(() => toolTarget(args), [args]);
  const kind = toolKind(activity);
  const failed = activity.status === "error";
  const running = activity.status === "running";
  const output = stripAnsi((activity.result ?? "").trim());
  const caption = running ? liveToolLabel(activity) : TOOL_LABELS[kind];
  const summary = failed
    ? firstLine(output) || `${activity.toolName} 调用失败`
    : target ?? (kind === "reasoning" ? firstLine(output) : activity.toolName);
  const canExpand = Boolean(output) || (args !== null && Object.keys(args).length > 0);
  const timestamp = activity.endedAt ?? activity.startedAt;

  const toggle = () => setExpanded((value) => !value);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    toggle();
  };

  const body =
    kind === "command" ? (
      <ShellCommandBody command={target ?? activity.toolName} output={output} failed={failed} />
    ) : kind === "read" && output ? (
      <FileReadBody path={target ?? activity.toolName} content={output} failed={failed} />
    ) : kind === "search" || kind === "web" ? (
      <TextBody
        title={target ?? activity.toolName}
        content={output}
        failed={failed}
        meta={output ? `${lineCount(output)} 行` : undefined}
      />
    ) : (
      <IoBody
        input={activity.args?.trim() ? formatPayload(activity.args) : "（无参数）"}
        output={output}
        failed={failed}
      />
    );

  return (
    <WorkLogRow
      onClick={canExpand ? toggle : undefined}
      toggle={
        canExpand
          ? {
              role: "button",
              tabIndex: 0,
              "aria-expanded": expanded,
              "aria-label": summary ? `${caption} ${summary}` : caption,
              onKeyDown,
            }
          : undefined
      }
      icon={
        <span
          className={cn(
            "flex size-4 items-center justify-center",
            failed ? "text-destructive" : "text-icon-muted",
          )}
        >
          {failed ? (
            <X className="block size-4 shrink-0 stroke-[1.8]" />
          ) : (
            <ToolKindIcon kind={kind} />
          )}
        </span>
      }
      label={
        <p className="flex min-w-0 w-full items-baseline gap-1.5 text-sm leading-relaxed">
          <span
            className={cn(
              "shrink-0 transition-colors",
              failed
                ? "font-medium text-destructive"
                : "text-secondary-label group-hover/timeline-row:text-foreground",
              running && !failed && "text-shimmer",
            )}
          >
            {caption}
          </span>
          {summary && (
            <span
              className={cn(
                "min-w-0 flex-1 truncate transition-colors",
                failed
                  ? "text-destructive/85"
                  : "text-muted-foreground/80 group-hover/timeline-row:text-foreground/80",
              )}
            >
              {summary}
            </span>
          )}
        </p>
      }
      trailing={
        <>
          <TimelineRowTimestamp at={timestamp} className="leading-6" />
          {canExpand && (
            <span
              aria-hidden="true"
              className={cn(
                "flex size-4 shrink-0 items-center justify-center transition-opacity",
                !expanded &&
                  "opacity-0 group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:opacity-100 pointer-coarse:opacity-100",
              )}
            >
              <ChevronRight
                className={cn(
                  "size-3 shrink-0 text-icon-muted opacity-70 transition-transform duration-200",
                  expanded && "rotate-90",
                )}
              />
            </span>
          )}
        </>
      }
    >
      {expanded && canExpand && (
        <WorkLogDetails kind={kind === "modify" ? "compact-panel" : "panel"}>
          {body}
        </WorkLogDetails>
      )}
    </WorkLogRow>
  );
});
