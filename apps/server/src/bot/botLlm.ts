import type { ModelProviderConfig, ModelRef } from "@cca/protocol";
import { store } from "../store.js";
import type { BotModelOption, BotModelSelection } from "./botTypes.js";

export interface BotLlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ResolvedBotTarget {
  provider: ModelProviderConfig;
  modelId: string;
  label: string;
}

export interface BotStreamCallbacks {
  onDelta: (delta: string) => void;
  onReasoning?: (delta: string) => void;
}

export interface BotCompletionResult {
  content: string;
  reasoning: string;
}

export interface BotLlmDependencies {
  getProviders?: () => readonly ModelProviderConfig[];
  getDefaultModel?: () => ModelRef | undefined;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

const ENV_BOT_PROVIDER_ID = "bot-env";
const DEFAULT_AZURE_API_VERSION = "2024-10-21";
const MAX_ERROR_BODY_CHARS = 500;

function readEnvBotProvider(env: NodeJS.ProcessEnv = process.env): ModelProviderConfig | null {
  const baseUrl = env.BOT_API_BASE_URL?.trim();
  const modelId = env.BOT_MODEL?.trim();
  if (!baseUrl || !modelId) return null;
  const rawType = env.BOT_API_TYPE?.trim().toLowerCase();
  const type: ModelProviderConfig["type"] =
    rawType === "anthropic" ? "anthropic" : rawType === "azure" ? "azure" : "openai";
  const rawWire = env.BOT_WIRE_API?.trim().toLowerCase();
  const wireApi = rawWire === "responses" ? "responses" : "completions";
  return {
    id: ENV_BOT_PROVIDER_ID,
    name: env.BOT_PROVIDER_NAME?.trim() || "Bot 专用模型",
    type,
    baseUrl,
    apiKey: env.BOT_API_KEY?.trim() || undefined,
    wireApi,
    azureApiVersion: env.BOT_AZURE_API_VERSION?.trim() || undefined,
    models: [{ id: modelId, name: env.BOT_MODEL_NAME?.trim() || undefined }],
  };
}

function getAllProviders(deps: BotLlmDependencies = {}): ModelProviderConfig[] {
  const configured = deps.getProviders ? [...deps.getProviders()] : [...store.settings.providers];
  const envProvider = readEnvBotProvider(deps.env);
  const combined = envProvider ? [envProvider, ...configured] : configured;
  return combined.filter((provider) => {
    const base = provider.baseUrl?.trim();
    if (!base || !Array.isArray(provider.models) || provider.models.length === 0) return false;
    try {
      const parsed = new URL(base);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  });
}

export function listBotModels(deps: BotLlmDependencies = {}): BotModelOption[] {
  const options: BotModelOption[] = [];
  for (const provider of getAllProviders(deps)) {
    for (const model of provider.models) {
      const modelId = model.id?.trim();
      if (!modelId) continue;
      const displayName = model.name?.trim() || modelId;
      options.push({
        providerId: provider.id,
        providerName: provider.name,
        modelId,
        label: `${provider.name} / ${displayName}`,
      });
    }
  }
  return options;
}

function matchTarget(
  providers: readonly ModelProviderConfig[],
  selection: BotModelSelection | ModelRef | null | undefined,
): ResolvedBotTarget | null {
  if (!selection?.providerId || !selection?.modelId) return null;
  const provider = providers.find((item) => item.id === selection.providerId);
  if (!provider) return null;
  const model = provider.models.find((item) => item.id === selection.modelId);
  if (!model) return null;
  return {
    provider,
    modelId: model.id,
    label: `${provider.name} / ${model.name?.trim() || model.id}`,
  };
}

export function resolveBotTarget(
  preferred: BotModelSelection | null | undefined,
  saved: BotModelSelection | null | undefined,
  deps: BotLlmDependencies = {},
): ResolvedBotTarget | null {
  const providers = getAllProviders(deps);
  if (providers.length === 0) return null;

  const defaultModel = deps.getDefaultModel ? deps.getDefaultModel() : store.settings.defaultModel;
  return (
    matchTarget(providers, preferred) ??
    matchTarget(providers, saved) ??
    matchTarget(providers, defaultModel) ??
    matchTarget(providers, {
      providerId: providers[0]!.id,
      modelId: providers[0]!.models[0]!.id,
    })
  );
}

export function buildProviderEndpoint(provider: ModelProviderConfig, modelId: string): string {
  const url = new URL(provider.baseUrl.trim());
  const cleanPath = url.pathname.replace(/\/+$/, "");

  if (provider.type === "anthropic") {
    if (cleanPath.endsWith("/messages")) {
      url.pathname = cleanPath;
    } else if (cleanPath.endsWith("/v1")) {
      url.pathname = `${cleanPath}/messages`;
    } else {
      url.pathname = `${cleanPath}/v1/messages`;
    }
    return url.toString();
  }

  if (provider.type === "azure") {
    if (!cleanPath.includes("/chat/completions")) {
      url.pathname = `${cleanPath}/openai/deployments/${encodeURIComponent(modelId)}/chat/completions`;
    }
    if (!url.searchParams.has("api-version")) {
      url.searchParams.set("api-version", provider.azureApiVersion?.trim() || DEFAULT_AZURE_API_VERSION);
    }
    return url.toString();
  }

  if (provider.wireApi === "responses") {
    url.pathname = cleanPath.endsWith("/responses") ? cleanPath : `${cleanPath}/responses`;
    return url.toString();
  }

  url.pathname = cleanPath.endsWith("/chat/completions")
    ? cleanPath
    : `${cleanPath}/chat/completions`;
  return url.toString();
}

function sanitizeErrorText(raw: string, apiKey?: string): string {
  let clean = raw.replace(/\s+/g, " ").trim();
  if (apiKey) clean = clean.split(apiKey).join("[已隐藏]");
  return clean.slice(0, MAX_ERROR_BODY_CHARS);
}

function extractErrorMessage(body: string, status: number, apiKey?: string): string {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const err = parsed.error;
    if (err && typeof err === "object" && typeof (err as Record<string, unknown>).message === "string") {
      return `模型服务返回错误 (HTTP ${status}): ${sanitizeErrorText((err as Record<string, unknown>).message as string, apiKey)}`;
    }
    if (typeof err === "string") {
      return `模型服务返回错误 (HTTP ${status}): ${sanitizeErrorText(err, apiKey)}`;
    }
    if (typeof parsed.message === "string") {
      return `模型服务返回错误 (HTTP ${status}): ${sanitizeErrorText(parsed.message, apiKey)}`;
    }
  } catch {
    // Fall back to raw text
  }
  const detail = sanitizeErrorText(body, apiKey);
  return detail
    ? `模型服务返回错误 (HTTP ${status}): ${detail}`
    : `模型服务返回错误 (HTTP ${status})`;
}

async function consumeSseBlocks(
  stream: ReadableStream<Uint8Array>,
  onBlock: (eventName: string, data: string) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const flushBlock = (rawBlock: string) => {
    const trimmed = rawBlock.trim();
    if (!trimmed) return;
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of rawBlock.split("\n")) {
      const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (!normalized || normalized.startsWith(":")) continue;
      if (normalized.startsWith("event:")) {
        eventName = normalized.slice(6).trim() || "message";
      } else if (normalized.startsWith("data:")) {
        const value = normalized.slice(5);
        dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
      }
    }
    if (dataLines.length > 0) {
      onBlock(eventName, dataLines.join("\n"));
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let separatorIndex = buffer.indexOf("\n\n");
      while (separatorIndex !== -1) {
        const block = buffer.slice(0, separatorIndex);
        buffer = buffer.slice(separatorIndex + 2);
        flushBlock(block);
        separatorIndex = buffer.indexOf("\n\n");
      }
    }
    buffer += decoder.decode().replace(/\r\n/g, "\n");
    if (buffer.trim()) flushBlock(buffer);
  } finally {
    reader.releaseLock();
  }
}

