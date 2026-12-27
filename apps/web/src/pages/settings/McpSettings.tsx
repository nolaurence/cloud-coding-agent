import { useState } from "react";
import { Blocks, Globe, Pencil, Plus, Terminal, Trash2 } from "lucide-react";
import type { McpServerConfig } from "@cca/protocol";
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
import {
  SettingsBadge,
  SettingsDialogFooter,
  SettingsEmptyState,
  SettingsEmptyTile,
  SettingsEmptyTiles,
  SettingsPageContainer,
  SettingsSection,
  SettingsStatusMark,
} from "./settingsPrimitives";

const emptyServer = (): McpServerConfig => ({
  id: "",
  name: "",
  enabled: true,
  type: "local",
  command: "",
  args: [],
  env: {},
  url: "",
  headers: {},
  tools: ["*"],
});

function parseKeyValueLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const idx = line.indexOf("=");
    if (idx > 0) out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

function toKeyValueLines(obj?: Record<string, string>): string {
  return Object.entries(obj ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

export function McpSettings() {
  const settings = useApp((s) => s.settings);
  const saveMcpServer = useApp((s) => s.saveMcpServer);
  const deleteMcpServer = useApp((s) => s.deleteMcpServer);
  const [editing, setEditing] = useState<McpServerConfig | null>(null);
  const [argsText, setArgsText] = useState("");
  const [envText, setEnvText] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [toolsText, setToolsText] = useState("*");
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState<McpServerConfig | null>(null);

  if (!settings) return null;

  const openEdit = (s?: McpServerConfig) => {
    const target = s ?? emptyServer();
    setEditing({ ...target, id: target.id || `mcp-${Date.now()}` });
    setArgsText((target.args ?? []).join(" "));
    setEnvText(toKeyValueLines(target.env));
    setHeadersText(toKeyValueLines(target.headers));
    setToolsText(target.tools.join(", "));
    setError("");
  };

  const submit = () => {
    if (!editing) return;
    if (!editing.name.trim()) {
      setError("名称必填");
      return;
    }
    if (editing.type === "local" && !editing.command?.trim()) {
      setError("本地服务器需要填写启动命令");
      return;
    }
    if (editing.type === "http" && !editing.url?.trim()) {
      setError("HTTP 服务器需要填写 URL");
      return;
    }
    const next: McpServerConfig = {
      ...editing,
      args: argsText.trim() ? argsText.trim().split(/\s+/) : [],
      env: parseKeyValueLines(envText),
      headers: parseKeyValueLines(headersText),
      tools: toolsText.trim()
        ? toolsText
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)
        : ["*"],
    };
    void saveMcpServer(next).then(
      () => setEditing(null),
      (saveError) => {
        setError(saveError instanceof Error ? saveError.message : String(saveError));
      },
    );
  };

  const isEditingExisting = editing
    ? settings.mcpServers.some((server) => server.id === editing.id)
    : false;

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="settings-mcp"
        title="MCP 服务器"
        titleAction={
          settings.mcpServers.length > 0 ? (
            <SettingsBadge tone="neutral" className="tabular-nums">
              {settings.mcpServers.length} 个服务器
            </SettingsBadge>
          ) : null
        }
        description="为 Agent 接入外部工具（数据库、浏览器、第三方 API 等）。"
        headerAction={
          <Button size="sm" variant="outline" onClick={() => openEdit()}>
            <Plus className="size-3.5" />
            添加
          </Button>
        }
        divided={false}
      >
        {settings.mcpServers.length === 0 ? (
          <SettingsEmptyState
            icon={<Blocks />}
            title="还没有配置 MCP 服务器"
            description="通过 Model Context Protocol 为 Agent 扩展外部数据源、浏览器或内部工具接口。"
          >
            <SettingsEmptyTiles>
              <SettingsEmptyTile
                icon={<Terminal />}
                title="本地（stdio）"
                description="在服务端启动本地命令行子进程提供工具。"
              />
              <SettingsEmptyTile
                icon={<Globe />}
                title="远程（HTTP / SSE）"
                description="通过 HTTPS 端点接入远程托管的 MCP 服务。"
              />
            </SettingsEmptyTiles>
            <Button size="sm" onClick={() => openEdit()}>
              <Plus className="size-3.5" />
              添加 MCP 服务器
            </Button>
          </SettingsEmptyState>
        ) : (
          <div className="@container/mcp-table">
            {/* 对齐 T3 Code ToolsSettingsPanel 宽屏三列表头 + 窄屏自适应堆叠 */}
            <div className="hidden border-b border-border/60 px-4 py-2 text-xs text-muted-foreground/80 dark:border-border/50 @min-[42rem]/mcp-table:grid @min-[42rem]/mcp-table:grid-cols-[14rem_minmax(0,1fr)_auto] @min-[42rem]/mcp-table:items-center @min-[42rem]/mcp-table:gap-4">
              <span>服务器</span>
              <span>命令或地址</span>
              <span className="text-right">操作</span>
            </div>
            <div className="divide-y divide-border/60 dark:divide-border/50">
              {settings.mcpServers.map((s) => {
                const targetSummary =
                  s.type === "http" ? s.url : `${s.command ?? ""} ${(s.args ?? []).join(" ")}`.trim();
                const hasCustomTools =
                  s.tools.length > 0 && !(s.tools.length === 1 && s.tools[0] === "*");
                return (
                  <div
                    key={s.id}
                    className={cn(
                      "flex flex-col gap-3 px-3 py-3 transition-colors first:rounded-t-xl last:rounded-b-xl hover:bg-muted/25 sm:px-4 @min-[42rem]/mcp-table:grid @min-[42rem]/mcp-table:grid-cols-[14rem_minmax(0,1fr)_auto] @min-[42rem]/mcp-table:items-center @min-[42rem]/mcp-table:gap-4 @min-[42rem]/mcp-table:first:rounded-t-none",
                      !s.enabled && "opacity-75",
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <SettingsStatusMark
                        icon={s.type === "http" ? <Globe /> : <Terminal />}
                        dot={s.enabled ? "success" : "muted"}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate text-sm font-medium text-foreground">
                            {s.name}
                          </span>
                          <SettingsBadge tone={s.type === "http" ? "info" : "neutral"}>
                            {s.type === "http" ? "HTTP" : "本地"}
                          </SettingsBadge>
                        </div>
                      </div>
                    </div>

                    <div className="min-w-0 space-y-0.5 pl-11 @min-[42rem]/mcp-table:pl-0">
                      <div
                        className="truncate font-mono text-xs text-muted-foreground"
                        title={targetSummary}
                      >
                        {targetSummary || "未配置端点"}
                      </div>
                      {hasCustomTools ? (
                        <div className="truncate text-[11px] text-muted-foreground/80">
                          允许工具：{s.tools.join(", ")}
                        </div>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center justify-end gap-1.5">
                      <Switch
                        checked={s.enabled}
                        aria-label={`${s.enabled ? "停用" : "启用"} ${s.name}`}
                        onCheckedChange={(enabled) => void saveMcpServer({ ...s, enabled })}
                      />
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`编辑 ${s.name}`}
                        title="编辑"
                        className="text-muted-foreground hover:text-foreground"
                        onClick={() => openEdit(s)}
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`删除 ${s.name}`}
                        title="删除"
                        className="text-muted-foreground hover:text-error-foreground"
                        onClick={() => setDeleting(s)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </SettingsSection>

      <FormDialog
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={isEditingExisting ? "编辑 MCP 服务器" : "添加 MCP 服务器"}
      >
        {editing && (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <LabeledField label="名称">
                <Input
                  value={editing.name}
                  onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                  placeholder="例如 filesystem"
                />
              </LabeledField>
              <LabeledField label="类型">
                <Select
                  value={editing.type}
                  onValueChange={(type) =>
                    setEditing({ ...editing, type: type as "local" | "http" })
                  }
                >
                  <SelectTrigger className="w-full" aria-label="类型">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="local">本地（stdio 子进程）</SelectItem>
                    <SelectItem value="http">远程（HTTP / SSE）</SelectItem>
                  </SelectContent>
                </Select>
              </LabeledField>
            </div>

            {editing.type === "local" ? (
              <>
                <LabeledField label="启动命令">
                  <Input
                    className="font-mono text-xs"
                    value={editing.command ?? ""}
                    onChange={(e) => setEditing({ ...editing, command: e.target.value })}
                    placeholder="npx"
                  />
                </LabeledField>
                <LabeledField label="参数（空格分隔）">
                  <Input
                    className="font-mono text-xs"
                    value={argsText}
                    onChange={(e) => setArgsText(e.target.value)}
                    placeholder="-y @modelcontextprotocol/server-filesystem /data"
                  />
                </LabeledField>
                <LabeledField label="环境变量（每行 KEY=VALUE）">
                  <Textarea
                    rows={3}
                    className="font-mono text-xs"
                    value={envText}
                    onChange={(e) => setEnvText(e.target.value)}
                  />
                </LabeledField>
              </>
            ) : (
              <>
                <LabeledField label="URL">
                  <Input
                    className="font-mono text-xs"
                    value={editing.url ?? ""}
                    onChange={(e) => setEditing({ ...editing, url: e.target.value })}
                    placeholder="https://example.com/mcp"
                  />
                </LabeledField>
                <LabeledField label="请求头（每行 KEY=VALUE）">
                  <Textarea
                    rows={3}
                    className="font-mono text-xs"
                    value={headersText}
                    onChange={(e) => setHeadersText(e.target.value)}
                    placeholder="Authorization=Bearer xxx"
                  />
                </LabeledField>
              </>
            )}

            <LabeledField label="允许的工具（逗号分隔，* 表示全部）">
              <Input
                className="font-mono text-xs"
                value={toolsText}
                onChange={(e) => setToolsText(e.target.value)}
                placeholder="*"
              />
            </LabeledField>

            <SettingsDialogFooter
              status={error ? <span className="text-error-foreground">{error}</span> : null}
            >
              <Button variant="outline" size="sm" onClick={() => setEditing(null)}>
                取消
              </Button>
              <Button size="sm" onClick={submit}>
                保存
              </Button>
            </SettingsDialogFooter>
          </>
        )}
      </FormDialog>

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title="删除 MCP 服务器？"
        description={deleting ? `将删除“${deleting.name}”的连接和工具配置。` : ""}
        confirmLabel="删除"
        destructive
        onConfirm={() => {
          if (deleting) void deleteMcpServer(deleting.id);
          setDeleting(null);
        }}
      />
    </SettingsPageContainer>
  );
}
