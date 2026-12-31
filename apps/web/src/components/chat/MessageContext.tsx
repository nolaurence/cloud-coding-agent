import { createContext } from "react";
import type { ImagePreviewTarget } from "../../lib/imagePreview";
import type { HtmlRenderPreviewTarget } from "../HtmlRenderFrame";
import type { AssistantCitationData } from "../../lib/assistantCitations";

export const shortTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
});

const sameYearTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

const fullDateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** 对齐 t3code-chinese formatDayAwareTimestamp：当天仅显示时分，跨天补月日，跨年补年份。 */
export function formatDayAwareTimestamp(at: number, now = Date.now()): string {
  const date = new Date(at);
  const current = new Date(now);
  if (Number.isNaN(date.getTime())) return "";
  const sameYear = date.getFullYear() === current.getFullYear();
  const sameDay =
    sameYear && date.getMonth() === current.getMonth() && date.getDate() === current.getDate();
  if (sameDay) return shortTimeFormatter.format(date);
  if (sameYear) return sameYearTimeFormatter.format(date);
  return `${date.getFullYear()}/${sameYearTimeFormatter.format(date)}`;
}

export function formatFullTimestampTooltip(at: number): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : fullDateTimeFormatter.format(date);
}

export function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (totalSeconds < 1) return "不到 1 秒";
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours} 小时 ${remainingMinutes} 分` : `${hours} 小时`;
}

export function firstLine(text: string): string {
  const line = text.split("\n").map((part) => part.trim()).find((part) => part.length > 0) ?? "";
  return line.replace(/^[#>*\-+\s]+/, "").slice(0, 160);
}

export interface MessageContextValue {
  threadId: string;
  shareToken?: string;
  showAuthors: boolean;
  onOpenImage?: (image: ImagePreviewTarget) => void;
  onOpenHtmlRender?: (target: HtmlRenderPreviewTarget) => void;
  onSendMessage?: (text: string) => Promise<void>;
  onCiteSelection?: (citation: AssistantCitationData) => void;
  onRevealCitation?: (citation: AssistantCitationData) => void;
}

export const MessageContext = createContext<MessageContextValue>({
  threadId: "",
  showAuthors: false,
});
