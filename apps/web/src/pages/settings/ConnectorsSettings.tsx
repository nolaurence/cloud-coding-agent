import { useEffect, useState } from "react";
import { Bot, Cable, MessageCircle, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import type {
  ConnectorConfig,
  ConnectorConnectionState,
  ConnectorPlatform,
  ModelRef,
} from "@cca/protocol";
import { useApp } from "../../lib/store";
import { cn } from "../../lib/utils";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { FormDialog } from "@/components/ui/form-dialog";
import { Input } from "@/components/ui/input";
import { LabeledField } from "@/components/ui/labeled-field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { isPreReleaseHost } from "../../lib/connectorEnvironment";
import {
  SettingsBadge,
  SettingsDialogFooter,
  SettingsEmptyState,
  SettingsEmptyTile,
  SettingsEmptyTiles,
  SettingsNotice,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  SettingsStatusMark,
  type SettingsBadgeTone,
  type StatusDotTone,
} from "./settingsPrimitives";

const statusMeta: Record<
  ConnectorConnectionState,
  { label: string; badgeTone: SettingsBadgeTone; dotTone: StatusDotTone; pulse?: boolean }
> = {
  disabled: { label: "已停用", badgeTone: "neutral", dotTone: "muted" },
  connecting: { label: "连接中", badgeTone: "warning", dotTone: "warning", pulse: true },
  connected: { label: "已连接", badgeTone: "success", dotTone: "success" },
  reconnecting: { label: "重连中", badgeTone: "warning", dotTone: "warning", pulse: true },
  error: { label: "错误", badgeTone: "error", dotTone: "error" },
};

function emptyConnector(projectId = "", model?: ModelRef, preRelease = false): ConnectorConfig {
  return {
    id: "",
    name: "",
    platform: "qq",
    enabled: true,
    preRelease,
    appId: "",
    appSecret: "",
    projectId,
    model: model ?? { providerId: "", modelId: "" },
    allowedUserIds: [],
  };
}

function modelValue(model: ModelRef): string {
  return `${model.providerId}\u0000${model.modelId}`;
}

function modelFromValue(value: string, current: ModelRef): ModelRef {
  const [providerId = "", modelId = ""] = value.split("\u0000");
  return { providerId, modelId, reasoningEffort: current.reasoningEffort };
}

export function ConnectorsSettings() {
  const settings = useApp((state) => state.settings);
  const projects = useApp((state) => state.projects);
  const models = useApp((state) => state.models);
  const statuses = useApp((state) => state.connectorStatuses);
  const updateSettings = useApp((state) => state.updateSettings);
  const refreshConnectorStatuses = useApp((state) => state.refreshConnectorStatuses);
  const [editing, setEditing] = useState<ConnectorConfig | null>(null);
  const [allowedUsers, setAllowedUsers] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [deleting, setDeleting] = useState<ConnectorConfig | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState("");
  const defaultPreRelease =
    typeof window !== "undefined" && isPreReleaseHost(window.location.host);

  useEffect(() => {
    void refreshConnectorStatuses().catch(() => {});
  }, [refreshConnectorStatuses]);

  if (!settings) return null;

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await refreshConnectorStatuses();
    } catch {
      // 状态查询失败由后端/现有状态保持
    } finally {
      setRefreshing(false);
    }
  };

  const openEdit = (connector?: ConnectorConfig) => {
    const fallbackModel = settings.defaultModel ?? models[0]?.ref;
    const target =
      connector ?? emptyConnector(projects[0]?.id, fallbackModel, defaultPreRelease);
    setEditing({
      ...target,
      id: target.id || `connector-${Date.now()}`,
      preRelease: target.preRelease === true,
      model: { ...target.model },
      allowedUserIds: target.allowedUserIds ? [...target.allowedUserIds] : [],
    });
    setAllowedUsers(target.allowedUserIds?.join("\n") ?? "");
    setError("");
  };

  const saveConnectors = async (connectors: ConnectorConfig[]) => {
    setSaving(true);
    setError("");
    try {
      await updateSettings({ ...settings, connectors });
      setEditing(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存连接器失败");
    } finally {
      setSaving(false);
    }
  };

  const toggleConnector = async (connector: ConnectorConfig, enabled: boolean) => {
    setTogglingId(connector.id);
    setToggleError("");
    try {
      await updateSettings({
        ...settings,
        connectors: settings.connectors.map((candidate) =>
          candidate.id === connector.id ? { ...candidate, enabled } : candidate,
        ),
      });
    } catch (cause) {
      setToggleError(cause instanceof Error ? cause.message : "更新连接器状态失败");
    } finally {
      setTogglingId(null);
    }
  };

  const submit = () => {
    if (!editing) return;
    const requiresWorkspace = editing.platform !== "qq";
    if (
      !editing.name.trim() ||
      !editing.appId.trim() ||
      !editing.appSecret.trim() ||
      (requiresWorkspace && !editing.projectId) ||
      !editing.model.providerId ||
      !editing.model.modelId
    ) {
      setError(
        requiresWorkspace
          ? "名称、App ID（AK）、App Secret（AS）、工作区和模型必填"
          : "名称、App ID（AK）、App Secret（AS）和模型必填",
      );
      return;
    }
    const next: ConnectorConfig = {
      ...editing,
      name: editing.name.trim(),
      appId: editing.appId.trim(),
      appSecret: editing.appSecret.trim(),
      projectId: editing.platform === "qq" ? "" : (editing.projectId ?? ""),
      allowedUserIds: [
        ...new Set(
          allowedUsers
            .split(/[\n,]/)
            .map((value) => value.trim())
            .filter(Boolean),
        ),
      ],
    };
    const exists = settings.connectors.some((connector) => connector.id === next.id);
    void saveConnectors(
      exists
        ? settings.connectors.map((connector) => (connector.id === next.id ? next : connector))
        : [...settings.connectors, next],
    );
  };

  return (
    <SettingsPageContainer>
      {toggleError ? (
        <SettingsNotice tone="error">{toggleError}</SettingsNotice>
      ) : null}

      <SettingsSection
        id="settings-connectors"
        title="消息连接器"
        titleAction={
          settings.connectors.length > 0 ? (
            <SettingsBadge tone="neutral" className="tabular-nums">
              {settings.connectors.length} 个连接
            </SettingsBadge>
          ) : null
        }
        description="QQ 连接个人助手（每人／每群独立线程且全员可见）；飞书连接工作区 Coding Agent。"
        headerAction={
          <div className="flex items-center gap-1.5">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="刷新连接器状态"
              title="刷新状态"
              disabled={refreshing}
              className="text-muted-foreground hover:text-foreground"
              onClick={() => void handleRefresh()}
            >
              <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
            </Button>
            <Button size="sm" variant="outline" onClick={() => openEdit()}>
              <Plus className="size-3.5" />
              添加
            </Button>
          </div>
        }
      >
        {settings.connectors.length === 0 ? (
          <SettingsEmptyState
            icon={<Cable />}
            title="还没有配置消息连接器"
            description="通过长连接接入 QQ 或飞书机器人，直接在即时通讯工具中与个人助手或工作区 Agent 对话。"
          >
            <SettingsEmptyTiles>
              <SettingsEmptyTile
                icon={<MessageCircle />}
                title="QQ 连接器"
                description="直连个人助手，私聊与群聊自动创建独立线程与记忆。"
              />
              <SettingsEmptyTile
                icon={<Bot />}
                title="飞书连接器"
                description="绑定指定代码工作区，随时发起云端研发任务。"
              />
            </SettingsEmptyTiles>
            <Button size="sm" onClick={() => openEdit()}>
              <Plus className="size-3.5" />
              添加连接器
            </Button>
          </SettingsEmptyState>
        ) : (
          settings.connectors.map((connector) => {
            const status = statuses.find((candidate) => candidate.id === connector.id);
            const state = status?.state ?? (connector.enabled ? "connecting" : "disabled");
            const meta = statusMeta[state];
            const project = projects.find((candidate) => candidate.id === connector.projectId);
            const model = models.find(
              (candidate) => modelValue(candidate.ref) === modelValue(connector.model),
            );
            return (
              <SettingsRow
                key={connector.id}
                hoverable
                leading={
                  <SettingsStatusMark
                    icon={connector.platform === "qq" ? <MessageCircle /> : <Cable />}
                    dot={meta.dotTone}
                    pulse={meta.pulse}
                  />
                }
                title={connector.name}
                badge={
                  <>
                    <SettingsBadge tone="neutral">
                      {connector.platform === "qq" ? "QQ" : "飞书"}
                    </SettingsBadge>
                    <SettingsBadge tone={connector.preRelease ? "info" : "outline"}>
                      {connector.preRelease ? "预发" : "线上"}
                    </SettingsBadge>
                    <SettingsBadge tone={meta.badgeTone} title={status?.message}>
                      {meta.label}
                    </SettingsBadge>
                  </>
                }
                description={
                  <span className="block truncate">
                    {connector.platform === "qq"
                      ? "个人助手（QQ 会话）"
                      : (project?.name ?? "工作区不存在")}{" "}
                    · {model?.label ?? connector.model.modelId}
                  </span>
                }
                status={
                  status?.message ? (
                    <span
                      className={
                        state === "error" ? "text-error-foreground" : "text-muted-foreground"
                      }
                    >
                      {status.message}
                    </span>
                  ) : null
                }
                control={
                  <div className="flex items-center gap-1.5">
                    <Switch
                      checked={connector.enabled}
                      disabled={togglingId !== null}
                      aria-label={`${connector.enabled ? "停用" : "启用"} ${connector.name}`}
                      title={connector.enabled ? "停用连接器" : "启用连接器"}
                      onCheckedChange={(enabled) => void toggleConnector(connector, enabled)}
                    />
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`编辑 ${connector.name}`}
                      title="编辑"
                      className="text-muted-foreground hover:text-foreground"
                      onClick={() => openEdit(connector)}
                    >
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`删除 ${connector.name}`}
                      title="删除"
                      className="text-muted-foreground hover:text-error-foreground"
                      onClick={() => setDeleting(connector)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                }
              />
            );
          })
        )}
      </SettingsSection>

      <FormDialog
        open={editing !== null}
        onClose={() => !saving && setEditing(null)}
        title={
          settings.connectors.some((connector) => connector.id === editing?.id)
            ? "编辑连接器"
            : "添加连接器"
        }
      >
        {editing && (
          <>
            <div className="divide-y divide-border/60 rounded-xl border border-border/75 bg-muted/20">
              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="text-sm font-medium text-foreground">启用连接</div>
                  <div className="text-xs text-muted-foreground">保存后自动建立平台长连接</div>
                </div>
                <Switch
                  checked={editing.enabled}
                  aria-label="启用"
                  onCheckedChange={(enabled) => setEditing({ ...editing, enabled })}
                />
              </div>
              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="text-sm font-medium text-foreground">
                    {editing.preRelease ? "预发环境" : "线上环境"}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    按访问域名自动判断，可手动调整
                  </div>
                </div>
                <Switch
                  checked={editing.preRelease === true}
                  aria-label="预发环境"
                  onCheckedChange={(preRelease) => setEditing({ ...editing, preRelease })}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <LabeledField label="平台">
                <Select
                  value={editing.platform}
                  onValueChange={(platform) => {
                    const nextPlatform = platform as ConnectorPlatform;
                    setEditing({
                      ...editing,
                      platform: nextPlatform,
                      projectId:
                        nextPlatform === "qq" ? "" : (editing.projectId || projects[0]?.id || ""),
                    });
                  }}
                >
                  <SelectTrigger className="w-full" aria-label="平台">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="qq">QQ</SelectItem>
                    <SelectItem value="feishu">飞书</SelectItem>
                  </SelectContent>
                </Select>
              </LabeledField>
              <LabeledField label="名称">
                <Input
                  value={editing.name}
                  onChange={(event) => setEditing({ ...editing, name: event.target.value })}
                  placeholder={editing.platform === "qq" ? "例如 QQ 助手" : "例如 飞书研发助手"}
                />
              </LabeledField>
              <LabeledField label="App ID（AK）">
                <Input
                  className="font-mono text-xs"
                  value={editing.appId}
                  onChange={(event) => setEditing({ ...editing, appId: event.target.value })}
                  autoComplete="off"
                />
              </LabeledField>
              <LabeledField label="App Secret（AS）">
                <Input
                  type="password"
                  className="font-mono text-xs"
                  value={editing.appSecret}
                  onChange={(event) => setEditing({ ...editing, appSecret: event.target.value })}
                  autoComplete="new-password"
                />
              </LabeledField>
            </div>

            {editing.platform === "qq" ? (
              <SettingsNotice tone="info">
                QQ 连接器直连<strong className="font-medium text-foreground">个人助手</strong>
                ，无需绑定工作区。每位私聊用户和每个 QQ 群会自动创建独立对话线程与记忆，所有用户均可在「QQ
                会话」标签页查看。
              </SettingsNotice>
            ) : (
              <LabeledField label="工作区">
                <Select
                  value={editing.projectId ?? ""}
                  onValueChange={(projectId) => setEditing({ ...editing, projectId })}
                >
                  <SelectTrigger className="w-full" aria-label="工作区">
                    <SelectValue placeholder="选择工作区" />
                  </SelectTrigger>
                  <SelectContent>
                    {projects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {project.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </LabeledField>
            )}

            <LabeledField label="模型">
              <Select
                value={modelValue(editing.model)}
                onValueChange={(value) =>
                  setEditing({ ...editing, model: modelFromValue(value, editing.model) })
                }
              >
                <SelectTrigger className="w-full" aria-label="模型">
                  <SelectValue placeholder="选择服务模型" />
                </SelectTrigger>
                <SelectContent>
                  {models.map((model) => (
                    <SelectItem key={modelValue(model.ref)} value={modelValue(model.ref)}>
                      {model.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </LabeledField>

            <LabeledField label="允许的用户 ID（可选，每行一个）">
              <Textarea
                rows={4}
                className="font-mono text-xs"
                value={allowedUsers}
                onChange={(event) => setAllowedUsers(event.target.value)}
                placeholder="留空表示允许所有平台用户"
              />
            </LabeledField>

            <SettingsDialogFooter
              status={error ? <span className="text-error-foreground">{error}</span> : null}
            >
              <Button variant="outline" size="sm" disabled={saving} onClick={() => setEditing(null)}>
                取消
              </Button>
              <Button size="sm" disabled={saving} onClick={submit}>
                {saving ? "保存中" : "保存"}
              </Button>
            </SettingsDialogFooter>
          </>
        )}
      </FormDialog>

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title="删除连接器？"
        description={deleting ? `将停止并删除“${deleting.name}”，已有会话会保留。` : ""}
        confirmLabel="删除"
        destructive
        onConfirm={() => {
          if (deleting) {
            void saveConnectors(
              settings.connectors.filter((connector) => connector.id !== deleting.id),
            );
          }
          setDeleting(null);
        }}
      />
    </SettingsPageContainer>
  );
}
