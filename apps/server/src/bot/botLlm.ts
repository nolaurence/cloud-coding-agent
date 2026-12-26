import type { ModelProviderConfig, ModelRef } from "@cca/protocol";
import { store } from "../store.js";
import type { BotModelOption, BotModelSelection } from "./botTypes.js";

export interface BotToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface BotToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface BotAnthropicThinkingBlock {
  type: "thinking";
  thinking: string;
  signature: string;
}

export type BotLlmMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string;
      reasoning?: string;
      reasoningItems?: Array<Record<string, unknown>>;
      thinkingBlocks?: BotAnthropicThinkingBlock[];
      toolCalls?: BotToolCall[];
    }
  | { role: "tool"; toolCallId: string; name: string; content: string };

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
  reasoningItems?: Array<Record<string, unknown>>;
  thinkingBlocks?: BotAnthropicThinkingBlock[];
  toolCalls: BotToolCall[];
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
      url.searchParams.set(
        "api-version",
        provider.azureApiVersion?.trim() || DEFAULT_AZURE_API_VERSION,
      );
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

function safeJsonParseObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function buildRequestSpec(
  target: ResolvedBotTarget,
  messages: readonly BotLlmMessage[],
  options: {
    stream: boolean;
    maxTokens?: number;
    temperature?: number;
    tools?: readonly BotToolDefinition[];
  },
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const { provider, modelId } = target;
  const url = buildProviderEndpoint(provider, modelId);
  const apiKey = provider.apiKey?.trim();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: options.stream ? "text/event-stream" : "application/json",
  };
  const tools = options.tools?.length ? options.tools : undefined;

  if (provider.type === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (apiKey) headers["x-api-key"] = apiKey;
    const systemText = messages
      .filter((msg): msg is Extract<BotLlmMessage, { role: "system" }> => msg.role === "system")
      .map((msg) => msg.content)
      .join("\n\n")
      .trim();

    const anthropicMessages: Array<{ role: "user" | "assistant"; content: unknown }> = [];
    for (const msg of messages) {
      if (msg.role === "system") continue;
      if (msg.role === "user") {
        anthropicMessages.push({ role: "user", content: msg.content });
      } else if (msg.role === "assistant") {
        if (msg.toolCalls?.length) {
          const blocks: unknown[] = [];
          for (const tb of msg.thinkingBlocks ?? []) {
            if (tb.thinking && tb.signature) {
              blocks.push({ type: "thinking", thinking: tb.thinking, signature: tb.signature });
            }
          }
          if (msg.content) blocks.push({ type: "text", text: msg.content });
          for (const call of msg.toolCalls) {
            blocks.push({
              type: "tool_use",
              id: call.id,
              name: call.name,
              input: safeJsonParseObject(call.arguments),
            });
          }
          anthropicMessages.push({ role: "assistant", content: blocks });
        } else {
          anthropicMessages.push({ role: "assistant", content: msg.content });
        }
      } else if (msg.role === "tool") {
        const resultBlock = {
          type: "tool_result",
          tool_use_id: msg.toolCallId,
          content: msg.content,
        };
        const prev = anthropicMessages.at(-1);
        if (prev && prev.role === "user" && Array.isArray(prev.content)) {
          prev.content.push(resultBlock);
        } else {
          anthropicMessages.push({ role: "user", content: [resultBlock] });
        }
      }
    }

    return {
      url,
      headers,
      body: {
        model: modelId,
        max_tokens: options.maxTokens ?? 4096,
        ...(systemText ? { system: systemText } : {}),
        messages: anthropicMessages,
        ...(tools
          ? {
              tools: tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                input_schema: tool.parameters,
              })),
            }
          : {}),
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
      .filter((msg): msg is Extract<BotLlmMessage, { role: "system" }> => msg.role === "system")
      .map((msg) => msg.content)
      .join("\n\n")
      .trim();

    const input: unknown[] = [];
    for (const msg of messages) {
      if (msg.role === "system") continue;
      if (msg.role === "user") {
        input.push({ role: "user", content: msg.content });
      } else if (msg.role === "assistant") {
        if (msg.reasoningItems && msg.reasoningItems.length > 0) {
          let filledMissingContent = false;
          for (const rawItem of msg.reasoningItems) {
            const itemCopy: Record<string, unknown> = { ...rawItem, type: "reasoning" };
            const hasContent = Array.isArray(itemCopy.content) && itemCopy.content.length > 0;
            const hasEncrypted = typeof itemCopy.encrypted_content === "string" && itemCopy.encrypted_content.trim().length > 0;
            if (!hasContent && !hasEncrypted && !filledMissingContent && msg.reasoning) {
              itemCopy.content = [{ type: "reasoning_text", text: msg.reasoning }];
              filledMissingContent = true;
            }
            input.push(itemCopy);
          }
        } else if (msg.toolCalls?.length && msg.reasoning) {
          input.push({
            type: "reasoning",
            summary: [],
            content: [{ type: "reasoning_text", text: msg.reasoning }],
          });
        }
        if (msg.content) input.push({ role: "assistant", content: msg.content });
        for (const call of msg.toolCalls ?? []) {
          input.push({
            type: "function_call",
            call_id: call.id,
            name: call.name,
            arguments: call.arguments,
          });
        }
      } else if (msg.role === "tool") {
        input.push({
          type: "function_call_output",
          call_id: msg.toolCallId,
          output: msg.content,
        });
      }
    }

    return {
      url,
      headers,
      body: {
        model: modelId,
        ...(systemText ? { instructions: systemText } : {}),
        input,
        ...(tools
          ? {
              tools: tools.map((tool) => ({
                type: "function",
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
              })),
            }
          : {}),
        stream: options.stream,
        ...(options.maxTokens !== undefined ? { max_output_tokens: options.maxTokens } : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      },
    };
  }

  // OpenAI / Azure Chat Completions
  const chatMessages = messages.map((msg) => {
    if (msg.role === "tool") {
      return {
        role: "tool",
        tool_call_id: msg.toolCallId,
        content: msg.content,
      };
    }
    if (msg.role === "assistant" && msg.toolCalls?.length) {
      return {
        role: "assistant",
        content: msg.content || null,
        ...(msg.reasoning ? { reasoning_content: msg.reasoning } : {}),
        tool_calls: msg.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: {
            name: call.name,
            arguments: call.arguments,
          },
        })),
      };
    }
    return { role: msg.role, content: msg.content };
  });

  return {
    url,
    headers,
    body: {
      model: modelId,
      messages: chatMessages,
      ...(tools
        ? {
            tools: tools.map((tool) => ({
              type: "function",
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
              },
            })),
          }
        : {}),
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
  if (!payload || typeof payload !== "object") {
    return { content: "", reasoning: "", toolCalls: [] };
  }
  const obj = payload as Record<string, unknown>;

  if (provider.type === "anthropic") {
    const blocks = Array.isArray(obj.content) ? obj.content : [];
    let content = "";
    let reasoning = "";
    const thinkingBlocks: BotAnthropicThinkingBlock[] = [];
    const toolCalls: BotToolCall[] = [];
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      const item = block as Record<string, unknown>;
      if (item.type === "text" && typeof item.text === "string") content += item.text;
      else if (item.type === "thinking" && typeof item.thinking === "string") {
        reasoning += item.thinking;
        if (item.thinking && typeof item.signature === "string" && item.signature) {
          thinkingBlocks.push({
            type: "thinking",
            thinking: item.thinking,
            signature: item.signature,
          });
        }
      } else if (item.type === "tool_use" && typeof item.id === "string" && typeof item.name === "string") {
        toolCalls.push({
          id: item.id,
          name: item.name,
          arguments: JSON.stringify(item.input ?? {}),
        });
      }
    }
    return {
      content,
      reasoning,
      ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
      toolCalls,
    };
  }

  if (provider.type === "openai" && provider.wireApi === "responses") {
    let content = typeof obj.output_text === "string" ? obj.output_text : "";
    let reasoning = "";
    const reasoningItems: Array<Record<string, unknown>> = [];
    const toolCalls: BotToolCall[] = [];
    const output = Array.isArray(obj.output) ? obj.output : [];
    for (const item of output) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      if (entry.type === "message" && !content && Array.isArray(entry.content)) {
        for (const part of entry.content) {
          if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
            content += (part as Record<string, unknown>).text as string;
          }
        }
      } else if (entry.type === "reasoning") {
        reasoningItems.push({ ...entry, type: "reasoning" });
        let itemText = "";
        if (Array.isArray(entry.content)) {
          for (const part of entry.content) {
            if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
              itemText += (part as Record<string, unknown>).text as string;
            }
          }
        }
        if (!itemText && Array.isArray(entry.summary)) {
          for (const part of entry.summary) {
            if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
              itemText += (part as Record<string, unknown>).text as string;
            }
          }
        }
        reasoning += itemText;
      } else if (entry.type === "function_call" && typeof entry.name === "string") {
        toolCalls.push({
          id: typeof entry.call_id === "string" ? entry.call_id : `call_${toolCalls.length}`,
          name: entry.name,
          arguments: typeof entry.arguments === "string" ? entry.arguments : "{}",
        });
      }
    }
    return {
      content,
      reasoning,
      ...(reasoningItems.length > 0 ? { reasoningItems } : {}),
      toolCalls,
    };
  }

  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  const first = choices[0] && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>) : null;
  const message = first?.message && typeof first.message === "object" ? (first.message as Record<string, unknown>) : null;
  const content = typeof message?.content === "string" ? message.content : "";
  const reasoning =
    typeof message?.reasoning_content === "string"
      ? message.reasoning_content
      : typeof message?.reasoning_text === "string"
        ? message.reasoning_text
        : typeof message?.reasoning === "string"
          ? message.reasoning
          : "";
  const rawCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  const toolCalls: BotToolCall[] = [];
  for (const raw of rawCalls) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const fn = item.function && typeof item.function === "object" ? (item.function as Record<string, unknown>) : null;
    if (typeof fn?.name === "string") {
      toolCalls.push({
        id: typeof item.id === "string" ? item.id : `call_${toolCalls.length}`,
        name: fn.name,
        arguments: typeof fn.arguments === "string" ? fn.arguments : "{}",
      });
    }
  }
  return { content, reasoning, toolCalls };
}

