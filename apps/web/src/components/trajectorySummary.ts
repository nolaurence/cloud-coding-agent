import type { AgentRuntime, DshTrajectoryEvent } from "@cca/protocol";

const PTC_TOOL_NAME = "run_code";

const ENVELOPE_NOISE_KEYS = new Set([
  "id",
  "type",
  "status",
  "callId",
  "toolCallId",
  "itemId",
  "commandActions",
  "processId",
  "aggregatedOutput",
  "exitCode",
  "cwd",
  "durationMs",
  "result",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

function compactLine(value: string, maxLength = 200): string {
  const single = value.replace(/\s+/g, " ").trim();
  return single.length > maxLength ? `${single.slice(0, maxLength - 1)}…` : single;
}

function stripShellWrapper(command: string): string {
  const trimmed = command.trim();
  const match = /^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh)\s+-(?:l?c)\s+([\s\S]+)$/.exec(trimmed);
  if (!match) return trimmed;
  let inner = match[1]!.trim();
  if (
    (inner.startsWith("'") && inner.endsWith("'") && inner.length >= 2) ||
    (inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2)
  ) {
    inner = inner.slice(1, -1);
  }
  return inner.trim() || trimmed;
}

function formatPaths(paths: readonly string[]): string {
  const unique = [...new Set(paths.map((p) => p.trim()).filter(Boolean))];
  if (unique.length === 0) return "";
  if (unique.length <= 3) return unique.join(", ");
  return `${unique.slice(0, 2).join(", ")} 等 ${unique.length} 个文件`;
}

function extractPatchPaths(text: string): string[] {
  const paths: string[] = [];
  for (const match of text.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) {
    if (match[1]) paths.push(match[1].trim());
  }
  return paths;
}

function isCodexItemEnvelope(record: Record<string, unknown>): boolean {
  if (typeof record.id === "string" && typeof record.type === "string") return true;
  if (typeof record.id === "string" && /^(?:call_|item_|fc_)/.test(record.id)) return true;
  return false;
}

function extractReadableSummary(record: Record<string, unknown>): string | null {
  const nestedArgs =
    typeof record.arguments === "string"
      ? parseJsonObject(record.arguments)
      : asRecord(record.arguments);
  const merged: Record<string, unknown> = nestedArgs ? { ...record, ...nestedArgs } : record;

  // 1. Shell / Command
  const rawCommand = merged.command ?? merged.cmd;
  if (typeof rawCommand === "string" && rawCommand.trim()) {
    return compactLine(stripShellWrapper(rawCommand));
  }
  if (Array.isArray(rawCommand)) {
    const joined = rawCommand
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .join(" ");
    if (joined) return compactLine(stripShellWrapper(joined));
  }

  // 2. File changes array (Codex fileChange item)
  if (Array.isArray(merged.changes)) {
    const paths = merged.changes
      .map((entry) => asRecord(entry)?.path)
      .filter((path): path is string => typeof path === "string" && path.trim().length > 0);
    const formatted = formatPaths(paths);
    if (formatted) return compactLine(formatted);
  }

  // 3. Patch text
  for (const key of ["patch", "input"]) {
    const value = merged[key];
    if (typeof value === "string" && value.includes("*** ")) {
      const formatted = formatPaths(extractPatchPaths(value));
      if (formatted) return compactLine(formatted);
    }
  }

  // 4. Direct file / directory path
  let directPath: string | null = null;
  for (const key of [
    "path",
    "filePath",
    "file_path",
    "filename",
    "file",
    "target_file",
    "targetPath",
    "notebook_path",
    "directory",
    "dir",
  ]) {
    const value = merged[key];
    if (typeof value === "string" && value.trim()) {
      directPath = value.trim();
      break;
    }
  }

  // 5. Query / Pattern / URL
  let searchTarget: string | null = null;
  for (const key of ["query", "pattern", "search_query", "url", "uri"]) {
    const value = merged[key];
    if (typeof value === "string" && value.trim()) {
      searchTarget = value.trim();
      break;
    }
  }

  const mcpPrefix =
    typeof record.server === "string" && typeof record.tool === "string" && record.server && record.tool
      ? `${record.server}/${record.tool}`
      : null;

  if (searchTarget && directPath) {
    return compactLine(`${mcpPrefix ? `${mcpPrefix} · ` : ""}${searchTarget} · ${directPath}`);
  }
  if (directPath) {
    return compactLine(mcpPrefix ? `${mcpPrefix} · ${directPath}` : directPath);
  }
  if (searchTarget) {
    return compactLine(mcpPrefix ? `${mcpPrefix} · ${searchTarget}` : searchTarget);
  }

  // 6. Plan / Todo list
  const planItems = merged.plan ?? merged.todos;
  if (Array.isArray(planItems)) {
    const explanation = typeof merged.explanation === "string" ? merged.explanation.trim() : "";
    if (explanation) return compactLine(explanation);
    const steps = planItems
      .map((entry) => asRecord(entry))
      .filter((entry): entry is Record<string, unknown> => entry !== null);
    const active = steps.find((step) => step.status === "in_progress") ?? steps[0];
    const activeText =
      typeof active?.step === "string"
        ? active.step
        : typeof active?.content === "string"
          ? active.content
          : typeof active?.text === "string"
            ? active.text
            : "";
    if (steps.length === 0) return "已清空计划";
    return compactLine(
      activeText ? `${steps.length} 项计划 · ${activeText}` : `更新计划（${steps.length} 项）`,
    );
  }

  // 7. Generic descriptive fields
  for (const key of ["summary", "description", "explanation", "reason", "title", "prompt", "message"]) {
    const value = merged[key];
    if (typeof value === "string" && value.trim()) {
      return compactLine(mcpPrefix ? `${mcpPrefix} · ${value}` : value);
    }
  }

  if (mcpPrefix) {
    const extra = Object.entries(nestedArgs ?? {})
      .filter(([, value]) => typeof value === "string" || typeof value === "number" || typeof value === "boolean")
      .slice(0, 2)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(", ");
    return compactLine(extra ? `${mcpPrefix} · ${extra}` : mcpPrefix);
  }

  // 8. Clean key=value fallback without raw envelope noise
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(merged)) {
    if (ENVELOPE_NOISE_KEYS.has(key) || key === "arguments") continue;
    if (typeof value === "string" && value.trim()) {
      pairs.push(`${key}=${compactLine(value, 60)}`);
    } else if (typeof value === "number" || typeof value === "boolean") {
      pairs.push(`${key}=${String(value)}`);
    }
    if (pairs.length >= 3) break;
  }
  if (pairs.length > 0) return compactLine(pairs.join(" · "));

  return "";
}

