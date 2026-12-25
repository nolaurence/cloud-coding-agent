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

export interface BotDispatchedTaskRef {
  threadId: string;
  projectId: string;
  projectName: string;
  title: string;
  link: string;
  runtime: string;
  status: "running" | "completed" | "failed";
}

export interface BotToolTrace {
  name: string;
  label: string;
  summary: string;
  ok: boolean;
}

export type BotPersonaPreset = "grok" | "concise" | "sharp" | "custom";

export interface BotPersonaConfig {
  preset: BotPersonaPreset;
  customPrompt: string;
  multiBubble: boolean;
}

export interface BotQuickReply {
  label: string;
  value: string;
  description?: string;
}

export interface BotMessageMeta {
  kind?: "chat" | "cron" | "task_dispatched" | "task_result";
  turnId?: string;
  bubbleIndex?: number;
  cron?: {
    jobId: string;
    jobName: string;
  };
  tasks?: BotDispatchedTaskRef[];
  tools?: BotToolTrace[];
  choices?: BotQuickReply[];
  error?: boolean;
}

export interface BotMessage {
  id: string;
  userId: string;
  role: BotMessageRole;
  content: string;
  reasoning?: string;
  modelLabel?: string;
  meta?: BotMessageMeta;
  createdAt: number;
}

export interface BotConversation {
  userId: string;
  summary: string;
  compactedCount: number;
  lastCompactedAt: number | null;
  compactedUntilAt: number | null;
  model: BotModelSelection | null;
  persona: BotPersonaConfig;
  updatedAt: number;
}

export interface BotCronJob {
  id: string;
  userId: string;
  name: string;
  cronExpr: string;
  prompt: string;
  enabled: boolean;
  lastRunAt: number | null;
  lastStatus: "ok" | "error" | null;
  lastError: string | null;
  nextRunAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface BotStreamSnapshot {
  summary: string;
  compactedCount: number;
  lastCompactedAt: number | null;
  compactedUntilAt: number | null;
  retentionHours: number;
  model: BotModelSelection | null;
  persona: BotPersonaConfig;
  models: BotModelOption[];
  messages: BotMessage[];
  crons: BotCronJob[];
  memoryStats?: {
    activeCount: number;
    pinnedCount: number;
    episodeCount: number;
    autoExtract: boolean;
    mem0?: {
      enabled: boolean;
      mode: "cloud" | "self_hosted";
      configured: boolean;
      fromEnv: boolean;
      memoryCount?: number;
      error?: string;
    };
  };
}

export interface BotCompactionResult {
  compactedCount: number;
  summary: string;
  lastCompactedAt: number | null;
  compactedUntilAt: number | null;
  totalCompactedCount: number;
  usedFallback: boolean;
}

export type BotLivePushEvent =
  | { type: "message_appended"; message: BotMessage }
  | { type: "crons_changed"; crons: BotCronJob[] };
