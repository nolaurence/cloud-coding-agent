import fs from "node:fs";
import path from "node:path";
import type { SessionEvent } from "@github/copilot-sdk";
import type { AuthUser, Project, ThreadMeta } from "@cca/protocol";
import { getUserRole } from "./auth.js";
import { flushDbWrites, query, usingDatabase } from "./db.js";
import { COPILOT_HOME, DATA_DIR } from "./env.js";
import { store } from "./store.js";
import { getThreadAccess } from "./threadAccess.js";

const SNIPPET_LENGTH = 240;
const DEFAULT_SEARCH_LIMIT = 12;
const MAX_SEARCH_LIMIT = 30;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 50;
const DEFAULT_READ_LIMIT = 20;
const MAX_READ_LIMIT = 50;
const DEFAULT_MAX_CHARS_PER_MESSAGE = 2000;
const MAX_CHARS_PER_MESSAGE_LIMIT = 8000;
const MAX_CANDIDATE_THREADS_TO_SCAN = 120;

export interface AccessibleWorkspaceSummary {
  id: string;
  name: string;
  owned: boolean;
  threadCount: number;
  latestUpdatedAt: number | null;
}

export interface ThreadListItem {
  threadId: string;
  projectId: string;
  projectName: string;
  title: string;
  link: string;
  runtime: string;
  archived: boolean;
  access: "owner" | "readonly" | "collaborate";
  updatedAt: number;
  createdAt: number;
}

export type ThreadSearchMatchSource = "title" | "user" | "assistant";

export interface ThreadSearchMatch {
  threadId: string;
  projectId: string;
  projectName: string;
  title: string;
  link: string;
  source: ThreadSearchMatchSource;
  snippet?: string;
  messageCreatedAt?: string;
  updatedAt: number;
  archived: boolean;
}

export interface ThreadReadableMessage {
  index: number;
  role: "user" | "assistant";
  content: string;
  truncated: boolean;
  timestamp?: string;
}

export interface ThreadReadResult {
  threadId: string;
  projectId: string;
  projectName: string;
  title: string;
  link: string;
  archived: boolean;
  totalMessages: number;
  offset: number;
  nextOffset: number | null;
  messages: ThreadReadableMessage[];
}

export interface ThreadSearchDependencies {
  getProjects?: () => readonly Project[];
  getThreads?: () => readonly ThreadMeta[];
  getUser?: (userId: string) => AuthUser;
  readEvents?: (threadId: string) => Promise<SessionEvent[]>;
}

function defaultAuthUser(userId: string): AuthUser {
  return { username: userId, role: getUserRole(userId) ?? "user" };
}

function isInternalUserMessage(data: { source?: string; content?: string }): boolean {
  const source = typeof data.source === "string" ? data.source.trim().toLowerCase() : "";
  const content = typeof data.content === "string" ? data.content : "";
  return Boolean(
    source === "jit-instruction" ||
      source === "skill" ||
      source.startsWith("skill-") ||
      source.startsWith("skill:") ||
      content.trimStart().startsWith("<skill-context"),
  );
}

function readJsonlEvents(filePath: string): SessionEvent[] {
  if (!fs.existsSync(filePath)) return [];
  const events: SessionEvent[] = [];
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as SessionEvent;
      if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
        events.push(parsed);
      }
    } catch {
      // Skip partially written lines
    }
  }
  return events;
}

function candidateJournalPaths(threadId: string): string[] {
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(threadId)) return [];
  return [
    path.join(DATA_DIR, "codex-home", threadId, "cca-events.jsonl"),
    path.join(DATA_DIR, "dsh-home", threadId, "cca-events.jsonl"),
    path.join(COPILOT_HOME, "session-state", threadId, "events.jsonl"),
  ];
}