/**
 * 为轨迹表格提取可读的工具调用摘要，避免 Codex 轨迹行直接暴露 `{"id":"call_00_...` 原始 JSON。
 */
export function summarizeTrajectoryToolArgs(
  toolName: string,
  rawArgs: string,
  runtime?: AgentRuntime,
): string {
  if (toolName === PTC_TOOL_NAME) return rawArgs;
  const parsed = parseJsonObject(rawArgs);
  if (!parsed) return rawArgs;
  if (runtime !== "codex" && !isCodexItemEnvelope(parsed)) {
    return rawArgs;
  }
  return extractReadableSummary(parsed) ?? "";
}

/**
 * 清理 Codex `tool/result` 中作为兜底序列化的原始 item JSON（例如 `fileChange` 的结果信封）。
 */
export function summarizeTrajectoryToolResultText(text: string): string {
  const parsed = parseJsonObject(text);
  if (!parsed || !isCodexItemEnvelope(parsed)) return text;
  for (const key of ["aggregatedOutput", "stdout", "output", "message"]) {
    const value = parsed[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  if (Array.isArray(parsed.changes)) {
    const paths = parsed.changes
      .map((entry) => asRecord(entry)?.path)
      .filter((path): path is string => typeof path === "string" && path.trim().length > 0);
    const formatted = formatPaths(paths);
    if (formatted) return `已更新 ${formatted}`;
  }
  if (typeof parsed.status === "string") {
    if (parsed.status === "completed") return "已完成";
    if (parsed.status === "failed") return "执行失败";
    if (parsed.status === "declined") return "已拒绝";
  }
  return extractReadableSummary(parsed) || text;
}

export function normalizeTrajectoryEvents(
  events: readonly DshTrajectoryEvent[],
  runtime?: AgentRuntime,
): DshTrajectoryEvent[] {
  return events.map((event) => {
    if (event.type === "tool/call") {
      const data = asRecord(event.data);
      if (!data || typeof data.arguments !== "string") return event;
      const toolName = typeof data.name === "string" ? data.name : "";
      const summarized = summarizeTrajectoryToolArgs(toolName, data.arguments, runtime);
      if (summarized === data.arguments) return event;
      return { ...event, data: { ...data, arguments: summarized } };
    }
    if (event.type === "tool/result") {
      const data = asRecord(event.data);
      const message = asRecord(data?.message);
      const content = message?.content;
      if (!data || !message || !Array.isArray(content)) return event;
      let changed = false;
      const nextContent = content.map((block) => {
        const record = asRecord(block);
        if (record?.type !== "text" || typeof record.text !== "string") return block;
        const nextText = summarizeTrajectoryToolResultText(record.text);
        if (nextText === record.text) return block;
        changed = true;
        return { ...record, text: nextText };
      });
      if (!changed) return event;
      return { ...event, data: { ...data, message: { ...message, content: nextContent } } };
    }
    return event;
  });
}
