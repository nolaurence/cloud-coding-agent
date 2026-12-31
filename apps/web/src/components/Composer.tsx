import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  CornerUpRight,
  FolderSearch,
  ImagePlus,
  ListPlus,
  Loader2,
  Mic,
  MicOff,
  Paperclip,
  Sparkles,
  Upload,
} from "lucide-react";
import { DropdownMenu } from "radix-ui";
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
import { ComposerCompletionMenu, type ComposerCompletionItem } from "./ComposerCompletionMenu";
import { ContextUsageIndicator } from "./ContextUsageIndicator";
import { ComposerCitationStrip, QueuedRunsStrip } from "./chat/ComposerPrimitives";
import {
  serializeCitationToMarkdown,
  type AssistantCitationData,
} from "../lib/assistantCitations";
import type {
  ContextCompactionResult,
  ContextUsage,
  QueuedTurnItem,
  TurnAttachment,
  TurnSendMode,
} from "@cca/protocol";
import { useApp } from "../lib/store";
import { cn } from "../lib/utils";
import "./composer.css";

interface Trigger {
  kind: "file" | "slash";
  start: number;
  query: string;
}

const actionButtonClass = "composer-primary-button";
const tokenFormatter = new Intl.NumberFormat("zh-CN");
const SLASH_COMMANDS: ComposerCompletionItem[] = [
  {
    key: "compact",
    label: "主动压缩",
    hint: "/compact · 压缩当前对话上下文，释放 token 空间",
    kind: "command",
  },
];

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

export interface ComposerQuoteItem extends AssistantCitationData {
  readonly id: string;
}

const isMacPlatform =
  typeof navigator !== "undefined" && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);