async function readEventsFromDbBatch(
  threadIds: readonly string[],
): Promise<Map<string, SessionEvent[]>> {
  const result = new Map<string, SessionEvent[]>();
  if (!usingDatabase() || threadIds.length === 0) return result;
  await flushDbWrites();
  const batchSize = 100;
  for (let i = 0; i < threadIds.length; i += batchSize) {
    const batch = threadIds.slice(i, i + batchSize);
    const placeholders = batch.map(() => "?").join(", ");
    const { rows } = await query<{ thread_id: string; data: string | SessionEvent }>(
      `SELECT thread_id, data FROM thread_events WHERE thread_id IN (${placeholders}) AND event_type IN ('user.message', 'assistant.message') ORDER BY thread_id ASC, sequence_number ASC`,
      [...batch],
    );
    for (const row of rows) {
      let parsed: SessionEvent;
      try {
        parsed = typeof row.data === "string" ? (JSON.parse(row.data) as SessionEvent) : row.data;
      } catch {
        continue;
      }
      const list = result.get(row.thread_id) ?? [];
      list.push(parsed);
      result.set(row.thread_id, list);
    }
  }
  return result;
}

async function readEventsForThread(threadId: string): Promise<SessionEvent[]> {
  if (usingDatabase()) {
    const batch = await readEventsFromDbBatch([threadId]);
    const dbEvents = batch.get(threadId);
    if (dbEvents && dbEvents.length > 0) return dbEvents;
  }
  for (const journal of candidateJournalPaths(threadId)) {
    const events = readJsonlEvents(journal);
    if (events.length > 0) return events;
  }
  return [];
}

interface ExtractedMessage {
  role: "user" | "assistant";
  text: string;
  timestamp?: string;
}

function extractSearchableMessages(events: readonly SessionEvent[]): ExtractedMessage[] {
  const messages: ExtractedMessage[] = [];
  for (const event of events) {
    if (event.type === "user.message") {
      const data = event.data as { content?: string; source?: string };
      if (isInternalUserMessage(data)) continue;
      const text = typeof data.content === "string" ? data.content.trim() : "";
      if (!text) continue;
      messages.push({ role: "user", text, timestamp: event.timestamp });
    } else if (event.type === "assistant.message") {
      const data = event.data as { content?: string };
      const text = typeof data.content === "string" ? data.content.trim() : "";
      if (!text) continue;
      messages.push({ role: "assistant", text, timestamp: event.timestamp });
    }
  }
  return messages;
}

function normalizeForSearch(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function tokenizeQuery(rawQuery: string): { phrase: string; tokens: string[] } {
  const phrase = normalizeForSearch(rawQuery);
  if (!phrase) return { phrase: "", tokens: [] };
  const tokens = [...new Set(phrase.split(" ").filter((token) => token.length > 0))];
  return { phrase, tokens };
}

function scoreTextMatch(
  text: string,
  phrase: string,
  tokens: readonly string[],
): { matched: boolean; score: number; firstIndex: number } {
  if (tokens.length === 0) return { matched: false, score: 0, firstIndex: -1 };
  const lower = text.toLowerCase();
  const phraseIdx = lower.indexOf(phrase);
  if (phraseIdx !== -1) {
    return { matched: true, score: 100, firstIndex: phraseIdx };
  }
  let earliest = -1;
  for (const token of tokens) {
    const idx = lower.indexOf(token);
    if (idx === -1) return { matched: false, score: 0, firstIndex: -1 };
    if (earliest === -1 || idx < earliest) earliest = idx;
  }
  return { matched: true, score: 65, firstIndex: earliest };
}

function buildSnippet(text: string, firstIndex: number, maxLength = SNIPPET_LENGTH): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLength) return compact;
  const approxIdx = Math.max(0, Math.min(firstIndex, compact.length - 1));
  const half = Math.floor(maxLength / 2);
  let start = Math.max(0, approxIdx - half);
  let end = Math.min(compact.length, start + maxLength);
  if (end - start < maxLength) {
    start = Math.max(0, end - maxLength);
  }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < compact.length ? "…" : "";
  return `${prefix}${compact.slice(start, end).trim()}${suffix}`;
}

function accessibleContext(userId: string, deps: ThreadSearchDependencies = {}) {
  const user = deps.getUser ? deps.getUser(userId) : defaultAuthUser(userId);
  const allProjects = deps.getProjects ? deps.getProjects() : store.projects;
  const allThreads = deps.getThreads ? deps.getThreads() : store.threads;
  const projectById = new Map(allProjects.map((project) => [project.id, project]));

  const accessibleThreads: Array<{
    thread: ThreadMeta;
    access: "owner" | "readonly" | "collaborate";
    projectName: string;
  }> = [];

  for (const thread of allThreads) {
    const access = getThreadAccess(user, thread);
    if (!access) continue;
    const projectName = projectById.get(thread.projectId)?.name ?? thread.projectId;
    accessibleThreads.push({ thread, access, projectName });
  }

  return { user, allProjects, projectById, accessibleThreads };
}

