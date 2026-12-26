import { BookOpen, Clock, Globe, Search, Sparkles } from "lucide-react";
import { cn } from "../../lib/utils";

/** 个人助手简洁蓝色鲸鱼头像徽标 */
export function BotAvatar({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 40 40"
      fill="none"
      aria-hidden="true"
      className={cn("shrink-0 select-none", className)}
    >
      <path
        d="M34.2 18.6c-.4-5.4-4.7-9.6-10.4-9.6-4.4 0-7.8 2.4-9.5 5.8-1.4-2.1-3.9-3.5-6.6-3.4-.7 0-1.1.7-.8 1.3 1.1 2.1 1.3 4.2.4 6.1-.8 1.6-2.2 2.4-2.6 3-.3.5-.1 1.1.4 1.3 2.2.9 4.7.8 6.8-.3 2.1 4.1 6.4 6.8 11.4 6.8 6.4 0 11.4-4.8 10.9-11z"
        fill="#4176E6"
      />
      <ellipse cx="24.5" cy="18.2" rx="1.6" ry="2.2" fill="#FFFFFF" />
      <ellipse cx="29.4" cy="18.2" rx="1.6" ry="2.2" fill="#FFFFFF" />
    </svg>
  );
}

export function ActivityIcon({ name }: { name: string }) {
  if (name === "web_search" || name === "web_fetch") {
    return (
      <Globe className="size-3.5 shrink-0 text-[var(--bt-accent-fg)]/85" strokeWidth={1.75} />
    );
  }
  if (name === "memory_save" || name === "memory_update" || name === "memory_forget") {
    return (
      <BookOpen className="size-3.5 shrink-0 text-[var(--bt-accent-fg)]/85" strokeWidth={1.75} />
    );
  }
  if (
    name === "memory_search" ||
    name === "search_chat_history" ||
    name === "search_threads" ||
    name === "list_threads" ||
    name === "read_thread"
  ) {
    return (
      <Search className="size-3.5 shrink-0 text-[var(--bt-accent-fg)]/85" strokeWidth={1.75} />
    );
  }
  if (
    name === "list_cron_jobs" ||
    name === "create_cron_job" ||
    name === "toggle_cron_job" ||
    name === "delete_cron_job"
  ) {
    return (
      <Clock className="size-3.5 shrink-0 text-[var(--bt-accent-fg)]/85" strokeWidth={1.75} />
    );
  }
  return (
    <Sparkles className="size-3.5 shrink-0 text-[var(--bt-accent-fg)]/85" strokeWidth={1.75} />
  );
}
