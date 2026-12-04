import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  ArrowUp,
  FileText,
  FolderSearch,
  ImagePlus,
  Loader2,
  Minimize2,
  Plus,
  Sparkles,
  Square,
  Upload,
} from "lucide-react";
import { DropdownMenu, Popover } from "radix-ui";
import { buildFileMentionPayload } from "../lib/composerDrafts";
import {
  useComposerAttachments,
  type ComposerAttachment,
} from "../lib/composerAttachments";
import {
  registerOptimisticImagePreview,
  revokeOptimisticImagePreview,
} from "../lib/optimisticAttachments";
import { ComposerAttachments } from "./ComposerAttachments";
import { ContextBreakdownPanel } from "./ContextBreakdownPanel";
import type { ContextCompactionResult, ContextUsage, TurnAttachment } from "@cca/protocol";
import { useApp } from "../lib/store";
import { cn } from "../lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import "./composer.css";

interface Trigger {
  kind: "file" | "slash";
  start: number;
  query: string;
}

interface CompletionItem {
  key: string;
  label: string;
  hint?: string;
  kind: "file" | "skill" | "command";
}

const actionButtonClass = "composer-primary-button";

const CONTEXT_RING_RADIUS = 7;
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS;
const tokenFormatter = new Intl.NumberFormat("zh-CN");
const compactTokenFormatter = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 0,
});
const SLASH_COMMANDS: CompletionItem[] = [
  {
    key: "compact",
    label: "主动压缩",
    hint: "/compact · 压缩当前对话上下文，释放 token 空间",
    kind: "command",
  },
];