export function listAccessibleWorkspaces(
  userId: string,
  deps: ThreadSearchDependencies = {},
): AccessibleWorkspaceSummary[] {
  const { allProjects, accessibleThreads } = accessibleContext(userId, deps);
  const stats = new Map<string, { count: number; latest: number | null }>();
  for (const { thread } of accessibleThreads) {
    if (thread.archived) continue;
    const entry = stats.get(thread.projectId) ?? { count: 0, latest: null };
    entry.count += 1;
    if (entry.latest === null || thread.updatedAt > entry.latest) {
      entry.latest = thread.updatedAt;
    }
    stats.set(thread.projectId, entry);
  }

  const workspaceMap = new Map<string, AccessibleWorkspaceSummary>();
  for (const project of allProjects) {
    const owned = project.ownerId === userId;
    const stat = stats.get(project.id);
    if (!owned && !stat) continue;
    workspaceMap.set(project.id, {
      id: project.id,
      name: project.name,
      owned,
      threadCount: stat?.count ?? 0,
      latestUpdatedAt: stat?.latest ?? null,
    });
  }

  return [...workspaceMap.values()].sort(
    (a, b) =>
      Number(b.owned) - Number(a.owned) ||
      (b.latestUpdatedAt ?? 0) - (a.latestUpdatedAt ?? 0) ||
      a.name.localeCompare(b.name),
  );
}

export function listAccessibleThreads(
  userId: string,
  options: { projectId?: string; includeArchived?: boolean; limit?: number } = {},
  deps: ThreadSearchDependencies = {},
): ThreadListItem[] {
  const { accessibleThreads } = accessibleContext(userId, deps);
  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT));
  const includeArchived = Boolean(options.includeArchived);
  const projectFilter = options.projectId?.trim();

  return accessibleThreads
    .filter(({ thread }) => {
      if (!includeArchived && thread.archived) return false;
      if (projectFilter && thread.projectId !== projectFilter) return false;
      return true;
    })
    .sort((a, b) => b.thread.updatedAt - a.thread.updatedAt)
    .slice(0, limit)
    .map(({ thread, access, projectName }) => ({
      threadId: thread.id,
      projectId: thread.projectId,
      projectName,
      title: thread.title,
      link: `/thread/${encodeURIComponent(thread.id)}`,
      runtime: thread.runtime ?? "codex",
      archived: thread.archived,
      access,
      updatedAt: thread.updatedAt,
      createdAt: thread.createdAt,
    }));
}