function buildRequestSpec(
  target: ResolvedBotTarget,
  messages: readonly BotLlmMessage[],
  options: { stream: boolean; maxTokens?: number; temperature?: number },
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const { provider, modelId } = target;
  const url = buildProviderEndpoint(provider, modelId);
  const apiKey = provider.apiKey?.trim();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: options.stream ? "text/event-stream" : "application/json",
  };

  if (provider.type === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (apiKey) headers["x-api-key"] = apiKey;
    const systemText = messages
      .filter((msg) => msg.role === "system")
      .map((msg) => msg.content)
      .join("\n\n")
      .trim();
    const chatMessages = messages
      .filter((msg) => msg.role !== "system")
      .map((msg) => ({ role: msg.role, content: msg.content }));
    return {
      url,
      headers,
      body: {
        model: modelId,
        max_tokens: options.maxTokens ?? 4096,
        ...(systemText ? { system: systemText } : {}),
        messages: chatMessages,
        stream: options.stream,
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      },
    };
  }

  if (provider.type === "azure") {
    if (apiKey) headers["api-key"] = apiKey;
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  if (provider.type === "openai" && provider.wireApi === "responses") {
    const systemText = messages
      .filter((msg) => msg.role === "system")
      .map((msg) => msg.content)
      .join("\n\n")
      .trim();
    const input = messages
      .filter((msg) => msg.role !== "system")
      .map((msg) => ({ role: msg.role, content: msg.content }));
    return {
      url,
      headers,
      body: {
        model: modelId,
        ...(systemText ? { instructions: systemText } : {}),
        input,
        stream: options.stream,
        ...(options.maxTokens !== undefined ? { max_output_tokens: options.maxTokens } : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      },
    };
  }

  return {
    url,
    headers,
    body: {
      model: modelId,
      messages: messages.map((msg) => ({ role: msg.role, content: msg.content })),
      stream: options.stream,
      ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    },
  };
}

function extractNonStreamingResult(
  provider: ModelProviderConfig,
  payload: unknown,
): BotCompletionResult {
  if (!payload || typeof payload !== "object") return { content: "", reasoning: "" };
  const obj = payload as Record<string, unknown>;

  if (provider.type === "anthropic") {
    const blocks = Array.isArray(obj.content) ? obj.content : [];
    let content = "";
    let reasoning = "";
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      const item = block as Record<string, unknown>;
      if (item.type === "text" && typeof item.text === "string") content += item.text;
      else if (item.type === "thinking" && typeof item.thinking === "string") reasoning += item.thinking;
    }
    return { content, reasoning };
  }

  if (provider.type === "openai" && provider.wireApi === "responses") {
    if (typeof obj.output_text === "string") return { content: obj.output_text, reasoning: "" };
    const output = Array.isArray(obj.output) ? obj.output : [];
    let content = "";
    let reasoning = "";
    for (const item of output) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      if (entry.type === "message" && Array.isArray(entry.content)) {
        for (const part of entry.content) {
          if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
            content += (part as Record<string, unknown>).text as string;
          }
        }
      } else if (entry.type === "reasoning" && Array.isArray(entry.summary)) {
        for (const part of entry.summary) {
          if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
            reasoning += (part as Record<string, unknown>).text as string;
          }
        }
      }
    }
    return { content, reasoning };
  }

  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  const first = choices[0] && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>) : null;
  const message = first?.message && typeof first.message === "object" ? (first.message as Record<string, unknown>) : null;
  const content = typeof message?.content === "string" ? message.content : "";
  const reasoning =
    typeof message?.reasoning_content === "string"
      ? message.reasoning_content
      : typeof message?.reasoning === "string"
        ? message.reasoning
        : "";
  return { content, reasoning };
}

