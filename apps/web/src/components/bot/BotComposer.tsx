import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  BookOpen,
  Clock,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "../../lib/utils";
import { BOT_NAME, type BotDetailsView, type QueuedBotMessage } from "./botUtils";

export interface BotComposerProps {
  input: string;
  onChangeInput: (value: string) => void;
  loading: boolean;
  streaming: boolean;
  hasModels: boolean;
  hasMessages: boolean;
  error: string;
  onClearError: () => void;
  queuedMessages: readonly QueuedBotMessage[];
  onSteerQueued: (itemId?: string) => void;
  onRemoveQueued: (itemId: string) => void;
  onSend: (rawText?: string, opts?: { steer?: boolean }) => void;
  onStop: () => void;
  onOpenDrawerSection: (view: BotDetailsView) => void;
  onRefreshStream: () => void;
  onRequestClearMessages: () => void;
  focusSignal: number;
}

export function BotComposer({
  input,
  onChangeInput,
  loading,
  streaming,
  hasModels,
  hasMessages,
  error,
  onClearError,
  queuedMessages,
  onSteerQueued,
  onRemoveQueued,
  onSend,
  onStop,
  onOpenDrawerSection,
  onRefreshStream,
  onRequestClearMessages,
  focusSignal,
}: BotComposerProps) {
  const [composing, setComposing] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const plusMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (focusSignal > 0) {
      textareaRef.current?.focus();
    }
  }, [focusSignal]);

  useEffect(() => {
    if (!plusMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (plusMenuRef.current && !plusMenuRef.current.contains(event.target as Node)) {
        setPlusMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPlusMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [plusMenuOpen]);

  const adjustTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "0px";
    const measured = Math.max(el.scrollHeight, 32);
    const clamped = Math.min(measured, 168);
    el.style.height = `${clamped}px`;
    el.style.overflowY = measured > 168 ? "auto" : "hidden";
  }, []);

  useEffect(() => {
    adjustTextareaHeight();
  }, [input, adjustTextareaHeight]);

  const triggerSend = (opts?: { steer?: boolean }) => {
    setPlusMenuOpen(false);
    onSend(undefined, opts);
  };

  return (
    <div className="dsb-fade-bottom pointer-events-none absolute inset-x-0 bottom-0 z-20 px-3 pt-5 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:px-6 sm:pt-6 sm:pb-5">
      <div className="pointer-events-auto mx-auto w-full max-w-[748px]">
        {error && (
          <div
            role="alert"
            className="mb-2.5 flex items-center justify-between gap-2 rounded-xl border border-red-200/80 bg-red-50/95 px-3.5 py-2 text-[12.5px] leading-5 text-red-700 dark:border-red-900/60 dark:bg-red-950/80 dark:text-red-300"
          >
            <span className="min-w-0 flex-1 break-words">{error}</span>
            <button
              type="button"
              className="shrink-0 text-[12px] underline underline-offset-2"
              onClick={onClearError}
            >
              关闭
            </button>
          </div>
        )}

        {/* 连发消息队列条（回复中发消息自动排队，可一键「插话」打断重答） */}
        {queuedMessages.length > 0 && (
          <div className="dsb-detail-card mb-2 space-y-1.5 px-3 py-2 shadow-sm">
            <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--bt-ink-3)]">
              <span>待发送队列（{queuedMessages.length} 条 · 回复完自动发出）</span>
              <button
                type="button"
                onClick={() => onSteerQueued()}
                className="font-medium text-[var(--bt-accent-fg)] hover:underline"
              >
                立刻插话
              </button>
            </div>
            <div className="space-y-1">
              {queuedMessages.map((q) => (
                <div
                  key={q.id}
                  className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bt-hover)]/70 px-2.5 py-1 text-[12.5px] text-[var(--bt-ink)]"
                >
                  <span className="min-w-0 flex-1 truncate">{q.text}</span>
                  <button
                    type="button"
                    title="移出队列"
                    aria-label="移出队列"
                    onClick={() => onRemoveQueued(q.id)}
                    className="shrink-0 text-[var(--bt-ink-3)] hover:text-[var(--bt-ink)]"
                  >
                    <X className="size-3.5" strokeWidth={1.75} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="dsb-composer-capsule flex items-end gap-2 rounded-[18px] py-2 pr-2 pl-2.5 sm:rounded-[20px]">
          {/* 左侧 "+" 快捷操作菜单（不支持新建机器人） */}
          <div ref={plusMenuRef} className="relative shrink-0">
            <button
              type="button"
              aria-label="更多操作"
              aria-expanded={plusMenuOpen}
              disabled={streaming}
              onClick={() => setPlusMenuOpen((open) => !open)}
              className="flex size-8 items-center justify-center rounded-full text-[var(--bt-ink-2)] transition-colors hover:bg-[var(--bt-hover)] hover:text-[var(--bt-ink)] disabled:opacity-40"
            >
              <Plus className="size-[18px]" strokeWidth={1.75} />
            </button>

            {plusMenuOpen && (
              <div className="dsb-detail-card absolute bottom-11 left-0 z-30 w-48 overflow-hidden p-1 shadow-lg">
                <button
                  type="button"
                  onClick={() => {
                    setPlusMenuOpen(false);
                    onOpenDrawerSection("persona");
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
                >
                  <SlidersHorizontal
                    className="size-3.5 text-[var(--bt-ink-2)]"
                    strokeWidth={1.75}
                  />
                  <span>调整说话风格</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPlusMenuOpen(false);
                    onOpenDrawerSection("memory");
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
                >
                  <BookOpen className="size-3.5 text-[var(--bt-ink-2)]" strokeWidth={1.75} />
                  <span>查看长期记忆</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPlusMenuOpen(false);
                    onOpenDrawerSection("crons");
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
                >
                  <Clock className="size-3.5 text-[var(--bt-ink-2)]" strokeWidth={1.75} />
                  <span>管理定时任务</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPlusMenuOpen(false);
                    onRefreshStream();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-[var(--bt-ink)] transition-colors hover:bg-[var(--bt-hover)]"
                >
                  <RefreshCw className="size-3.5 text-[var(--bt-ink-2)]" strokeWidth={1.75} />
                  <span>立即检查 48h 压缩</span>
                </button>
                <div className="my-1 h-px bg-[var(--bt-line)]" />
                <button
                  type="button"
                  disabled={!hasMessages}
                  onClick={() => {
                    setPlusMenuOpen(false);
                    onRequestClearMessages();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-[var(--bt-danger)] transition-colors hover:bg-[var(--bt-hover)] disabled:opacity-40"
                >
                  <Trash2 className="size-3.5" strokeWidth={1.75} />
                  <span>清空当前对话</span>
                </button>
              </div>
            )}
          </div>

          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            disabled={loading}
            onChange={(event) => onChangeInput(event.target.value)}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !composing &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                triggerSend(event.altKey ? { steer: true } : undefined);
              }
            }}
            placeholder={
              loading
                ? "正在加载对话…"
                : !hasModels
                  ? "请先在「设置 → 模型」中配置模型"
                  : streaming
                    ? "继续发一句（回车排队，或点插话打断）"
                    : `给 ${BOT_NAME} 发消息`
            }
            className="m-0 block max-h-[168px] min-h-[32px] min-w-0 flex-1 resize-none self-center bg-transparent py-[5px] text-[14px] leading-[22px] text-[var(--bt-ink)] outline-none placeholder:truncate placeholder:leading-[22px] placeholder:text-[var(--bt-ink-3)]"
          />

          {streaming ? (
            <div className="flex shrink-0 items-center gap-1.5">
              {input.trim() && hasModels && (
                <>
                  <button
                    type="button"
                    title="打断当前回复并立刻改口回答"
                    onClick={() => triggerSend({ steer: true })}
                    className="h-8 rounded-full border border-[var(--bt-accent-fg)]/40 bg-[var(--bt-accent-soft)] px-2.5 text-[12px] font-medium text-[var(--bt-accent-fg)] transition-colors hover:bg-[var(--bt-accent)] hover:text-white"
                  >
                    插话
                  </button>
                  <button
                    type="button"
                    aria-label="排入待发送队列"
                    title="排入队列（当前说完自动发送）"
                    onClick={() => triggerSend()}
                    className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--bt-accent)] text-white transition-colors hover:bg-[var(--bt-accent-hover)]"
                  >
                    <ArrowUp className="size-4" strokeWidth={2} />
                  </button>
                </>
              )}
              <button
                type="button"
                aria-label="停止生成"
                title="停止生成"
                onClick={onStop}
                className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--bt-ink)] text-[var(--bt-main)] transition-opacity hover:opacity-85"
              >
                <Square className="size-3 fill-current" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              aria-label="发送消息"
              title="发送消息"
              disabled={!input.trim() || !hasModels}
              onClick={() => triggerSend()}
              className={cn(
                "flex size-8 shrink-0 items-center justify-center rounded-full transition-all",
                input.trim() && hasModels
                  ? "bg-[var(--bt-accent)] text-white hover:bg-[var(--bt-accent-hover)]"
                  : "bg-[var(--bt-hover)] text-[var(--bt-ink-3)]",
              )}
            >
              <ArrowUp className="size-4" strokeWidth={2} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
