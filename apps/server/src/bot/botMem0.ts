import type { Mem0Config, Mem0Mode } from "@cca/protocol";
import { store } from "../store.js";

export const DEFAULT_MEM0_CLOUD_BASE_URL = "https://api.mem0.ai";
export const DEFAULT_MEM0_SELF_HOSTED_BASE_URL = "http://127.0.0.1:8888";
export const DEFAULT_MEM0_AGENT_ID = "cca-personal-bot";
export const DEFAULT_MEM0_TOP_K = 6;
export const MEM0_ID_PREFIX = "mem0:";

const SEARCH_TIMEOUT_MS = 6_000;
const WRITE_TIMEOUT_MS = 18_000;
const TEST_TIMEOUT_MS = 8_000;

export interface EffectiveMem0Config {
  enabled: boolean;
  mode: Mem0Mode;
  baseUrl: string;
  apiKey?: string;
  orgId?: string;
  projectId?: string;
  agentId: string;
  topK: number;
  rerank?: boolean;
  keywordSearch?: boolean;
  scoreThreshold?: number;
  profileEnabled: boolean;
  fromEnv: boolean;
  configured: boolean;
  active: boolean;
}

export interface Mem0Status {
  enabled: boolean;
  mode: Mem0Mode;
  configured: boolean;
  fromEnv: boolean;
  memoryCount?: number;
  error?: string;
}

export interface Mem0Record {
  id: string;
  memory: string;
  score?: number;
  category: "profile" | "preference" | "project" | "fact" | "task";
  tags: string[];
  metadata: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface Mem0AddResult {
  ok: boolean;
  addedCount: number;
  updatedCount: number;
  deletedCount: number;
  ids: string[];
  error?: string;
}

export interface Mem0TestResult {
  ok: boolean;
  mode: Mem0Mode;
  baseUrl: string;
  latencyMs: number;
  memoryCount?: number;
  message: string;
}

export interface BotMem0Dependencies {
  getConfig?: () => Mem0Config | undefined;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export function isMem0Id(id: string | undefined | null): boolean {
  return typeof id === "string" && id.startsWith(MEM0_ID_PREFIX) && id.length > MEM0_ID_PREFIX.length;
}

export function toMem0PrefixedId(remoteId: string): string {
  const trimmed = remoteId.trim();
  return trimmed.startsWith(MEM0_ID_PREFIX) ? trimmed : `${MEM0_ID_PREFIX}${trimmed}`;
}

export function stripMem0Prefix(id: string): string {
  return isMem0Id(id) ? id.slice(MEM0_ID_PREFIX.length).trim() : id.trim();
}

function normalizeMode(rawMode?: string, baseUrl?: string): Mem0Mode {
  if (rawMode?.trim()) {
    return rawMode.trim().toLowerCase() === "self_hosted" ? "self_hosted" : "cloud";
  }
  if (baseUrl?.trim() && !baseUrl.toLowerCase().includes("api.mem0.ai")) {
    return "self_hosted";
  }
  return "cloud";
}

function normalizeBaseUrl(rawBaseUrl: string | undefined, mode: Mem0Mode): string {
  const trimmed = rawBaseUrl?.trim();
  if (!trimmed) {
    return mode === "self_hosted" ? DEFAULT_MEM0_SELF_HOSTED_BASE_URL : DEFAULT_MEM0_CLOUD_BASE_URL;
  }
  return trimmed.replace(/\/+$/, "");
}

function clampTopK(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MEM0_TOP_K;
  return Math.max(1, Math.min(20, Math.round(value)));
}

function clampThreshold(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(1, value));
}

function parseOptionalBool(raw: string | undefined): boolean | undefined {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed === "1" || trimmed === "true") return true;
  if (trimmed === "0" || trimmed === "false") return false;
  return undefined;
}

