import os from "node:os";
import path from "node:path";
import { COPILOT_HOME } from "./env.js";

/**
 * 共享工具链/包管理器缓存目录（默认落到系统临时目录，避免在每个会话 home 或工作区里重复堆积 .cargo/.rustup/.npm）。
 */
export function sharedToolCacheRoot(source: NodeJS.ProcessEnv = process.env): string {
  const configured = source.CCA_TOOL_CACHE_DIR?.trim();
  return configured ? path.resolve(configured) : path.join(os.tmpdir(), "cca-tool-cache");
}

export function sharedToolCacheEnv(
  source: NodeJS.ProcessEnv = process.env,
  cacheRoot = sharedToolCacheRoot(source),
): Record<string, string> {
  const defaults: Record<string, string> = {
    XDG_CACHE_HOME: path.join(cacheRoot, "xdg"),
    NPM_CONFIG_CACHE: path.join(cacheRoot, "npm"),
    PIP_CACHE_DIR: path.join(cacheRoot, "pip"),
    CARGO_HOME: path.join(cacheRoot, "cargo"),
    RUSTUP_HOME: path.join(cacheRoot, "rustup"),
    GOMODCACHE: path.join(cacheRoot, "gomod"),
    GOCACHE: path.join(cacheRoot, "gocache"),
  };
  const resolved: Record<string, string> = {};
  for (const [key, fallback] of Object.entries(defaults)) {
    const current = source[key]?.trim();
    resolved[key] = current || fallback;
  }
  return resolved;
}

const SYSTEM_KEYS = [
  "PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC",
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMP", "TEMP", "TMPDIR",
  "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "COLORTERM", "SSH_AUTH_SOCK",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
] as const;

// Only Copilot runtime configuration may cross the server/runtime process boundary.
// Credentials for providers, Git hosts, databases and the CCA service are intentionally excluded.
const COPILOT_PREFIXES = ["COPILOT_", "GH_COPILOT_"] as const;

const COPILOT_AUTH_KEYS = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"] as const;
const BLOCKED_KEYS = new Set([
  "COPILOT_SDK_AUTH_TOKEN", // supplied explicitly by the SDK when configured, never inherited
  "ADMIN_USERNAME", "ADMIN_PASSWORD", "DATABASE_URL", "CCA_DATA_DIR", "WORKSPACE_ROOT",
]);

export function sanitizedCopilotRuntimeEnv(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const target: NodeJS.ProcessEnv = {};
  for (const key of SYSTEM_KEYS) if (source[key] !== undefined) target[key] = source[key];
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && COPILOT_PREFIXES.some((prefix) => key.startsWith(prefix)) && !BLOCKED_KEYS.has(key)) target[key] = value;
  }
  const githubToken = COPILOT_AUTH_KEYS.map((key) => source[key]?.trim()).find(Boolean);
  if (githubToken) target.COPILOT_GITHUB_TOKEN = githubToken;
  if (source.GH_HOST?.trim()) target.GH_HOST = source.GH_HOST.trim();
  target.COPILOT_HOME = COPILOT_HOME;
  return target;
}

export function clearBootstrapCredentials(environment: NodeJS.ProcessEnv = process.env): void {
  delete environment.ADMIN_USERNAME;
  delete environment.ADMIN_PASSWORD;
}

/**
 * DeepSeek Harness 运行时（dsh --profile sdk）的子进程环境：
 * 系统键白名单 + DSH_HOME + 本次 spawn 注入的模型凭据（apiKeyEnv 引用的变量）。
 * 其余变量（数据库、服务凭据、工作区配置）一律不跨进程边界。
 */
export function sanitizedDshRuntimeEnv(
  dshHome: string,
  credentials: Record<string, string>,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const target: NodeJS.ProcessEnv = {};
  for (const key of SYSTEM_KEYS) if (source[key] !== undefined) target[key] = source[key];
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && (key.startsWith("DSH_") || key.startsWith("CCA_DSH_")) && !BLOCKED_KEYS.has(key)) {
      target[key] = value;
    }
  }
  target.DSH_HOME = dshHome;
  // 与 Codex 会话一致：运行时的 HOME 指向会话私有目录，避免 agent 通过文件工具读到服务端用户主目录。
  target.HOME = dshHome;
  target.USERPROFILE = dshHome;
  // 把 Rust/Node/Python/Go 等包管理器与工具链缓存重定向到共享临时目录，防止单个会话目录膨胀数 GiB。
  for (const [key, value] of Object.entries(sharedToolCacheEnv(source))) {
    target[key] = value;
  }
  for (const [key, value] of Object.entries(credentials)) target[key] = value;
  return target;
}
