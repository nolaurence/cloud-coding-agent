import { useEffect, useState, type FormEvent } from "react";
import {
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  GitBranch,
  Github,
  Loader2,
  RefreshCw,
  Unlink,
} from "lucide-react";
import type { GitBinding, GitProvider } from "@cca/protocol";
import { request } from "../../lib/client";
import { cn } from "../../lib/utils";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import {
  SettingsBadge,
  SettingsNotice,
  SettingsRow,
  SettingsSection,
  SettingsStatusMark,
} from "./settingsPrimitives";

const providers: { id: GitProvider; name: string; description: string }[] = [
  { id: "github", name: "GitHub", description: "Personal Access Token" },
  { id: "gitee", name: "Gitee", description: "私人令牌" },
];

const emptyTokens: Record<GitProvider, string> = { github: "", gitee: "" };
const hiddenTokens: Record<GitProvider, boolean> = { github: false, gitee: false };

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}

export function GitBindingsSettings() {
  const [bindings, setBindings] = useState<GitBinding[]>([]);
  const [tokens, setTokens] = useState<Record<GitProvider, string>>(emptyTokens);
  const [revealed, setRevealed] = useState<Record<GitProvider, boolean>>(hiddenTokens);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<GitProvider | null>(null);
  const [error, setError] = useState("");
  const [unbinding, setUnbinding] = useState<{ provider: GitProvider; name: string } | null>(null);

  const load = async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      setBindings(await request<GitBinding[]>({ type: "git.bindings" }));
      if (manual) setError("");
    } catch (reason) {
      setError(errorMessage(reason, "无法读取代码托管账号"));
    } finally {
      setLoading(false);
      if (manual) setRefreshing(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const bind = async (provider: GitProvider) => {
    setBusy(provider);
    setError("");
    try {
      await request({ type: "git.bind", provider, token: tokens[provider] });
      setTokens((value) => ({ ...value, [provider]: "" }));
      setRevealed((value) => ({ ...value, [provider]: false }));
      await load();
    } catch (reason) {
      setError(errorMessage(reason, "绑定失败"));
    } finally {
      setBusy(null);
    }
  };

  const submit = (event: FormEvent, provider: GitProvider) => {
    event.preventDefault();
    if (tokens[provider].trim() && busy === null) void bind(provider);
  };

  const unbind = async (provider: GitProvider) => {
    setBusy(provider);
    setError("");
    try {
      await request({ type: "git.unbind", provider });
      await load();
    } catch (reason) {
      setError(errorMessage(reason, "解除绑定失败"));
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <SettingsSection
        id="settings-git-bindings"
        titleId="git-bindings-title"
        title="代码托管账户"
        description="绑定后，Agent 可按任务访问已授权仓库并执行 clone、pull、push。令牌由服务端加密保存。"
        headerAction={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="刷新代码托管账户状态"
            title="刷新状态"
            disabled={loading || refreshing || busy !== null}
            className="text-muted-foreground hover:text-foreground"
            onClick={() => void load(true)}
          >
            <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
          </Button>
        }
      >
        {error ? (
          <div className="px-3 py-2.5 sm:px-4">
            <SettingsNotice tone="error">{error}</SettingsNotice>
          </div>
        ) : null}

        {loading ? (
          <div aria-label="正在读取代码托管账户">
            {providers.map((provider, index) => (
              <div
                key={provider.id}
                className={cn(
                  "flex items-center justify-between gap-4 px-3 py-3.5 sm:px-4",
                  index > 0 && "border-t border-border/60 dark:border-border/50",
                )}
              >
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <div className="size-8 shrink-0 animate-pulse rounded-lg bg-muted" />
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="h-4 w-28 animate-pulse rounded bg-muted" />
                    <div className="h-3 w-48 animate-pulse rounded bg-muted/70" />
                  </div>
                </div>
                <div className="h-7 w-20 shrink-0 animate-pulse rounded-md bg-muted" />
              </div>
            ))}
          </div>
        ) : (
          providers.map((provider) => {
            const binding = bindings.find((item) => item.provider === provider.id);
            const titleId = `git-provider-${provider.id}`;
            return (
              <SettingsRow
                key={provider.id}
                titleId={titleId}
                hoverable
                leading={
                  <SettingsStatusMark
                    dot={binding ? "success" : "muted"}
                    icon={
                      provider.id === "github" ? (
                        <Github className="size-4 text-foreground" />
                      ) : (
                        <GitBranch className="size-4 text-error-foreground" />
                      )
                    }
                  />
                }
                title={provider.name}
                badge={
                  binding ? (
                    <SettingsBadge tone="success">
                      <CheckCircle2 className="size-3" />
                      已连接
                    </SettingsBadge>
                  ) : (
                    <SettingsBadge tone="outline">未认证</SettingsBadge>
                  )
                }
                description={
                  binding ? (
                    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span>{provider.description}</span>
                      <span aria-hidden="true">·</span>
                      <a
                        href={binding.profileUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground hover:underline"
                      >
                        {binding.avatarUrl ? (
                          <img
                            src={binding.avatarUrl}
                            alt=""
                            className="size-4 shrink-0 rounded-full bg-secondary object-cover"
                          />
                        ) : null}
                        <span className="truncate font-mono text-[11.5px]">@{binding.username}</span>
                        <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
                      </a>
                    </span>
                  ) : (
                    `${provider.description} · 粘贴具有仓库读写权限的访问令牌以启用仓库操作`
                  )
                }
                control={
                  binding ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy !== null}
                      onClick={() => setUnbinding({ provider: provider.id, name: provider.name })}
                    >
                      {busy === provider.id ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Unlink className="size-3.5" />
                      )}
                      解除绑定
                    </Button>
                  ) : null
                }
              >
                {!binding ? (
                  <form
                    className="flex flex-col gap-2 sm:flex-row sm:items-center sm:pl-11"
                    onSubmit={(event) => submit(event, provider.id)}
                  >
                    <div className="relative min-w-0 flex-1">
                      <label className="sr-only" htmlFor={`git-token-${provider.id}`}>
                        {provider.name} 访问令牌
                      </label>
                      <Input
                        id={`git-token-${provider.id}`}
                        type={revealed[provider.id] ? "text" : "password"}
                        className="pr-9 font-mono text-xs"
                        autoComplete="new-password"
                        autoCapitalize="none"
                        spellCheck={false}
                        maxLength={512}
                        placeholder="粘贴具有仓库读写权限的访问令牌"
                        value={tokens[provider.id]}
                        disabled={busy !== null}
                        onChange={(event) =>
                          setTokens((value) => ({ ...value, [provider.id]: event.target.value }))
                        }
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        title={revealed[provider.id] ? "隐藏令牌" : "显示令牌"}
                        aria-label={revealed[provider.id] ? "隐藏令牌" : "显示令牌"}
                        className="absolute top-1/2 right-1 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                        disabled={busy !== null}
                        onClick={() =>
                          setRevealed((value) => ({
                            ...value,
                            [provider.id]: !value[provider.id],
                          }))
                        }
                      >
                        {revealed[provider.id] ? (
                          <EyeOff className="size-3.5" />
                        ) : (
                          <Eye className="size-3.5" />
                        )}
                      </Button>
                    </div>
                    <Button
                      type="submit"
                      size="sm"
                      className="w-full shrink-0 sm:w-auto"
                      disabled={!tokens[provider.id].trim() || busy !== null}
                    >
                      {busy === provider.id ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : null}
                      绑定
                    </Button>
                  </form>
                ) : null}
              </SettingsRow>
            );
          })
        )}
      </SettingsSection>

      <ConfirmDialog
        open={unbinding !== null}
        onOpenChange={(open) => !open && setUnbinding(null)}
        title="解除代码托管账户？"
        description={
          unbinding ? `Agent 将无法继续使用已保存的 ${unbinding.name} 授权。` : ""
        }
        confirmLabel="解除绑定"
        destructive
        onConfirm={() => {
          if (unbinding) void unbind(unbinding.provider);
          setUnbinding(null);
        }}
      />
    </>
  );
}