function ContextRing({ ratio }: { ratio: number }) {
  return (
    <svg className="h-4 w-4" viewBox="0 0 20 20" aria-hidden="true">
      <circle
        cx="10"
        cy="10"
        r={CONTEXT_RING_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        className="text-zinc-200 dark:text-zinc-700"
      />
      {ratio > 0 && (
        <circle
          cx="10"
          cy="10"
          r={CONTEXT_RING_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth="3"
          strokeLinecap="round"
          strokeDasharray={CONTEXT_RING_CIRCUMFERENCE}
          strokeDashoffset={CONTEXT_RING_CIRCUMFERENCE * (1 - ratio)}
          transform="rotate(-90 10 10)"
          className="text-zinc-700 transition-[stroke-dashoffset] dark:text-zinc-300"
        />
      )}
    </svg>
  );
}

function ContextUsageIndicator({
  usage,
  interactive,
}: {
  usage: ContextUsage | null;
  interactive: boolean;
}) {
  const usedTokens = usage ? Math.max(0, usage.usedTokens) : 0;
  const maxTokens = usage && usage.maxTokens > 0 ? usage.maxTokens : 0;
  const ratio = maxTokens > 0 ? Math.min(usedTokens / maxTokens, 1) : 0;
  const roundedPercentage = Math.round(ratio * 100);
  const percentage = ratio > 0 && ratio < 0.01 ? "<1" : String(roundedPercentage);
  const remainingPercentage = Math.max(0, 100 - roundedPercentage);
  const label = usage
    ? `上下文已使用 ${tokenFormatter.format(usedTokens)} / ${tokenFormatter.format(maxTokens)} 个 token（${percentage}%）`
    : "上下文用量暂不可用";

  if (interactive && usage) {
    return (
      <Popover.Root>
        <Popover.Trigger asChild>
          <button
            type="button"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
            aria-label={`${label}，查看上下文明细`}
            aria-haspopup="dialog"
            title={label}
          >
            <ContextRing ratio={ratio} />
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            side="top"
            align="end"
            sideOffset={8}
            collisionPadding={12}
            className="z-50 rounded-xl border border-zinc-200 bg-white p-3 text-zinc-950 shadow-lg dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            aria-label="上下文明细"
          >
            <ContextBreakdownPanel usage={usage} />
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className="flex h-7 w-7 shrink-0 cursor-default items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
          role="img"
          aria-label={label}
          tabIndex={0}
        >
          <ContextRing ratio={ratio} />
        </span>
      </TooltipTrigger>
      <TooltipContent
        side="top"
        sideOffset={8}
        showArrow={false}
        className="max-w-none flex-col items-stretch gap-0.5 rounded-xl border border-zinc-200 bg-white px-3 py-2 text-zinc-950 shadow-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
      >
        <div className="text-center text-xs font-medium text-zinc-400 dark:text-zinc-500">
          上下文窗口：
        </div>
        {usage ? (
          <>
            <div className="whitespace-nowrap text-sm leading-5">
              {percentage}% 已用（剩余 {remainingPercentage}%）
            </div>
            <div className="whitespace-nowrap text-sm leading-5">
              已用 {compactTokenFormatter.format(usedTokens).toLowerCase()} 标记，共 {compactTokenFormatter.format(maxTokens).toLowerCase()}
            </div>
          </>
        ) : (
          <div className="whitespace-nowrap text-sm leading-5 text-zinc-500">用量暂不可用</div>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

function detectTrigger(text: string, caret: number): Trigger | null {
  const before = text.slice(0, caret);
  const match = before.match(/(^|\s)([@/])([^\s@/]*)$/);
  if (!match) return null;
  const symbol = match[2];
  const query = match[3] ?? "";
  const start = caret - query.length - 1;
  return { kind: symbol === "@" ? "file" : "slash", start, query };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function Composer({
  draftKey,
  threadId,
  projectId,
  contextUsage,
  contextBreakdownEnabled = false,
  running,
  onSend,
  onInterrupt,
  onCompact,
  autoFocus,
  placeholder,
  leadingControls,
  footerControls,
  footerError,
  statusBar,
}: {
  draftKey: string;
  threadId?: string;
  projectId?: string;
  contextUsage?: ContextUsage | null;
  /** DSH 会话支持点击上下文圆环查看构成。 */
  contextBreakdownEnabled?: boolean;
  running: boolean;
  onSend: (
    text: string,
    attachments: TurnAttachment[],
    draftAttachments?: readonly ComposerAttachment[],
  ) => void | Promise<void>;
  onInterrupt?: () => void | Promise<void>;
  onCompact?: () => ContextCompactionResult | Promise<ContextCompactionResult>;
  autoFocus?: boolean;
  placeholder?: string;
  leadingControls?: ReactNode;
  footerControls?: ReactNode;
  footerError?: string;
  statusBar?: ReactNode;
}) {
  const skills = useApp((state) => state.skills);
  const projects = useApp((state) => state.projects);
  const searchFiles = useApp((state) => state.searchFiles);
  const text = useApp((state) => state.composerDrafts[draftKey] ?? "");
  const setComposerDraft = useApp((state) => state.setComposerDraft);
  const clearComposerDraft = useApp((state) => state.clearComposerDraft);
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [fileResults, setFileResults] = useState<string[]>([]);
  const [searchingFiles, setSearchingFiles] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [submitNotice, setSubmitNotice] = useState("");
  const {
    attachments: draftAttachments,
    addFiles,
    removeAttachment,
    retryAttachment,
    takeSentAttachments,
    finalizeSentAttachments,
    restoreFailedAttachments,
  } = useComposerAttachments(draftKey);
  const uploadsPending = draftAttachments.some((item) => item.status !== "ready");
  const [draggingFiles, setDraggingFiles] = useState(false);
  const dragDepthRef = useRef(0);
  const [contentMenuOpen, setContentMenuOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const focusAfterMenuRef = useRef(false);
  const submittingRef = useRef(false);
  const completionId = useId();

  const project = projects.find((candidate) => candidate.id === projectId);
  const busy = running || submitting || compacting;

  const resizeTextarea = useCallback(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 336)}px`;
  }, []);

  useEffect(() => {
    resizeTextarea();
  }, [text, resizeTextarea]);

  const updateTrigger = useCallback(() => {
    const element = textareaRef.current;
    if (!element) return;
    setTrigger(detectTrigger(element.value, element.selectionStart ?? element.value.length));
    setActiveIndex(0);
  }, []);

  const fileQuery = trigger?.kind === "file" ? trigger.query : null;
  useEffect(() => {
    if (fileQuery === null || !projectId) {
      setFileResults([]);
      setSearchingFiles(false);
      return;
    }

    let cancelled = false;
    setFileResults([]);
    setSearchingFiles(true);
    const timer = window.setTimeout(() => {
      void searchFiles(projectId, fileQuery)
        .then((results) => {
          if (!cancelled) setFileResults(results);
        })
        .catch(() => {
          if (!cancelled) setFileResults([]);
        })
        .finally(() => {
          if (!cancelled) setSearchingFiles(false);
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [fileQuery, projectId, searchFiles]);

  const skillResults =
    trigger?.kind === "slash"
      ? skills
          .filter(
            (skill) =>
              !skill.disabled &&
              (skill.name.toLowerCase().includes(trigger.query.toLowerCase()) ||
                skill.description.toLowerCase().includes(trigger.query.toLowerCase())),
          )
          .slice(0, 30)
      : [];

  const commandResults =
    trigger?.kind === "slash" && threadId && onCompact
      ? SLASH_COMMANDS.filter((command) => {
          const query = trigger.query.toLowerCase();
          return command.key.includes(query) || command.label.includes(trigger.query);
        })
      : [];

  const items: CompletionItem[] =
    trigger?.kind === "file"
      ? fileResults.slice(0, 30).map((file) => ({ key: file, label: file, kind: "file" }))
      : [
          ...commandResults,
          ...skillResults.map((skill) => ({
            key: skill.name,
            label: skill.name,
            hint: skill.description,
            kind: "skill" as const,
          })),
        ];

  const popupVisible = trigger !== null && (trigger.kind === "slash" || Boolean(projectId));

  const applyItem = (itemKey: string) => {
    const element = textareaRef.current;
    if (!element || !trigger) return;
    const caret = element.selectionStart ?? text.length;
    const token = trigger.kind === "file" ? `@[${itemKey}]` : `/${itemKey}`;
    const next = text.slice(0, trigger.start) + token + " " + text.slice(caret);
    const nextCaret = trigger.start + token.length + 1;
    setComposerDraft(draftKey, next);
    setTrigger(null);
    requestAnimationFrame(() => {
      element.focus();
      element.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const insertTrigger = (symbol: "@" | "/") => {
    const element = textareaRef.current;
    if (!element) return;
    const start = element.selectionStart ?? text.length;
    const end = element.selectionEnd ?? start;
    const needsSpace = start > 0 && !/\s/.test(text[start - 1] ?? "");
    const insertion = `${needsSpace ? " " : ""}${symbol}`;
    const next = text.slice(0, start) + insertion + text.slice(end);
    const nextCaret = start + insertion.length;
    setComposerDraft(draftKey, next);
    requestAnimationFrame(() => {
      element.focus();
      element.setSelectionRange(nextCaret, nextCaret);
      updateTrigger();
    });
  };

  const intakeFiles = (files: Iterable<File>) => {
    if (submitting || compacting) return;
    setSubmitNotice("");
    setSubmitError(addFiles(files));
    textareaRef.current?.focus();
  };

  const buildPayload = () => {
    let { prompt, attachments } = project
      ? buildFileMentionPayload(text)
      : { prompt: text, attachments: [] };

    const usedSkills = skills.filter((skill) => {
      if (skill.disabled) return false;
      const pattern = new RegExp(`(^|\\s)/${escapeRegExp(skill.name)}(?=\\s|$)`);
      return pattern.test(text);
    });
    if (usedSkills.length > 0) {
      const names = usedSkills.map((skill) => skill.name).join(", ");
      const alternation = usedSkills.map((skill) => escapeRegExp(skill.name)).join("|");
      prompt = prompt.replace(new RegExp(`(^|\\s)/(?:${alternation})(?=\\s|$)`, "g"), "$1");
      prompt = `Use these skills for this request: ${names}.\n\n${prompt.trim()}`;
    }
    return { prompt: prompt.trim(), attachments };
  };

  const compact = async () => {
    if (!onCompact || compacting || running) return;
    if (draftAttachments.length > 0) {
      setSubmitError("主动压缩命令不能与附件一起使用");
      return;
    }
    setCompacting(true);
    setSubmitError("");
    setSubmitNotice("");
    try {
      const result = await onCompact();
      clearComposerDraft(draftKey, text);
      setTrigger(null);
      setSubmitNotice(
        result.tokensRemoved > 0
          ? `上下文压缩完成，已释放 ${tokenFormatter.format(result.tokensRemoved)} 个 token`
          : "上下文压缩完成",
      );
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : "上下文压缩失败");
    } finally {
      setCompacting(false);
    }
  };

  const submit = async () => {
    if (busy || submittingRef.current) return;
    const commandText = text.trim();
    if (/^\/compact(?:\s|$)/.test(commandText)) {
      if (!onCompact) {
        setSubmitError("请先创建会话，再主动压缩上下文");
        return;
      }
      if (commandText !== "/compact") {
        setSubmitError("/compact 命令不接受其他内容");
        return;
      }
      await compact();
      return;
    }
    const { prompt, attachments } = buildPayload();
    if (!prompt && attachments.length === 0 && draftAttachments.length === 0) return;
    if (uploadsPending) {
      setSubmitError(draftAttachments.some((item) => item.status === "error")
        ? "请重试或移除上传失败的附件后再发送"
        : "附件正在上传，请稍候");
      return;
    }
    const sentText = text;
    const sentAttachments = draftAttachments;
    const uploadedAttachments = sentAttachments.flatMap((item) => item.uploaded ? [item.uploaded] : []);
    const payloadAttachments = [...attachments, ...uploadedAttachments];
    setSubmitError("");
    setSubmitNotice("");

    // 已有会话采用乐观发送：立刻清空输入框并把用户消息推入对话流，失败再回滚草稿与附件。
    if (threadId) {
      submittingRef.current = true;
      const registeredImageIds: string[] = [];
      for (const item of sentAttachments) {
        if (item.kind === "image" && item.uploaded?.imageId) {
          registerOptimisticImagePreview(item.uploaded.imageId, item.file);
          registeredImageIds.push(item.uploaded.imageId);
        }
      }
      clearComposerDraft(draftKey, sentText);
      setTrigger(null);
      takeSentAttachments(sentAttachments);
      try {
        await onSend(prompt, payloadAttachments, sentAttachments);
        finalizeSentAttachments(sentAttachments);
      } catch (error) {
        for (const imageId of registeredImageIds) {
          revokeOptimisticImagePreview(imageId);
        }
        if (!useApp.getState().composerDrafts[draftKey]) {
          setComposerDraft(draftKey, sentText);
        }
        restoreFailedAttachments(sentAttachments);
        setSubmitError(error instanceof Error ? error.message : "消息发送失败");
      } finally {
        submittingRef.current = false;
      }
      return;
    }

    // 新对话页由页面负责创建会话、交接草稿并秒跳到目标会话页。
    submittingRef.current = true;
    setSubmitting(true);
    try {
      await onSend(prompt, payloadAttachments, sentAttachments);
      setTrigger(null);
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : "消息发送失败");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const stop = async () => {
    if (!onInterrupt || interrupting) return;
    setInterrupting(true);
    setSubmitError("");
    try {
      await onInterrupt();
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : "停止任务失败");
    } finally {
      setInterrupting(false);
    }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "o") {
      event.preventDefault();
      if (!submitting && !compacting) fileInputRef.current?.click();
      return;
    }
    if (popupVisible && items.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((index) => (index + 1) % items.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((index) => (index - 1 + items.length) % items.length);
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
        event.preventDefault();
        const item = items[activeIndex];
        if (item) applyItem(item.key);
        return;
      }
    }
    if (event.key === "Escape" && trigger) {
      event.preventDefault();
      setTrigger(null);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!busy) void submit();
    }
  };

  return (
    <div className="relative" data-thread-id={threadId}>
      {popupVisible && (
        <div
          id={completionId}
          role="listbox"
          aria-label={trigger.kind === "file" ? "引用文件" : "命令与技能"}
          className="absolute bottom-full left-0 z-50 mb-2 max-h-72 w-full overflow-y-auto rounded-2xl border border-border bg-popover p-1.5 shadow-lg"
        >
          <div className="flex items-center gap-2 px-2 py-1.5 text-[11px] font-medium text-zinc-500">
            {trigger.kind === "file" ? (
              <>
                <FileText className="h-3.5 w-3.5" /> 引用文件
              </>
            ) : (
              <>
                <Sparkles className="h-3.5 w-3.5" /> 命令与技能
              </>
            )}
            {searchingFiles && <Loader2 className="ml-auto h-3.5 w-3.5 animate-spin" />}
          </div>
          {items.map((item, index) => (
            <button
              type="button"
              key={`${item.kind}-${item.key}`}
              id={`${completionId}-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              className={cn(
                "flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-xs",
                index === activeIndex
                  ? "bg-zinc-100 dark:bg-zinc-800"
                  : "hover:bg-zinc-50 dark:hover:bg-zinc-800/60",
              )}
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => {
                applyItem(item.key);
              }}
              onMouseEnter={() => setActiveIndex(index)}
            >
              {item.kind === "file" ? (
                <FileText className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
              ) : item.kind === "command" ? (
                <Minimize2 className="h-3.5 w-3.5 shrink-0 text-blue-500" />
              ) : (
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-violet-500" />
              )}
              <span className="mono min-w-0 flex-1 truncate">{item.label}</span>
              {item.hint && (
                <span className="hidden max-w-52 truncate text-zinc-400 sm:block">{item.hint}</span>
              )}
            </button>
          ))}
          {!searchingFiles && items.length === 0 && (
            <div className="px-2 py-4 text-center text-xs text-zinc-400">
              {trigger.kind === "file" ? "未找到匹配文件" : "未找到匹配命令或技能"}
            </div>
          )}
        </div>
      )}

      <div
        className={cn(
          "composer-surface relative",
          draggingFiles && "is-dragging",
        )}
        onDragEnter={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          dragDepthRef.current++;
          setDraggingFiles(true);
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = submitting || compacting ? "none" : "copy";
        }}
        onDragLeave={() => {
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) setDraggingFiles(false);
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          dragDepthRef.current = 0;
          setDraggingFiles(false);
          if (submitting || compacting) return;
          if ([...event.dataTransfer.items].some((item) => item.webkitGetAsEntry?.()?.isDirectory)) {
            setSubmitError("请添加单个文件，暂不支持上传文件夹");
            return;
          }
          intakeFiles(event.dataTransfer.files);
        }}
      >
        {draggingFiles && (
          <div className="composer-drop-overlay" role="status">
            <Upload className="size-7" strokeWidth={1.5} />
            <strong>{submitting || compacting ? "请稍候再添加附件" : "松开以添加文件或图片"}</strong>
            <span>文件最大 20 MB · 图片最大 10 MB</span>
          </div>
        )}
        {draftAttachments.length > 0 && (
          <ComposerAttachments
            attachments={draftAttachments}
            disabled={submitting || compacting}
            onRemove={(id) => { removeAttachment(id); setSubmitError(""); }}
            onRetry={(id) => { retryAttachment(id); setSubmitError(""); }}
          />
        )}
        <textarea
          ref={textareaRef}
          autoFocus={autoFocus}
          aria-label="消息内容"
          aria-autocomplete="list"
          aria-controls={popupVisible ? completionId : undefined}
          aria-activedescendant={popupVisible && items[activeIndex] ? `${completionId}-${activeIndex}` : undefined}
          disabled={submitting || compacting}
          rows={1}
          className={cn("composer-textarea", !threadId && "is-hero")}
          placeholder={placeholder ?? "发送消息，或添加文件和图片；@ 引用文件，/ 使用技能"}
          value={text}
          onChange={(event) => {
            setComposerDraft(draftKey, event.target.value);
            setSubmitError("");
            setSubmitNotice("");
            requestAnimationFrame(updateTrigger);
          }}
          onKeyDown={onKeyDown}
          onPaste={(event) => {
            if (event.clipboardData.files.length > 0) {
              if (!event.clipboardData.getData("text/plain")) event.preventDefault();
              intakeFiles(event.clipboardData.files);
            }
          }}
          onClick={updateTrigger}
          onFocus={() => setContentMenuOpen(false)}
          onKeyUp={(event) => {
            if (!["Enter", "Escape", "ArrowDown", "ArrowUp", "Tab"].includes(event.key)) updateTrigger();
          }}
        />

        {!submitError && draftAttachments.some((item) => item.status === "error") && (
          <div className="px-4 pb-2 text-xs text-destructive" role="alert">
            {draftAttachments.find((item) => item.status === "error")?.error}。请重试或移除该附件。
          </div>
        )}
        {submitError && (
          <div className="px-4 pb-2 text-xs text-red-600 dark:text-red-400" role="alert">
            {submitError}
          </div>
        )}
        {submitNotice && (
          <div className="px-4 pb-2 text-xs text-emerald-600 dark:text-emerald-400" role="status">
            {submitNotice}
          </div>
        )}
        {footerError && (
          <div className="px-4 pb-2 text-xs text-red-600 dark:text-red-400" role="alert">
            {footerError}
          </div>
        )}

        <div className="composer-toolbar">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              aria-label="上传文件或图片"
              className="hidden"
              disabled={submitting || compacting}
              onChange={(event) => {
                if (event.target.files) intakeFiles(event.target.files);
                event.target.value = "";
              }}
            />
            <input
              ref={imageInputRef}
              type="file"
              accept="image/jpeg,image/png,image/gif,image/webp"
              multiple
              aria-label="上传图片"
              className="hidden"
              disabled={submitting || compacting}
              onChange={(event) => {
                if (event.target.files) intakeFiles(event.target.files);
                event.target.value = "";
              }}
            />
            <DropdownMenu.Root open={contentMenuOpen} onOpenChange={setContentMenuOpen}>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  aria-label="添加文件或调用指令"
                  title="添加文件或调用指令（Ctrl/⌘ + O）"
                  className="composer-icon-button"
                  disabled={submitting || compacting}
                >
                  <Plus className="size-[18px]" aria-hidden="true" />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  className="composer-popover composer-action-menu"
                  side="top"
                  align="start"
                  sideOffset={12}
                  collisionPadding={12}
                  aria-label="添加内容"
                  onCloseAutoFocus={(event) => {
                    if (focusAfterMenuRef.current) {
                      event.preventDefault();
                      focusAfterMenuRef.current = false;
                      textareaRef.current?.focus();
                    }
                  }}
                >
                  <DropdownMenu.Label className="composer-menu-heading">添加附件</DropdownMenu.Label>
                  <DropdownMenu.Item
                    className="composer-action-item"
                    onSelect={() => {
                      focusAfterMenuRef.current = true;
                      fileInputRef.current?.click();
                    }}
                  >
                    <Upload aria-hidden="true" />
                    <span>
                      <strong>添加文件或图片</strong>
                      <small>支持文档、代码等文件，单个最大 20 MB</small>
                    </span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className="composer-action-item"
                    disabled={draftAttachments.filter((item) => item.kind === "image").length >= 4}
                    onSelect={() => {
                      focusAfterMenuRef.current = true;
                      imageInputRef.current?.click();
                    }}
                  >
                    <ImagePlus aria-hidden="true" />
                    <span>
                      <strong>添加图片</strong>
                      <small>JPG、PNG、GIF、WebP，每张最大 10 MB</small>
                    </span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Label className="composer-menu-heading">工作区与技能</DropdownMenu.Label>
                  <DropdownMenu.Item
                    className="composer-action-item"
                    disabled={!projectId}
                    onSelect={() => {
                      focusAfterMenuRef.current = true;
                      insertTrigger("@");
                    }}
                  >
                    <FolderSearch aria-hidden="true" />
                    <span>
                      <strong>引用工作区文件</strong>
                      <small>使用 @ 搜索并添加文件上下文</small>
                    </span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className="composer-action-item"
                    onSelect={() => {
                      focusAfterMenuRef.current = true;
                      insertTrigger("/");
                    }}
                  >
                    <Sparkles aria-hidden="true" />
                    <span>
                      <strong>插入技能或命令</strong>
                      <small>使用 / 选择技能或压缩上下文</small>
                    </span>
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
            {leadingControls}
          </div>

          <div className="composer-trailing-tools">
            {footerControls}
            {threadId && (
              <ContextUsageIndicator
                usage={contextUsage ?? null}
                interactive={contextBreakdownEnabled}
              />
            )}
            {running && onInterrupt ? (
              <button
                type="button"
                aria-label="停止任务"
                title="停止任务"
                className={actionButtonClass}
                onClick={() => void stop()}
                disabled={interrupting}
                aria-busy={interrupting}
              >
                {interrupting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Square className="h-3.5 w-3.5 fill-current" />
                )}
              </button>
            ) : (
              <button
                type="button"
                aria-label="发送消息"
                title="发送消息"
                className={actionButtonClass}
                onClick={() => void submit()}
                disabled={(!text.trim() && draftAttachments.length === 0) || busy || uploadsPending}
                aria-busy={submitting || compacting || draftAttachments.some((item) => item.status === "uploading")}
              >
                {submitting || compacting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ArrowUp className="h-4 w-4 stroke-[2.5]" />
                )}
              </button>
            )}
          </div>
        </div>
        {statusBar && (
          <div className="border-t border-zinc-200/70 dark:border-zinc-800/80">{statusBar}</div>
        )}
      </div>
    </div>
  );
}