export function Composer({
  draftKey,
  threadId,
  projectId,
  contextUsage,
  contextBreakdownEnabled = false,
  running,
  queuedMessages = [],
  quotes = [],
  onRemoveQuote,
  onClearQuotes,
  attachedBanners,
  contextStrip,
  compactLayout = false,
  onSend,
  onSteer,
  onRemoveQueued,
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
  queuedMessages?: readonly QueuedTurnItem[];
  quotes?: readonly ComposerQuoteItem[];
  onRemoveQuote?: (id: string) => void;
  onClearQuotes?: () => void;
  attachedBanners?: ReactNode;
  contextStrip?: ReactNode;
  compactLayout?: boolean;
  onSend: (
    text: string,
    attachments: TurnAttachment[],
    draftAttachments?: readonly ComposerAttachment[],
    mode?: TurnSendMode,
  ) => void | Promise<void>;
  onSteer?: (
    text?: string,
    attachments?: TurnAttachment[],
    queueItemId?: string,
  ) => void | Promise<void>;
  onRemoveQueued?: (itemId?: string) => void | Promise<void>;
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
  const [steering, setSteering] = useState(false);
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
  const [steerModifierActive, setSteerModifierActive] = useState(false);
  const [dictating, setDictating] = useState(false);
  const recognitionRef = useRef<{ stop: () => void } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const focusAfterMenuRef = useRef(false);
  const submittingRef = useRef(false);
  const completionId = useId();

  const speechRecognitionCtor =
    typeof window !== "undefined"
      ? ((window as unknown as {
          SpeechRecognition?: new () => {
            lang: string;
            continuous: boolean;
            interimResults: boolean;
            onresult: ((event: { results: ArrayLike<{ isFinal?: boolean; 0?: { transcript?: string } }> }) => void) | null;
            onerror: (() => void) | null;
            onend: (() => void) | null;
            start: () => void;
            stop: () => void;
          };
          webkitSpeechRecognition?: new () => {
            lang: string;
            continuous: boolean;
            interimResults: boolean;
            onresult: ((event: { results: ArrayLike<{ isFinal?: boolean; 0?: { transcript?: string } }> }) => void) | null;
            onerror: (() => void) | null;
            onend: (() => void) | null;
            start: () => void;
            stop: () => void;
          };
        }).SpeechRecognition ??
        (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition)
      : undefined;

  useEffect(() => {
    return () => {
      recognitionRef.current?.stop();
      recognitionRef.current = null;
    };
  }, []);

  const toggleDictation = () => {
    if (dictating) {
      recognitionRef.current?.stop();
      recognitionRef.current = null;
      setDictating(false);
      return;
    }
    if (!speechRecognitionCtor) {
      setSubmitError("当前浏览器暂不支持语音听写");
      return;
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const recognition = new (speechRecognitionCtor as any)();
      recognition.lang = "zh-CN";
      recognition.continuous = false;
      recognition.interimResults = false;
      recognition.onresult = (event: {
        results: ArrayLike<{ 0?: { transcript?: string } }>;
      }) => {
        const transcripts: string[] = [];
        for (let i = 0; i < event.results.length; i += 1) {
          const piece = event.results[i]?.[0]?.transcript?.trim();
          if (piece) transcripts.push(piece);
        }
        const spoken = transcripts.join(" ").trim();
        if (spoken) {
          const current = useApp.getState().composerDrafts[draftKey] ?? "";
          const next = current.trim() ? `${current.trimEnd()} ${spoken}` : spoken;
          setComposerDraft(draftKey, next);
          textareaRef.current?.focus();
        }
      };
      recognition.onerror = () => {
        recognitionRef.current = null;
        setDictating(false);
      };
      recognition.onend = () => {
        recognitionRef.current = null;
        setDictating(false);
      };
      recognitionRef.current = recognition;
      setSubmitError("");
      setDictating(true);
      recognition.start();
    } catch {
      setDictating(false);
      setSubmitError("无法启动麦克风语音听写");
    }
  };

  const project = projects.find((candidate) => candidate.id === projectId);
  const canSendWhileRunning = Boolean(threadId);
  const submitBlocked = (!canSendWhileRunning && running) || submitting || compacting;
  const hasDraftContent = Boolean(text.trim() || draftAttachments.length > 0 || quotes.length > 0);

  useEffect(() => {
    if (!running || !canSendWhileRunning) {
      setSteerModifierActive(false);
      return;
    }
    const updateModifier = (event: KeyboardEvent) => {
      setSteerModifierActive(event.altKey || (isMacPlatform ? event.metaKey : event.ctrlKey));
    };
    const clearModifier = () => setSteerModifierActive(false);
    window.addEventListener("keydown", updateModifier, true);
    window.addEventListener("keyup", updateModifier, true);
    window.addEventListener("blur", clearModifier);
    return () => {
      window.removeEventListener("keydown", updateModifier, true);
      window.removeEventListener("keyup", updateModifier, true);
      window.removeEventListener("blur", clearModifier);
    };
  }, [canSendWhileRunning, running]);

  const resizeTextarea = useCallback(() => {
    const element = textareaRef.current;
    if (!element) return;
    if (!element.value) {
      element.style.height = "";
      return;
    }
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

  const items: ComposerCompletionItem[] =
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
    const quotePrefix = quotes.map((quote) => serializeCitationToMarkdown(quote)).join("");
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
      prompt = `Use these skills for this request: ${names}.\n\n${quotePrefix}${prompt.trim()}`;
    } else if (quotePrefix) {
      prompt = `${quotePrefix}${prompt.trim()}`;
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

  const submit = async (mode?: TurnSendMode) => {
    if (submitBlocked || submittingRef.current) return;
    const commandText = text.trim();
    if (/^\/compact(?:\s|$)/.test(commandText)) {
      if (running) {
        setSubmitError("任务正在运行，请等待完成或停止后再压缩上下文");
        return;
      }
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

    // 已有会话采用乐观发送：立刻清空输入框并发送（运行中则排入队列或立刻插话），失败再回滚草稿与附件。
    if (threadId) {
      const effectiveMode: TurnSendMode | undefined = running
        ? (mode === "steer" ? "steer" : "queue")
        : mode;
      submittingRef.current = true;
      if (effectiveMode === "steer") setSteering(true);
      const registeredImageIds: string[] = [];
      for (const item of sentAttachments) {
        if (item.kind === "image" && item.uploaded?.imageId) {
          registerOptimisticImagePreview(item.uploaded.imageId, item.file);
          registeredImageIds.push(item.uploaded.imageId);
        }
      }
      clearComposerDraft(draftKey, sentText);
      onClearQuotes?.();
      setTrigger(null);
      takeSentAttachments(sentAttachments);
      try {
        if (running && effectiveMode === "steer" && onSteer) {
          await onSteer(prompt, payloadAttachments);
        } else {
          await onSend(prompt, payloadAttachments, sentAttachments, effectiveMode);
        }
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
        if (effectiveMode === "steer") setSteering(false);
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

  const steerQueued = async (queueItemId?: string) => {
    if (!onSteer || steering) return;
    setSteering(true);
    setSubmitError("");
    setSubmitNotice("");
    try {
      await onSteer(undefined, undefined, queueItemId);
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : "插话发送失败");
    } finally {
      setSteering(false);
    }
  };

  const removeQueued = async (itemId?: string) => {
    if (!onRemoveQueued) return;
    setSubmitError("");
    try {
      await onRemoveQueued(itemId);
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : "移除排队消息失败");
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
      if (submitBlocked) return;
      if (running && canSendWhileRunning) {
        void submit(event.altKey || event.ctrlKey || event.metaKey ? "steer" : "queue");
      } else {
        void submit();
      }
    }
  };

  return (
    <div className="relative" data-thread-id={threadId}>
      {popupVisible && (
        <ComposerCompletionMenu
          id={completionId}
          kind={trigger.kind}
          items={items}
          activeIndex={activeIndex}
          searching={searchingFiles}
          placement={threadId ? "top" : "bottom"}
          onSelect={applyItem}
          onHover={setActiveIndex}
        />
      )}

      <QueuedRunsStrip
        items={queuedMessages}
        running={running}
        steering={steering}
        onSendNow={onSteer ? (itemId) => void steerQueued(itemId) : undefined}
        onRemove={onRemoveQueued ? (itemId) => void removeQueued(itemId) : undefined}
      />

      {attachedBanners}

      <div
        data-slot="composer-host"
        className={cn(
          "composer-surface relative z-10",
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
        {quotes.length > 0 && onRemoveQuote && (
          <ComposerCitationStrip quotes={quotes} onRemove={onRemoveQuote} />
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
          className={cn(
            "composer-textarea",
            compactLayout && "is-compact",
            !threadId && !compactLayout && "is-hero",
          )}
          placeholder={
            placeholder ??
            (running && canSendWhileRunning
              ? `工作中… 回车排队，${isMacPlatform ? "⌘" : "Ctrl"}/Alt+回车 立刻插话`
              : "想问什么都可以。@ 引用文件，/ 使用技能")
          }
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
          <div className="px-4 pb-2 text-xs text-destructive" role="alert">
            {submitError}
          </div>
        )}
        {submitNotice && (
          <div className="px-4 pb-2 text-xs text-success-foreground" role="status">
            {submitNotice}
          </div>
        )}
        {footerError && (
          <div className="px-4 pb-2 text-xs text-destructive" role="alert">
            {footerError}
          </div>
        )}

        <div className="composer-toolbar">
          <div className="composer-leading-tools">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              aria-label="上传文件或图片"
              className="hidden"
              disabled={submitting || compacting}
              onChange={(event) => {
                const selected = event.target.files ? Array.from(event.target.files) : [];
                if (selected.length > 0) intakeFiles(selected);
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
                const selected = event.target.files ? Array.from(event.target.files) : [];
                if (selected.length > 0) intakeFiles(selected);
                event.target.value = "";
              }}
            />
            <DropdownMenu.Root open={contentMenuOpen} onOpenChange={setContentMenuOpen}>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  aria-label="添加附件或调用指令"
                  title="添加附件或调用指令（Ctrl/⌘ + O）"
                  className="composer-icon-button"
                  disabled={submitting || compacting}
                >
                  <Paperclip className="size-[17px]" strokeWidth={1.75} aria-hidden="true" />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  className="composer-popover composer-action-menu"
                  side="top"
                  align="start"
                  sideOffset={10}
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
          </div>

          <div className="composer-trailing-tools">
            <div className="composer-footer-controls">
              {leadingControls}
              {footerControls}
            </div>
            {threadId && !contextStrip && (
              <ContextUsageIndicator
                usage={contextUsage ?? null}
                interactive={contextBreakdownEnabled}
              />
            )}
            {Boolean(speechRecognitionCtor) && (
              <button
                type="button"
                aria-label={dictating ? "停止语音听写" : "语音输入"}
                title={dictating ? "停止语音听写" : "语音输入"}
                aria-pressed={dictating}
                disabled={submitting || compacting}
                onClick={toggleDictation}
                className={cn(
                  "composer-icon-button",
                  dictating && "bg-destructive/12 text-destructive hover:bg-destructive/20 hover:text-destructive",
                )}
              >
                {dictating ? (
                  <MicOff className="size-4 animate-pulse" aria-hidden="true" />
                ) : (
                  <Mic className="size-[17px]" strokeWidth={1.75} aria-hidden="true" />
                )}
              </button>
            )}
            {running && onInterrupt ? (
              <>
                {canSendWhileRunning && hasDraftContent && (
                  <button
                    type="button"
                    aria-label={steerModifierActive ? "立刻插话引导" : "排入待发送队列"}
                    title={
                      steerModifierActive
                        ? "立刻插话引导当前任务"
                        : `点击排入队列，按住 ${isMacPlatform ? "⌘" : "Ctrl"}/Alt 点击可立刻插话`
                    }
                    className={actionButtonClass}
                    onClick={(event) => {
                      const shouldSteer =
                        steerModifierActive || event.altKey || event.metaKey || event.ctrlKey;
                      void submit(shouldSteer ? "steer" : "queue");
                    }}
                    disabled={submitBlocked || uploadsPending || steering}
                    aria-busy={steering}
                  >
                    {steering ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : steerModifierActive ? (
                      <CornerUpRight className="size-4" aria-hidden="true" />
                    ) : (
                      <ListPlus className="size-4" aria-hidden="true" />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  aria-label={interrupting ? "正在停止" : "停止生成"}
                  title={interrupting ? "正在停止…" : "停止生成"}
                  className="composer-stop-button"
                  onClick={() => void stop()}
                  disabled={interrupting}
                  aria-busy={interrupting}
                >
                  {interrupting ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                      <rect x="2" y="2" width="8" height="8" rx="1.5" />
                    </svg>
                  )}
                </button>
              </>
            ) : (
              <button
                type="button"
                aria-label="发送消息"
                title="发送消息 (Enter)"
                className={actionButtonClass}
                onClick={() => void submit()}
                disabled={!hasDraftContent || submitBlocked || uploadsPending}
                aria-busy={
                  submitting ||
                  compacting ||
                  draftAttachments.some((item) => item.status === "uploading")
                }
              >
                {submitting || compacting ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                    <path
                      d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                )}
              </button>
            )}
          </div>
        </div>
      </div>

      {contextStrip}
      {statusBar && (
        <div
          data-slot="composer-context-strip"
          className="mt-1 px-1 text-muted-foreground"
        >
          {statusBar}
        </div>
      )}
    </div>
  );
}
