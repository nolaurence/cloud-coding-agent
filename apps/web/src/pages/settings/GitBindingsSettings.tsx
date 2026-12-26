import { useEffect, useState, type FormEvent } from "react";
import {
  CheckCircle2,
  Eye,
  EyeOff,
  GitBranch,
  Github,
  Loader2,
  Unlink,
} from "lucide-react";
import type { GitBinding, GitProvider } from "@cca/protocol";
import { request } from "../../lib/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";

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
  const [busy, setBusy] = useState<GitProvider | null>(null);
  const [error, setError] = useState("");
  const [unbinding, setUnbinding] = useState<{ provider: GitProvider; name: string } | null>(null);

  const load = async () => {
    try {
      setBindings(await request<GitBinding[]>({ type: "git.bindings" }));
    } catch (reason) {
      setError(errorMessage(reason, "无法读取代码托管账号"));
    } finally {
      setLoading(false);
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

  const unbind = async (provider: GitProvider, name: string) => {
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
    <section aria-labelledby="git-bindings-title" className="space-y-3">
      <div>
        <h2 id="git-bindings-title" className="text-[15px] font-semibold tracking-tight text-foreground">
          代码托管账户
        </h2>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          绑定后，Agent 可按任务访问已授权仓库并执行 clone、pull、push。令牌由服务端加密保存。
        </p>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-error/20 bg-error-surface px-3 py-2 text-xs text-error-foreground"
        >
          {error}
        </div>
      )}

      {loading ? (
        <div className="space-y-3" aria-label="正在读取代码托管账户">
          {providers.map((provider) => (
            <div
              key={provider.id}
              className="h-28 animate-pulse rounded-xl border border-border bg-muted/50"
            />
          ))}
        </div>
      ) : (
        <div className="space-y-3">
          {providers.map((provider) => {
            const binding = bindings.find((item) => item.provider === provider.id);
            const titleId = `git-provider-${provider.id}`;
            return (
              <section
                key={provider.id}
                aria-labelledby={titleId}
                className="rounded-xl border border-border bg-card p-4"
              >
                <div className="flex items-start gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/50">
                    {provider.id === "github" ? (
                      <Github className="h-5 w-5 text-foreground" />
                    ) : (
                      <GitBranch className="h-5 w-5 text-error-foreground" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <h3 id={titleId} className="text-sm font-medium text-foreground">
                      {provider.name}
                    </h3>
                    <div className="text-xs text-muted-foreground">{provider.description}</div>
                  </div>
                  {binding && (
                    <Badge variant="outline" className="shrink-0 border-success/30 text-success-foreground">
                      <CheckCircle2 className="h-3.5 w-3.5" /> 已连接
                    </Badge>
                  )}
                </div>

                {binding ? (
                  <div className="mt-4 flex flex-col gap-3 rounded-lg bg-muted/60 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
                    <a
                      href={binding.profileUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground hover:underline"
                    >
                      {binding.avatarUrl && (
                        <img
                          src={binding.avatarUrl}
                          alt=""
                          className="h-7 w-7 shrink-0 rounded-full bg-secondary object-cover"
                        />
                      )}
                      <span className="min-w-0 truncate">@{binding.username}</span>
                    </a>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-9 shrink-0 self-stretch sm:self-auto"
                      disabled={busy !== null}
                      onClick={() => setUnbinding({ provider: provider.id, name: provider.name })}
                    >
                      {busy === provider.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Unlink className="h-3.5 w-3.5" />
                      )}
                      解除绑定
                    </Button>
                  </div>
                ) : (
                  <form
                    className="mt-4 flex flex-col gap-2 sm:flex-row"
                    onSubmit={(event) => submit(event, provider.id)}
                  >
                    <div className="relative min-w-0 flex-1">
                      <label className="sr-only" htmlFor={`git-token-${provider.id}`}>
                        {provider.name} 访问令牌
                      </label>
                      <Input
                        id={`git-token-${provider.id}`}
                        type={revealed[provider.id] ? "text" : "password"}
                        className="pr-10"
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
                        size="icon"
                        title={revealed[provider.id] ? "隐藏令牌" : "显示令牌"}
                        aria-label={revealed[provider.id] ? "隐藏令牌" : "显示令牌"}
                        className="absolute top-0 right-0 h-8 w-9 text-muted-foreground"
                        disabled={busy !== null}
                        onClick={() =>
                          setRevealed((value) => ({ ...value, [provider.id]: !value[provider.id] }))
                        }
                      >
                        {revealed[provider.id] ? (
                          <EyeOff className="h-4 w-4" />
                        ) : (
                          <Eye className="h-4 w-4" />
                        )}
                      </Button>
                    </div>
                    <Button
                      type="submit"
                      className="w-full shrink-0 sm:w-auto"
                      disabled={!tokens[provider.id].trim() || busy !== null}
                    >
                      {busy === provider.id && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      绑定
                    </Button>
                  </form>
                )}
              </section>
            );
          })}
        </div>
      )}

      <ConfirmDialog
        open={unbinding !== null}
        onOpenChange={(open) => !open && setUnbinding(null)}
        title="解除代码托管账户？"
        description={unbinding ? `Agent 将无法继续使用已保存的 ${unbinding.name} 授权。` : ""}
        confirmLabel="解除绑定"
        destructive
        onConfirm={() => {
          if (unbinding) void unbind(unbinding.provider, unbinding.name);
          setUnbinding(null);
        }}
      />
    </section>
  );
}
