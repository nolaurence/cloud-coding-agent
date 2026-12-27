import { useEffect, useState } from "react";
import type { AdminRegistrationState, AdminUser, CreatedInvite } from "@cca/protocol";
import {
  Check,
  Copy,
  KeyRound,
  Loader2,
  Plus,
  ShieldCheck,
  Trash2,
  UserRound,
  Users,
} from "lucide-react";
import { useApp } from "../../lib/store";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  SettingsBadge,
  SettingsEmptyState,
  SettingsNotice,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  SettingsStatusMark,
} from "./settingsPrimitives";

const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

function formatDate(value: number) {
  return dateFormatter.format(new Date(value));
}

async function copyText(text: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  textarea.remove();
}

export function UsersSettings() {
  const currentUser = useApp((state) => state.user);
  const getAdminUsers = useApp((state) => state.getAdminUsers);
  const setUserRole = useApp((state) => state.setUserRole);
  const getAdminRegistration = useApp((state) => state.getAdminRegistration);
  const setInviteRequired = useApp((state) => state.setInviteRequired);
  const createInvite = useApp((state) => state.createInvite);
  const revokeInvite = useApp((state) => state.revokeInvite);

  const [users, setUsers] = useState<AdminUser[]>([]);
  const [registration, setRegistration] = useState<AdminRegistrationState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [updatingUser, setUpdatingUser] = useState<string | null>(null);
  const [updatingPolicy, setUpdatingPolicy] = useState(false);
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<
    AdminRegistrationState["invites"][number] | null
  >(null);
  const [createdInvite, setCreatedInvite] = useState<CreatedInvite | null>(null);
  const [copied, setCopied] = useState(false);

  const loadData = async () => {
    setLoading(true);
    setError("");
    try {
      const [nextUsers, nextRegistration] = await Promise.all([
        getAdminUsers(),
        getAdminRegistration(),
      ]);
      setUsers(nextUsers);
      setRegistration(nextRegistration);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "无法加载用户管理设置");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, []);

  const updateRole = async (managedUser: AdminUser, role: AdminUser["role"]) => {
    if (managedUser.role === role || updatingUser) return;
    setUpdatingUser(managedUser.username);
    setError("");
    try {
      const updated = await setUserRole(managedUser.username, role);
      setUsers((existing) =>
        existing.map((candidate) =>
          candidate.username === updated.username ? updated : candidate,
        ),
      );
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "修改用户角色失败");
    } finally {
      setUpdatingUser(null);
    }
  };

  const updateRegistrationPolicy = async (inviteRequired: boolean) => {
    if (updatingPolicy) return;
    setUpdatingPolicy(true);
    setError("");
    try {
      setRegistration(await setInviteRequired(inviteRequired));
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "修改注册设置失败");
    } finally {
      setUpdatingPolicy(false);
    }
  };

  const generateInvite = async () => {
    if (creatingInvite) return;
    setCreatingInvite(true);
    setError("");
    try {
      const invite = await createInvite();
      setRegistration((existing) =>
        existing ? { ...existing, invites: [invite, ...existing.invites] } : existing,
      );
      setCopied(false);
      setCreatedInvite(invite);
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "创建邀请码失败");
    } finally {
      setCreatingInvite(false);
    }
  };

  const confirmRevoke = async () => {
    const target = revokeTarget;
    setRevokeTarget(null);
    if (!target) return;
    setError("");
    try {
      await revokeInvite(target.id);
      setRegistration((existing) =>
        existing
          ? {
              ...existing,
              invites: existing.invites.filter((invite) => invite.id !== target.id),
            }
          : existing,
      );
    } catch (revokeError) {
      setError(revokeError instanceof Error ? revokeError.message : "撤销邀请码失败");
    }
  };

  if (loading) {
    return (
      <SettingsPageContainer aria-label="正在加载">
        <SettingsSection title="注册设置">
          {[0, 1].map((row) => (
            <div key={row} className="flex items-center justify-between gap-4 px-3 py-3.5 sm:px-4">
              <div className="space-y-1.5">
                <div className="h-4 w-28 animate-pulse rounded bg-muted" />
                <div className="h-3 w-56 animate-pulse rounded bg-muted/70" />
              </div>
              <div className="h-6 w-12 animate-pulse rounded-full bg-muted" />
            </div>
          ))}
        </SettingsSection>
        <SettingsSection title="注册用户">
          {[0, 1, 2].map((row) => (
            <div key={row} className="flex items-center justify-between gap-4 px-3 py-3.5 sm:px-4">
              <div className="flex items-center gap-3">
                <div className="size-8 animate-pulse rounded-lg bg-muted" />
                <div className="space-y-1.5">
                  <div className="h-4 w-24 animate-pulse rounded bg-muted" />
                  <div className="h-3 w-40 animate-pulse rounded bg-muted/70" />
                </div>
              </div>
              <div className="h-7 w-24 animate-pulse rounded-md bg-muted" />
            </div>
          ))}
        </SettingsSection>
      </SettingsPageContainer>
    );
  }

  return (
    <SettingsPageContainer>
      {error ? (
        <SettingsNotice
          tone="error"
          action={
            !registration ? (
              <Button variant="outline" size="xs" onClick={() => void loadData()}>
                重试
              </Button>
            ) : null
          }
        >
          {error}
        </SettingsNotice>
      ) : null}

      {registration && (
        <SettingsSection
          id="settings-users-registration"
          title="注册设置"
          description="控制新用户是否必须使用有效邀请码注册。"
        >
          <SettingsRow
            title="要求邀请码"
            description="关闭后，任何人都可以直接创建普通用户账户。"
            control={
              <Switch
                checked={registration.inviteRequired}
                disabled={updatingPolicy}
                aria-label="要求邀请码注册"
                onCheckedChange={(checked) => void updateRegistrationPolicy(checked)}
              />
            }
          />

          <SettingsRow
            title="有效邀请码"
            badge={
              <SettingsBadge tone="neutral" className="tabular-nums">
                {registration.invites.length} 个有效
              </SettingsBadge>
            }
            description="完整邀请码仅在创建时显示，撤销后立即失效。"
            control={
              <Button
                size="sm"
                variant="outline"
                disabled={creatingInvite}
                onClick={() => void generateInvite()}
              >
                {creatingInvite ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Plus className="size-3.5" />
                )}
                创建邀请码
              </Button>
            }
          >
            {registration.inviteRequired && registration.invites.length === 0 ? (
              <SettingsNotice tone="warning" className="mb-3">
                当前没有有效邀请码，新用户暂时无法注册。
              </SettingsNotice>
            ) : null}

            {registration.invites.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border/75 bg-muted/20 px-3 py-5 text-center text-xs text-muted-foreground">
                还没有邀请码
              </div>
            ) : (
              <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-muted/15 dark:divide-border/50">
                {registration.invites.map((invite) => (
                  <div
                    key={invite.id}
                    className="flex items-center gap-3 px-3 py-2.5 transition-colors hover:bg-muted/30"
                  >
                    <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border/65 bg-card text-muted-foreground">
                      <KeyRound className="size-3.5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="font-mono text-xs font-medium text-foreground">
                        {invite.hint}
                      </div>
                      <div className="truncate text-[11px] text-muted-foreground">
                        {invite.createdBy} 创建于 {formatDate(invite.createdAt)}
                      </div>
                    </div>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`撤销邀请码 ${invite.hint}`}
                      title="撤销邀请码"
                      className="text-muted-foreground hover:text-error-foreground"
                      onClick={() => setRevokeTarget(invite)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </SettingsRow>
        </SettingsSection>
      )}

      <SettingsSection
        id="settings-users-list"
        title="注册用户"
        description="管理员可以调整其他用户的系统角色。"
        headerAction={
          <SettingsBadge tone="neutral" className="tabular-nums">
            {users.length} 位用户
          </SettingsBadge>
        }
      >
        {users.length === 0 ? (
          <SettingsEmptyState
            icon={<Users />}
            title="暂无注册用户"
            description="新用户完成注册后会显示在此列表中，供管理员查看或分配角色。"
          />
        ) : (
          users.map((managedUser) => {
            const isCurrent = managedUser.username === currentUser?.username;
            const roleLocked = managedUser.protected || isCurrent;
            return (
              <SettingsRow
                key={managedUser.username}
                hoverable
                leading={
                  <SettingsStatusMark
                    icon={
                      managedUser.role === "admin" ? (
                        <ShieldCheck className="text-info-foreground" />
                      ) : (
                        <UserRound className="text-muted-foreground" />
                      )
                    }
                    dot={managedUser.role === "admin" ? "success" : undefined}
                  />
                }
                title={managedUser.username}
                badge={
                  <>
                    {isCurrent ? <SettingsBadge tone="info">当前账户</SettingsBadge> : null}
                    {managedUser.protected ? (
                      <SettingsBadge tone="outline">初始管理员</SettingsBadge>
                    ) : null}
                  </>
                }
                description={`注册于 ${formatDate(managedUser.createdAt)}`}
                control={
                  <div className="w-full sm:w-28">
                    <Select
                      value={managedUser.role}
                      disabled={roleLocked || updatingUser !== null}
                      onValueChange={(role) =>
                        void updateRole(managedUser, role as AdminUser["role"])
                      }
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-full"
                        aria-label={`设置 ${managedUser.username} 的角色`}
                        title={
                          managedUser.protected
                            ? "初始管理员角色受保护"
                            : isCurrent
                              ? "不能修改自己的角色"
                              : undefined
                        }
                      >
                        {updatingUser === managedUser.username ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <SelectValue />
                        )}
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="user">普通用户</SelectItem>
                        <SelectItem value="admin">管理员</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                }
              />
            );
          })
        )}
      </SettingsSection>

      <Dialog
        open={createdInvite !== null}
        onOpenChange={(open) => {
          if (!open) {
            setCreatedInvite(null);
            setCopied(false);
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>邀请码已创建</DialogTitle>
            <DialogDescription>
              完整邀请码仅显示这一次，请立即发送给需要注册的用户。
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <Input readOnly className="font-mono text-xs" value={createdInvite?.code ?? ""} />
            <Button
              variant="outline"
              size="icon"
              aria-label={copied ? "已复制" : "复制邀请码"}
              title={copied ? "已复制" : "复制邀请码"}
              onClick={() => {
                if (!createdInvite) return;
                void copyText(createdInvite.code)
                  .then(() => {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1600);
                  })
                  .catch(() => setError("无法复制邀请码，请手动复制"));
              }}
            >
              {copied ? <Check className="size-4 text-success-foreground" /> : <Copy className="size-4" />}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => !open && setRevokeTarget(null)}
        title="撤销邀请码？"
        description={
          revokeTarget
            ? `邀请码 ${revokeTarget.hint} 将立即失效，之后不能再用于注册。`
            : ""
        }
        confirmLabel="撤销"
        destructive
        onConfirm={() => void confirmRevoke()}
      />
    </SettingsPageContainer>
  );
}