export async function streamBotCompletion(
  target: ResolvedBotTarget,
  messages: readonly BotLlmMessage[],
  callbacks: BotStreamCallbacks,
  options: {
    signal?: AbortSignal;
    maxTokens?: number;
    temperature?: number;
    tools?: readonly BotToolDefinition[];
    fetchImpl?: typeof fetch;
  } = {},
): Promise<BotCompletionResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const spec = buildRequestSpec(target, messages, {
    stream: true,
    maxTokens: options.maxTokens,
    temperature: options.temperature,
    tools: options.tools,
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

  // Tool call accumulators across protocols
  const chatCalls = new Map<number, BotToolCall>();
  const anthropicCalls = new Map<number, BotToolCall>();
  const anthropicThinking = new Map<number, { thinking: string; signature: string }>();
  const responsesCalls = new Map<string, BotToolCall>();
  const responsesReasoningItems: Array<Record<string, unknown>> = [];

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
      if (type === "content_block_start" && payload.content_block && typeof payload.content_block === "object") {
        const idx = typeof payload.index === "number" ? payload.index : anthropicCalls.size;
        const block = payload.content_block as Record<string, unknown>;
        if (block.type === "tool_use" && typeof block.name === "string") {
          anthropicCalls.set(idx, {
            id: typeof block.id === "string" ? block.id : `toolu_${idx}`,
            name: block.name,
            arguments: "",
          });
        } else if (block.type === "thinking") {
          const acc = anthropicThinking.get(idx) ?? { thinking: "", signature: "" };
          if (typeof block.thinking === "string" && block.thinking) {
            acc.thinking += block.thinking;
            pushReasoning(block.thinking);
          }
          if (typeof block.signature === "string" && block.signature) {
            acc.signature += block.signature;
          }
          anthropicThinking.set(idx, acc);
        }
        return;
      }
      if (type === "content_block_delta" && payload.delta && typeof payload.delta === "object") {
        const delta = payload.delta as Record<string, unknown>;
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          pushDelta(delta.text);
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          const idx = typeof payload.index === "number" ? payload.index : 0;
          const acc = anthropicThinking.get(idx) ?? { thinking: "", signature: "" };
          acc.thinking += delta.thinking;
          anthropicThinking.set(idx, acc);
          pushReasoning(delta.thinking);
        } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
          const idx = typeof payload.index === "number" ? payload.index : 0;
          const acc = anthropicThinking.get(idx) ?? { thinking: "", signature: "" };
          acc.signature += delta.signature;
          anthropicThinking.set(idx, acc);
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const idx = typeof payload.index === "number" ? payload.index : 0;
          const existing = anthropicCalls.get(idx);
          if (existing) existing.arguments += delta.partial_json;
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
      } else if (type === "response.output_item.added" && payload.item && typeof payload.item === "object") {
        const item = payload.item as Record<string, unknown>;
        if (item.type === "function_call" && typeof item.name === "string") {
          const itemKey = typeof item.id === "string" ? item.id : typeof item.call_id === "string" ? item.call_id : `fc_${responsesCalls.size}`;
          responsesCalls.set(itemKey, {
            id: typeof item.call_id === "string" ? item.call_id : itemKey,
            name: item.name,
            arguments: typeof item.arguments === "string" ? item.arguments : "",
          });
        }
      } else if (type === "response.function_call_arguments.delta" && typeof payload.delta === "string") {
        const itemKey = typeof payload.item_id === "string" ? payload.item_id : [...responsesCalls.keys()].at(-1) ?? "";
        const existing = responsesCalls.get(itemKey);
        if (existing) existing.arguments += payload.delta;
      } else if (type === "response.function_call_arguments.done" && typeof payload.arguments === "string") {
        const itemKey = typeof payload.item_id === "string" ? payload.item_id : [...responsesCalls.keys()].at(-1) ?? "";
        const existing = responsesCalls.get(itemKey);
        if (existing) existing.arguments = payload.arguments;
      } else if (type === "response.output_item.done" && payload.item && typeof payload.item === "object") {
        const item = payload.item as Record<string, unknown>;
        if (item.type === "reasoning") {
          responsesReasoningItems.push({ ...item, type: "reasoning" });
          if (!reasoning) {
            let fallbackText = "";
            if (Array.isArray(item.content)) {
              for (const part of item.content) {
                if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
                  fallbackText += (part as Record<string, unknown>).text as string;
                }
              }
            }
            if (!fallbackText && Array.isArray(item.summary)) {
              for (const part of item.summary) {
                if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
                  fallbackText += (part as Record<string, unknown>).text as string;
                }
              }
            }
            if (fallbackText) pushReasoning(fallbackText);
          }
        } else if (item.type === "function_call" && typeof item.name === "string") {
          const itemKey = typeof item.id === "string" ? item.id : typeof item.call_id === "string" ? item.call_id : `fc_${responsesCalls.size}`;
          const existing = responsesCalls.get(itemKey) ?? {
            id: typeof item.call_id === "string" ? item.call_id : itemKey,
            name: item.name,
            arguments: "",
          };
          if (!existing.arguments && typeof item.arguments === "string") {
            existing.arguments = item.arguments;
          }
          responsesCalls.set(itemKey, existing);
        }
      } else if (type === "error" || type === "response.failed") {
        const respErr = (payload.response as Record<string, unknown> | undefined)?.error as
          | Record<string, unknown>
          | undefined;
        const err = payload.error as Record<string, unknown> | undefined;
        streamError =
          (typeof respErr?.message === "string" && respErr.message) ||
          (typeof err?.message === "string" && err.message) ||
          (typeof payload.message === "string" && payload.message) ||
          "模型流式响应失败";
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
    else if (typeof delta.reasoning_text === "string") pushReasoning(delta.reasoning_text);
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

    if (Array.isArray(delta.tool_calls)) {
      for (const rawCall of delta.tool_calls) {
        if (!rawCall || typeof rawCall !== "object") continue;
        const entry = rawCall as Record<string, unknown>;
        const idx = typeof entry.index === "number" ? entry.index : chatCalls.size;
        const current = chatCalls.get(idx) ?? {
          id: typeof entry.id === "string" && entry.id ? entry.id : `call_${idx}`,
          name: "",
          arguments: "",
        };
        if (typeof entry.id === "string" && entry.id) current.id = entry.id;
        const fn = entry.function && typeof entry.function === "object" ? (entry.function as Record<string, unknown>) : null;
        if (typeof fn?.name === "string" && fn.name) current.name += fn.name;
        if (typeof fn?.arguments === "string" && fn.arguments) current.arguments += fn.arguments;
        chatCalls.set(idx, current);
      }
    }
  });

  if (streamError) {
    throw new Error(sanitizeErrorText(streamError, target.provider.apiKey));
  }

  const collectedCalls =
    target.provider.type === "anthropic"
      ? [...anthropicCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c)
      : target.provider.type === "openai" && target.provider.wireApi === "responses"
        ? [...responsesCalls.values()]
        : [...chatCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);

  const thinkingBlocks: BotAnthropicThinkingBlock[] = [...anthropicThinking.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, acc]) => Boolean(acc.thinking && acc.signature))
    .map(([, acc]) => ({ type: "thinking", thinking: acc.thinking, signature: acc.signature }));

  return {
    content,
    reasoning,
    ...(responsesReasoningItems.length > 0 ? { reasoningItems: responsesReasoningItems } : {}),
    ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
    toolCalls: collectedCalls.filter((call) => call.name.trim().length > 0),
  };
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
