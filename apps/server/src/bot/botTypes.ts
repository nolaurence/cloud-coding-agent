export const BOT_MESSAGE_RETENTION_HOURS = 48;
export const BOT_MESSAGE_RETENTION_MS = BOT_MESSAGE_RETENTION_HOURS * 60 * 60 * 1000;

export type BotMessageRole = "user" | "assistant";

export interface BotModelSelection {
  providerId: string;
  modelId: string;
}

export interface BotModelOption {
  providerId: string;
  providerName: string;
  modelId: string;
  label: string;
}

export interface BotMessage {
  id: string;
  userId: string;
  role: BotMessageRole;
  content: string;
  reasoning?: string;
  modelLabel?: string;
  createdAt: number;
}

export interface BotConversation {
  userId: string;
  summary: string;
  compactedCount: number;
  lastCompactedAt: number | null;
  model: BotModelSelection | null;
  updatedAt: number;
}

export interface BotStreamSnapshot {
  summary: string;
  compactedCount: number;
  lastCompactedAt: number | null;
  retentionHours: number;
  model: BotModelSelection | null;
  models: BotModelOption[];
  messages: BotMessage[];
}

export interface BotCompactionResult {
  compactedCount: number;
  summary: string;
  lastCompactedAt: number | null;
  totalCompactedCount: number;
  usedFallback: boolean;
}
