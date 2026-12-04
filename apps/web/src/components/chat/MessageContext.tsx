import { createContext } from "react";
import type { ImagePreviewTarget } from "../../lib/imagePreview";
import type { HtmlRenderPreviewTarget } from "../HtmlRenderFrame";

export const shortTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
});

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
}

export const MessageContext = createContext<MessageContextValue>({
  threadId: "",
  showAuthors: false,
});