export function resolveMem0Config(
  deps: BotMem0Dependencies = {},
  override?: Mem0Config | null,
): EffectiveMem0Config {
  const env = deps.env ?? process.env;
  const saved = deps.getConfig ? deps.getConfig() : store.settings.mem0;
  const source = override ?? saved;

  if (source) {
    const mode = normalizeMode(source.mode, source.baseUrl);
    const baseUrl = normalizeBaseUrl(source.baseUrl, mode);
    const apiKey =
      source.apiKey?.trim() ||
      (override ? saved?.apiKey?.trim() : undefined) ||
      env.MEM0_API_KEY?.trim() ||
      undefined;
    const orgId = source.orgId?.trim() || undefined;
    const projectId = source.projectId?.trim() || undefined;
    const agentId = source.agentId !== undefined ? source.agentId.trim() : DEFAULT_MEM0_AGENT_ID;
    const topK = clampTopK(source.topK);
    const scoreThreshold = clampThreshold(source.scoreThreshold);
    const configured = mode === "cloud" ? Boolean(baseUrl && apiKey) : Boolean(baseUrl);
    const enabled = Boolean(source.enabled);
    return {
      enabled,
      mode,
      baseUrl,
      ...(apiKey ? { apiKey } : {}),
      ...(orgId ? { orgId } : {}),
      ...(projectId ? { projectId } : {}),
      agentId,
      topK,
      ...(source.rerank !== undefined ? { rerank: Boolean(source.rerank) } : {}),
      ...(source.keywordSearch !== undefined ? { keywordSearch: Boolean(source.keywordSearch) } : {}),
      ...(scoreThreshold !== undefined ? { scoreThreshold } : {}),
      profileEnabled: source.profileEnabled !== false,
      fromEnv: false,
      configured,
      active: enabled && configured,
    };
  }

  const envApiKey = env.MEM0_API_KEY?.trim() || undefined;
  const envBaseUrl = env.MEM0_BASE_URL?.trim() || undefined;
  const envEnabledRaw = env.MEM0_ENABLED?.trim();
  const enabled = envEnabledRaw
    ? envEnabledRaw === "1" || envEnabledRaw.toLowerCase() === "true"
    : Boolean(envApiKey || envBaseUrl);
  const mode = normalizeMode(env.MEM0_MODE, envBaseUrl);
  const baseUrl = normalizeBaseUrl(envBaseUrl, mode);
  const orgId = env.MEM0_ORG_ID?.trim() || undefined;
  const projectId = env.MEM0_PROJECT_ID?.trim() || undefined;
  const agentId = env.MEM0_AGENT_ID !== undefined ? env.MEM0_AGENT_ID.trim() : DEFAULT_MEM0_AGENT_ID;
  const envTopK = env.MEM0_TOP_K ? Number.parseInt(env.MEM0_TOP_K, 10) : undefined;
  const topK = clampTopK(Number.isFinite(envTopK) ? envTopK : undefined);
  const envRerank = parseOptionalBool(env.MEM0_RERANK);
  const envKeyword = parseOptionalBool(env.MEM0_KEYWORD_SEARCH);
  const envThresholdRaw = env.MEM0_SCORE_THRESHOLD ? Number.parseFloat(env.MEM0_SCORE_THRESHOLD) : undefined;
  const scoreThreshold = clampThreshold(envThresholdRaw);
  const envProfile = parseOptionalBool(env.MEM0_PROFILE_ENABLED);
  const configured = mode === "cloud" ? Boolean(baseUrl && envApiKey) : Boolean(baseUrl);
  return {
    enabled,
    mode,
    baseUrl,
    ...(envApiKey ? { apiKey: envApiKey } : {}),
    ...(orgId ? { orgId } : {}),
    ...(projectId ? { projectId } : {}),
    agentId,
    topK,
    ...(envRerank !== undefined ? { rerank: envRerank } : {}),
    ...(envKeyword !== undefined ? { keywordSearch: envKeyword } : {}),
    ...(scoreThreshold !== undefined ? { scoreThreshold } : {}),
    profileEnabled: envProfile !== false,
    fromEnv: enabled,
    configured,
    active: enabled && configured,
  };
}