export async function searchAccessibleThreads(
  userId: string,
  options: {
    query: string;
    projectId?: string;
    includeArchived?: boolean;
    limit?: number;
  },
  deps: ThreadSearchDependencies = {},
): Promise<{ query: string; totalScanned: number; matches: ThreadSearchMatch[] }> {
  const { phrase, tokens } = tokenizeQuery(options.query);
  if (!phrase) {
    return { query: "", totalScanned: 0, matches: [] };
  }

  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT));
  const includeArchived = Boolean(options.includeArchived);
  const projectFilter = options.projectId?.trim();

  const { accessibleThreads } = accessibleContext(userId, deps);
  const candidates = accessibleThreads
    .filter(({ thread }) => {
      if (!includeArchived && thread.archived) return false;
      if (projectFilter && thread.projectId !== projectFilter) return false;
      return true;
    })
    .sort((a, b) => b.thread.updatedAt - a.thread.updatedAt)
    .slice(0, MAX_CANDIDATE_THREADS_TO_SCAN);

  // Batch load from DB if using database and no custom reader was injected
  const dbEventsByThread =
    !deps.readEvents && usingDatabase()
      ? await readEventsFromDbBatch(candidates.map((c) => c.thread.id))
      : new Map<string, SessionEvent[]>();

  const ranked: Array<{ score: number; match: ThreadSearchMatch }> = [];

  for (const { thread, projectName } of candidates) {
    const titleComposite = `${thread.title} ${projectName}`;
    const titleMatch = scoreTextMatch(titleComposite, phrase, tokens);

    let bestScore = titleMatch.matched ? titleMatch.score + 20 : 0;
    let bestSource: ThreadSearchMatchSource | null = titleMatch.matched ? "title" : null;
    let bestSnippet: string | undefined;
    let bestMessageCreatedAt: string | undefined;

    let events: SessionEvent[];
    if (deps.readEvents) {
      events = await deps.readEvents(thread.id);
    } else {
      const fromDb = dbEventsByThread.get(thread.id);
      events = fromDb && fromDb.length > 0 ? fromDb : await readEventsForThread(thread.id);
    }

    const messages = extractSearchableMessages(events);
    // Scan newest messages first so snippet highlights the most recent hit
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]!;
      const hit = scoreTextMatch(msg.text, phrase, tokens);
      if (!hit.matched) continue;
      // Prefer exact message match snippet even if title also matched
      const messageScore = hit.score + (msg.role === "user" ? 10 : 5);
      if (bestSnippet === undefined || messageScore > bestScore) {
        bestSnippet = buildSnippet(msg.text, hit.firstIndex);
        bestMessageCreatedAt = msg.timestamp;
        if (!titleMatch.matched || messageScore > bestScore) {
          bestSource = msg.role;
          bestScore = Math.max(bestScore, messageScore);
        }
      }
      if (hit.score >= 100) break;
    }

    if (bestSource !== null) {
      ranked.push({
        score: bestScore,
        match: {
          threadId: thread.id,
          projectId: thread.projectId,
          projectName,
          title: thread.title,
          link: `/thread/${encodeURIComponent(thread.id)}`,
          source: bestSource,
          ...(bestSnippet ? { snippet: bestSnippet } : {}),
          ...(bestMessageCreatedAt ? { messageCreatedAt: bestMessageCreatedAt } : {}),
          updatedAt: thread.updatedAt,
          archived: thread.archived,
        },
      });
    }
  }

  ranked.sort(
    (a, b) => b.score - a.score || b.match.updatedAt - a.match.updatedAt,
  );

  return {
    query: phrase,
    totalScanned: candidates.length,
    matches: ranked.slice(0, limit).map((item) => item.match),
  };
}

export async function readAccessibleThread(
  userId: string,
  options: {
    threadId: string;
    offset?: number;
    limit?: number;
    maxCharsPerMessage?: number;
  },
  deps: ThreadSearchDependencies = {},
): Promise<ThreadReadResult> {
  const { accessibleThreads } = accessibleContext(userId, deps);
  const found = accessibleThreads.find(({ thread }) => thread.id === options.threadId);
  if (!found) {
    throw new Error("会话不存在或无权访问");
  }

  const events = deps.readEvents
    ? await deps.readEvents(found.thread.id)
    : await readEventsForThread(found.thread.id);
  const allMessages = extractSearchableMessages(events);

  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? DEFAULT_READ_LIMIT), MAX_READ_LIMIT));
  const maxChars = Math.max(
    200,
    Math.min(
      Math.floor(options.maxCharsPerMessage ?? DEFAULT_MAX_CHARS_PER_MESSAGE),
      MAX_CHARS_PER_MESSAGE_LIMIT,
    ),
  );

  const slice = allMessages.slice(offset, offset + limit);
  const nextOffset = offset + slice.length < allMessages.length ? offset + slice.length : null;

  return {
    threadId: found.thread.id,
    projectId: found.thread.projectId,
    projectName: found.projectName,
    title: found.thread.title,
    link: `/thread/${encodeURIComponent(found.thread.id)}`,
    archived: found.thread.archived,
    totalMessages: allMessages.length,
    offset,
    nextOffset,
    messages: slice.map((msg, idx) => {
      const truncated = msg.text.length > maxChars;
      return {
        index: offset + idx,
        role: msg.role,
        content: truncated ? `${msg.text.slice(0, maxChars)}…` : msg.text,
        truncated,
        ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
      };
    }),
  };
}