export async function streamBotCompletion(
  target: ResolvedBotTarget,
  messages: readonly BotLlmMessage[],
  callbacks: BotStreamCallbacks,
  options: { signal?: AbortSignal; maxTokens?: number; temperature?: number; fetchImpl?: typeof fetch } = {},
): Promise<BotCompletionResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const spec = buildRequestSpec(target, messages, {
    stream: true,
    maxTokens: options.maxTokens,
    temperature: options.temperature,
  });

  const response = await fetchImpl(spec.url, {
    method: "POST",
    headers: spec.headers,
    body: JSON.stringify(spec.body),
    signal: options.signal,
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    throw new Error(extractErrorMessage(errorBody, response.status, target.provider.apiKey));
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!response.body || contentType.includes("application/json")) {
    const json = await response.json().catch(() => null);
    const parsed = extractNonStreamingResult(target.provider, json);
    if (parsed.reasoning) callbacks.onReasoning?.(parsed.reasoning);
    if (parsed.content) callbacks.onDelta(parsed.content);
    return parsed;
  }

  let content = "";
  let reasoning = "";
  let streamError: string | null = null;

  const pushDelta = (text: string) => {
    if (!text) return;
    content += text;
    callbacks.onDelta(text);
  };

  const pushReasoning = (text: string) => {
    if (!text) return;
    reasoning += text;
    callbacks.onReasoning?.(text);
  };

  await consumeSseBlocks(response.body, (eventName, rawData) => {
    if (!rawData || rawData === "[DONE]") return;
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawData) as unknown;
      if (!parsed || typeof parsed !== "object") return;
      payload = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (target.provider.type === "anthropic") {
      const type = typeof payload.type === "string" ? payload.type : eventName;
      if (type === "error") {
        const err = payload.error as Record<string, unknown> | undefined;
        streamError = typeof err?.message === "string" ? err.message : "Anthropic 流式响应失败";
        return;
      }
      if (type === "content_block_delta" && payload.delta && typeof payload.delta === "object") {
        const delta = payload.delta as Record<string, unknown>;
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          pushDelta(delta.text);
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          pushReasoning(delta.thinking);
        }
      }
      return;
    }

    if (target.provider.type === "openai" && target.provider.wireApi === "responses") {
      const type = typeof payload.type === "string" ? payload.type : eventName;
      if (type === "response.output_text.delta" && typeof payload.delta === "string") {
        pushDelta(payload.delta);
      } else if (
        (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") &&
        typeof payload.delta === "string"
      ) {
        pushReasoning(payload.delta);
      } else if (type === "error" || type === "response.failed") {
        const err = payload.error as Record<string, unknown> | undefined;
        streamError = typeof err?.message === "string" ? err.message : "模型流式响应失败";
      }
      return;
    }

    // OpenAI / Azure Chat Completions SSE
    if (payload.error && typeof payload.error === "object") {
      const err = payload.error as Record<string, unknown>;
      streamError = typeof err.message === "string" ? err.message : "模型流式响应失败";
      return;
    }
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const first = choices[0] && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>) : null;
    const delta = first?.delta && typeof first.delta === "object" ? (first.delta as Record<string, unknown>) : null;
    if (!delta) return;

    if (typeof delta.reasoning_content === "string") pushReasoning(delta.reasoning_content);
    else if (typeof delta.reasoning === "string") pushReasoning(delta.reasoning);

    if (typeof delta.content === "string") {
      pushDelta(delta.content);
    } else if (Array.isArray(delta.content)) {
      for (const part of delta.content) {
        if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
          pushDelta((part as Record<string, unknown>).text as string);
        }
      }
    }
  });

  if (streamError) {
    throw new Error(sanitizeErrorText(streamError, target.provider.apiKey));
  }
  return { content, reasoning };
}

export async function completeBotText(
  target: ResolvedBotTarget,
  messages: readonly BotLlmMessage[],
  options: { signal?: AbortSignal; maxTokens?: number; temperature?: number; fetchImpl?: typeof fetch } = {},
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const spec = buildRequestSpec(target, messages, {
    stream: false,
    maxTokens: options.maxTokens ?? 1500,
    temperature: options.temperature ?? 0.2,
  });

  const response = await fetchImpl(spec.url, {
    method: "POST",
    headers: spec.headers,
    body: JSON.stringify(spec.body),
    signal: options.signal,
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    throw new Error(extractErrorMessage(errorBody, response.status, target.provider.apiKey));
  }

  const json = await response.json().catch(() => null);
  return extractNonStreamingResult(target.provider, json).content.trim();
}