export function getMem0Status(
  deps: BotMem0Dependencies = {},
  extra?: { memoryCount?: number; error?: string },
): Mem0Status {
  const cfg = resolveMem0Config(deps);
  return {
    enabled: cfg.enabled,
    mode: cfg.mode,
    configured: cfg.configured,
    fromEnv: cfg.fromEnv,
    ...(extra?.memoryCount !== undefined ? { memoryCount: extra.memoryCount } : {}),
    ...(extra?.error ? { error: extra.error } : {}),
  };
}

function buildHeaders(cfg: EffectiveMem0Config, hasJsonBody: boolean): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (hasJsonBody) headers["Content-Type"] = "application/json";
  if (cfg.apiKey) {
    headers.Authorization = `Token ${cfg.apiKey}`;
    if (cfg.mode === "self_hosted") {
      headers["X-API-Key"] = cfg.apiKey;
    }
  }
  return headers;
}

function buildScopeQuery(cfg: EffectiveMem0Config, userId: string): string {
  const params = new URLSearchParams();
  params.set("user_id", userId);
  if (cfg.agentId) params.set("agent_id", cfg.agentId);
  if (cfg.mode === "cloud") {
    if (cfg.orgId) params.set("org_id", cfg.orgId);
    if (cfg.projectId) params.set("project_id", cfg.projectId);
  }
  return params.toString();
}

function mapCategory(raw: unknown, categories?: unknown): Mem0Record["category"] {
  const direct = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (
    direct === "profile" ||
    direct === "preference" ||
    direct === "project" ||
    direct === "fact" ||
    direct === "task"
  ) {
    return direct;
  }
  const first = Array.isArray(categories) && typeof categories[0] === "string"
    ? categories[0].toLowerCase()
    : "";
  if (first.includes("pref") || first.includes("style") || first.includes("habit")) return "preference";
  if (first.includes("profile") || first.includes("personal") || first.includes("bio")) return "profile";
  if (first.includes("project") || first.includes("work") || first.includes("code")) return "project";
  if (first.includes("task") || first.includes("todo") || first.includes("plan")) return "task";
  return "fact";
}

function parseTimestamp(raw: unknown, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function extractRecords(payload: unknown): Mem0Record[] {
  const list = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object"
      ? (Array.isArray((payload as Record<string, unknown>).results)
          ? ((payload as Record<string, unknown>).results as unknown[])
          : Array.isArray((payload as Record<string, unknown>).memories)
            ? ((payload as Record<string, unknown>).memories as unknown[])
            : Array.isArray((payload as Record<string, unknown>).data)
              ? ((payload as Record<string, unknown>).data as unknown[])
              : [])
      : [];

  const now = Date.now();
  const out: Mem0Record[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const memory =
      (typeof obj.memory === "string" && obj.memory.trim()) ||
      (typeof obj.text === "string" && obj.text.trim()) ||
      (typeof obj.data === "string" && obj.data.trim()) ||
      "";
    if (!memory) continue;
    const id =
      (typeof obj.id === "string" && obj.id.trim()) ||
      (typeof obj.memory_id === "string" && obj.memory_id.trim()) ||
      "unknown";
    const metadata =
      obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)
        ? (obj.metadata as Record<string, unknown>)
        : {};
    const tags: string[] = [];
    if (Array.isArray(metadata.tags)) {
      for (const t of metadata.tags) {
        if (typeof t === "string" && t.trim()) tags.push(t.trim());
      }
    } else if (Array.isArray(obj.categories)) {
      for (const c of obj.categories) {
        if (typeof c === "string" && c.trim()) tags.push(c.trim());
      }
    }
    const createdAt = parseTimestamp(obj.created_at ?? obj.createdAt, now);
    const updatedAt = parseTimestamp(obj.updated_at ?? obj.updatedAt, createdAt);
    const rawExpires = metadata.expires_at;
    if (rawExpires !== undefined && rawExpires !== null) {
      const expiresAt = parseTimestamp(rawExpires, Number.NaN);
      if (Number.isFinite(expiresAt) && expiresAt <= now) continue;
    }
    out.push({
      id,
      memory,
      ...(typeof obj.score === "number" ? { score: obj.score } : {}),
      category: mapCategory(metadata.category, obj.categories),
      tags,
      metadata,
      createdAt,
      updatedAt,
    });
  }
  return out;
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; text: string; data: unknown }> {
  const resp = await fetchImpl(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await resp.text();
  let data: unknown = null;
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  return { ok: resp.ok, status: resp.status, text, data };
}

export async function listMem0Memories(
  userId: string,
  deps: BotMem0Dependencies = {},
  override?: Mem0Config | null,
  timeoutMs = SEARCH_TIMEOUT_MS,
): Promise<Mem0Record[]> {
  const cfg = resolveMem0Config(deps, override);
  if (!override && !cfg.active) return [];
  if (!cfg.configured) throw new Error(cfg.mode === "cloud" ? "请填写 Mem0 Cloud API Key" : "请填写自托管 Mem0 服务地址");
  const fetchImpl = deps.fetchImpl ?? fetch;
  const qs = buildScopeQuery(cfg, userId.trim());
  const url = cfg.mode === "cloud" ? `${cfg.baseUrl}/v1/memories/?${qs}` : `${cfg.baseUrl}/memories?${qs}`;
  const res = await fetchJson(fetchImpl, url, { method: "GET", headers: buildHeaders(cfg, false) }, timeoutMs);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${res.text.slice(0, 200)}`);
  }
  return extractRecords(res.data);
}

export async function testMem0Connection(
  probeUserId: string,
  override?: Mem0Config | null,
  deps: BotMem0Dependencies = {},
): Promise<Mem0TestResult> {
  const cfg = resolveMem0Config(deps, override);
  if (!cfg.configured) {
    return {
      ok: false,
      mode: cfg.mode,
      baseUrl: cfg.baseUrl,
      latencyMs: 0,
      message:
        cfg.mode === "cloud"
          ? "请填写 Mem0 Cloud API Key"
          : "请填写自托管 Mem0 服务地址（如 http://127.0.0.1:8888）",
    };
  }
  const start = Date.now();
  try {
    const items = await listMem0Memories(probeUserId, deps, override ?? { ...cfg, enabled: true }, TEST_TIMEOUT_MS);
    const latencyMs = Math.max(0, Date.now() - start);
    return {
      ok: true,
      mode: cfg.mode,
      baseUrl: cfg.baseUrl,
      latencyMs,
      memoryCount: items.length,
      message: `连接成功（当前用户已有 ${items.length} 条 Mem0 记忆，${latencyMs}ms）`,
    };
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - start);
    const msg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      mode: cfg.mode,
      baseUrl: cfg.baseUrl,
      latencyMs,
      message: `连接失败：${msg}`,
    };
  }
}

function applyScoreThreshold(records: Mem0Record[], threshold: number | undefined): Mem0Record[] {
  if (threshold === undefined || threshold <= 0 || records.length === 0) return records;
  return records.filter((rec) => rec.score === undefined || rec.score >= threshold);
}

export async function searchMem0Memories(
  userId: string,
  query: string,
  options: { limit?: number; deps?: BotMem0Dependencies } = {},
): Promise<Mem0Record[]> {
  const deps = options.deps ?? {};
  const cfg = resolveMem0Config(deps);
  if (!cfg.active || !userId.trim() || !query.trim()) return [];
  const fetchImpl = deps.fetchImpl ?? fetch;
  const topK = options.limit ? Math.max(1, Math.min(20, options.limit)) : cfg.topK;

  try {
    if (cfg.mode === "cloud") {
      const andFilters: Array<Record<string, string>> = [{ user_id: userId.trim() }];
      if (cfg.agentId) andFilters.push({ agent_id: cfg.agentId });
      const tuning: Record<string, unknown> = {
        ...(cfg.rerank !== undefined ? { rerank: cfg.rerank } : {}),
        ...(cfg.keywordSearch !== undefined ? { keyword_search: cfg.keywordSearch } : {}),
        ...(cfg.scoreThreshold !== undefined ? { threshold: cfg.scoreThreshold } : {}),
      };
      const v2Payload: Record<string, unknown> = {
        query: query.trim(),
        top_k: topK,
        filters: { AND: andFilters },
        ...tuning,
        ...(cfg.orgId ? { org_id: cfg.orgId } : {}),
        ...(cfg.projectId ? { project_id: cfg.projectId } : {}),
      };
      let res = await fetchJson(
        fetchImpl,
        `${cfg.baseUrl}/v2/memories/search/`,
        { method: "POST", headers: buildHeaders(cfg, true), body: JSON.stringify(v2Payload) },
        SEARCH_TIMEOUT_MS,
      );
      if (res.status === 404 || res.status === 405) {
        const v1Payload: Record<string, unknown> = {
          query: query.trim(),
          user_id: userId.trim(),
          top_k: topK,
          ...tuning,
          ...(cfg.agentId ? { agent_id: cfg.agentId } : {}),
          ...(cfg.orgId ? { org_id: cfg.orgId } : {}),
          ...(cfg.projectId ? { project_id: cfg.projectId } : {}),
        };
        res = await fetchJson(
          fetchImpl,
          `${cfg.baseUrl}/v1/memories/search/`,
          { method: "POST", headers: buildHeaders(cfg, true), body: JSON.stringify(v1Payload) },
          SEARCH_TIMEOUT_MS,
        );
      }
      if (!res.ok) return [];
      return applyScoreThreshold(extractRecords(res.data), cfg.scoreThreshold);
    }

    const payload: Record<string, unknown> = {
      query: query.trim(),
      user_id: userId.trim(),
      ...(cfg.agentId ? { agent_id: cfg.agentId } : {}),
      limit: topK,
    };
    const res = await fetchJson(
      fetchImpl,
      `${cfg.baseUrl}/search`,
      { method: "POST", headers: buildHeaders(cfg, true), body: JSON.stringify(payload) },
      SEARCH_TIMEOUT_MS,
    );
    if (!res.ok) return [];
    return applyScoreThreshold(extractRecords(res.data), cfg.scoreThreshold);
  } catch {
    return [];
  }
}

export async function addMem0Messages(
  userId: string,
  messages: Array<{ role: "user" | "assistant"; content: string }>,
  options: { metadata?: Record<string, unknown>; infer?: boolean; deps?: BotMem0Dependencies } = {},
): Promise<Mem0AddResult> {
  const deps = options.deps ?? {};
  const cfg = resolveMem0Config(deps);
  if (!cfg.active) {
    return { ok: false, addedCount: 0, updatedCount: 0, deletedCount: 0, ids: [], error: "Mem0 未启用" };
  }
  const cleanMessages = messages
    .filter((m) => m.content.trim().length > 0)
    .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 4000) }));
  if (cleanMessages.length === 0) {
    return { ok: true, addedCount: 0, updatedCount: 0, deletedCount: 0, ids: [] };
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const payload: Record<string, unknown> = {
    messages: cleanMessages,
    user_id: userId.trim(),
    ...(cfg.agentId ? { agent_id: cfg.agentId } : {}),
    ...(options.metadata && Object.keys(options.metadata).length > 0 ? { metadata: options.metadata } : {}),
    infer: options.infer ?? true,
    ...(cfg.mode === "cloud" && cfg.orgId ? { org_id: cfg.orgId } : {}),
    ...(cfg.mode === "cloud" && cfg.projectId ? { project_id: cfg.projectId } : {}),
  };
  const url = cfg.mode === "cloud" ? `${cfg.baseUrl}/v1/memories/` : `${cfg.baseUrl}/memories`;
  try {
    const res = await fetchJson(
      fetchImpl,
      url,
      { method: "POST", headers: buildHeaders(cfg, true), body: JSON.stringify(payload) },
      WRITE_TIMEOUT_MS,
    );
    if (!res.ok) {
      return {
        ok: false,
        addedCount: 0,
        updatedCount: 0,
        deletedCount: 0,
        ids: [],
        error: `HTTP ${res.status}: ${res.text.slice(0, 200)}`,
      };
    }
    const items = Array.isArray(res.data)
      ? res.data
      : res.data && typeof res.data === "object" && Array.isArray((res.data as Record<string, unknown>).results)
        ? ((res.data as Record<string, unknown>).results as unknown[])
        : null;
    if (!items) {
      return { ok: true, addedCount: 1, updatedCount: 0, deletedCount: 0, ids: [] };
    }
    let addedCount = 0;
    let updatedCount = 0;
    let deletedCount = 0;
    const ids: string[] = [];
    for (const entry of items) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      if (typeof obj.id === "string" && obj.id.trim()) ids.push(obj.id.trim());
      const ev = typeof obj.event === "string" ? obj.event.toUpperCase() : "ADD";
      if (ev === "UPDATE") updatedCount += 1;
      else if (ev === "DELETE") deletedCount += 1;
      else if (ev !== "NONE" && ev !== "NOOP") addedCount += 1;
    }
    return { ok: true, addedCount, updatedCount, deletedCount, ids };
  } catch (error) {
    return {
      ok: false,
      addedCount: 0,
      updatedCount: 0,
      deletedCount: 0,
      ids: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function updateMem0Memory(
  memoryId: string,
  content: string,
  options: { metadata?: Record<string, unknown>; deps?: BotMem0Dependencies } = {},
): Promise<boolean> {
  const deps = options.deps ?? {};
  const cfg = resolveMem0Config(deps);
  if (!cfg.active || !memoryId.trim() || !content.trim()) return false;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const cleanId = encodeURIComponent(stripMem0Prefix(memoryId));
  const url =
    cfg.mode === "cloud" ? `${cfg.baseUrl}/v1/memories/${cleanId}/` : `${cfg.baseUrl}/memories/${cleanId}`;
  const payload: Record<string, unknown> =
    cfg.mode === "cloud"
      ? { text: content.trim(), ...(options.metadata ? { metadata: options.metadata } : {}) }
      : { data: content.trim(), ...(options.metadata ? { metadata: options.metadata } : {}) };
  try {
    const res = await fetchJson(
      fetchImpl,
      url,
      { method: "PUT", headers: buildHeaders(cfg, true), body: JSON.stringify(payload) },
      WRITE_TIMEOUT_MS,
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function deleteMem0Memory(
  memoryId: string,
  deps: BotMem0Dependencies = {},
): Promise<boolean> {
  const cfg = resolveMem0Config(deps);
  if (!cfg.active || !memoryId.trim()) return false;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const cleanId = encodeURIComponent(stripMem0Prefix(memoryId));
  const url =
    cfg.mode === "cloud" ? `${cfg.baseUrl}/v1/memories/${cleanId}/` : `${cfg.baseUrl}/memories/${cleanId}`;
  try {
    const res = await fetchJson(
      fetchImpl,
      url,
      { method: "DELETE", headers: buildHeaders(cfg, false) },
      WRITE_TIMEOUT_MS,
    );
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}

export async function deleteAllMem0UserMemories(
  userId: string,
  deps: BotMem0Dependencies = {},
): Promise<boolean> {
  const cfg = resolveMem0Config(deps);
  if (!cfg.active || !userId.trim()) return false;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const qs = buildScopeQuery(cfg, userId.trim());
  const url = cfg.mode === "cloud" ? `${cfg.baseUrl}/v1/memories/?${qs}` : `${cfg.baseUrl}/memories?${qs}`;
  try {
    const res = await fetchJson(
      fetchImpl,
      url,
      { method: "DELETE", headers: buildHeaders(cfg, false) },
      WRITE_TIMEOUT_MS,
    );
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}
