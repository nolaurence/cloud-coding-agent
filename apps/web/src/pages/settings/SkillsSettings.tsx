import { useState } from "react";
import { FolderOpen, Pencil, Plus, Sparkles, Trash2 } from "lucide-react";
import { useApp } from "../../lib/store";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { FormDialog } from "@/components/ui/form-dialog";
import { Input } from "@/components/ui/input";
import { LabeledField } from "@/components/ui/labeled-field";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  SettingsBadge,
  SettingsDialogFooter,
  SettingsEmptyState,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  SettingsStatusMark,
} from "./settingsPrimitives";

export function SkillsSettings() {
  const skills = useApp((s) => s.skills);
  const settings = useApp((s) => s.settings);
  const updateSettings = useApp((s) => s.updateSettings);
  const saveSkill = useApp((s) => s.saveSkill);
  const deleteSkill = useApp((s) => s.deleteSkill);

  const [editing, setEditing] = useState<{
    name: string;
    description: string;
    content: string;
  } | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [newDir, setNewDir] = useState("");
  const [deletingSkill, setDeletingSkill] = useState<string | null>(null);

  if (!settings) return null;

  const toggle = (name: string, disabled: boolean) => {
    const disabledSkills = disabled
      ? [...settings.disabledSkills, name]
      : settings.disabledSkills.filter((n) => n !== name);
    void updateSettings({ ...settings, disabledSkills });
  };

  const addDirectory = () => {
    const dir = newDir.trim();
    if (!dir) return;
    if (!settings.skillDirectories.includes(dir)) {
      void updateSettings({ ...settings, skillDirectories: [...settings.skillDirectories, dir] });
    }
    setNewDir("");
  };

  const openCreate = () => {
    setIsNew(true);
    setEditing({ name: "", description: "", content: "" });
  };

  return (
    <SettingsPageContainer embedded>
      <SettingsSection
        id="settings-skills"
        title="技能（Skills）"
        titleAction={
          skills.length > 0 ? (
            <SettingsBadge tone="neutral" className="tabular-nums">
              {skills.length} 个技能
            </SettingsBadge>
          ) : null
        }
        description={
          <>
            可复用的提示词模块，在会话中通过输入框的{" "}
            <code className="rounded bg-muted px-1 py-px font-mono text-[11px] text-foreground">
              /技能名
            </code>{" "}
            调用。
          </>
        }
        headerAction={
          <Button size="sm" variant="outline" onClick={openCreate}>
            <Plus className="size-3.5" />
            新建
          </Button>
        }
      >
        {skills.length === 0 ? (
          <SettingsEmptyState
            icon={<Sparkles />}
            title="还没有技能"
            description="创建自定义技能或挂载外部技能目录，将常用审查清单、规范与工作流沉淀为可一键触发的命令。"
          >
            <Button size="sm" onClick={openCreate}>
              <Plus className="size-3.5" />
              新建技能
            </Button>
          </SettingsEmptyState>
        ) : (
          skills.map((sk) => (
            <SettingsRow
              key={sk.name}
              hoverable
              leading={
                <SettingsStatusMark
                  icon={<Sparkles className="text-info-foreground" />}
                  dot={!sk.disabled ? "success" : "muted"}
                />
              }
              title={<span className="font-mono">/{sk.name}</span>}
              badge={
                sk.plugin ? (
                  <SettingsBadge tone="neutral">插件 · {sk.plugin}</SettingsBadge>
                ) : null
              }
              description={sk.description || "未填写技能说明"}
              control={
                <div className="flex items-center gap-1.5">
                  <Switch
                    checked={!sk.disabled}
                    aria-label={`${sk.disabled ? "启用" : "停用"}技能 ${sk.name}`}
                    onCheckedChange={(enabled) => toggle(sk.name, !enabled)}
                  />
                  {!sk.plugin && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`编辑技能 ${sk.name}`}
                      title="编辑技能"
                      className="text-muted-foreground hover:text-foreground"
                      onClick={() => {
                        setIsNew(false);
                        setEditing({
                          name: sk.name,
                          description: sk.description,
                          content: sk.content,
                        });
                      }}
                    >
                      <Pencil className="size-3.5" />
                    </Button>
                  )}
                  {sk.builtin && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`删除技能 ${sk.name}`}
                      title="删除技能"
                      className="text-muted-foreground hover:text-error-foreground"
                      onClick={() => setDeletingSkill(sk.name)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  )}
                </div>
              }
            />
          ))
        )}
      </SettingsSection>

      <SettingsSection
        id="settings-skill-directories"
        title="额外技能目录"
        description="服务器上的目录，扫描其下一级子目录中的 SKILL.md。"
      >
        {settings.skillDirectories.map((dir) => (
          <SettingsRow
            key={dir}
            hoverable
            leading={
              <span className="inline-flex size-8 items-center justify-center rounded-lg border border-border/70 bg-muted/40 text-muted-foreground">
                <FolderOpen className="size-4" />
              </span>
            }
            title={<span className="block truncate font-mono text-xs">{dir}</span>}
            control={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`移除技能目录 ${dir}`}
                title="移除技能目录"
                className="text-muted-foreground hover:text-error-foreground"
                onClick={() =>
                  void updateSettings({
                    ...settings,
                    skillDirectories: settings.skillDirectories.filter((d) => d !== dir),
                  })
                }
              >
                <Trash2 className="size-3.5" />
              </Button>
            }
          />
        ))}

        <div className="flex flex-col gap-2 rounded-b-xl bg-muted/20 px-3 py-3 first:rounded-t-xl sm:flex-row sm:items-center sm:px-4">
          <Input
            className="min-w-0 flex-1 font-mono text-xs"
            value={newDir}
            onChange={(e) => setNewDir(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && newDir.trim()) {
                e.preventDefault();
                addDirectory();
              }
            }}
            aria-label="额外技能目录路径"
            placeholder="/path/to/skills"
          />
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            disabled={!newDir.trim()}
            onClick={addDirectory}
          >
            <Plus className="size-3.5" />
            添加
          </Button>
        </div>
      </SettingsSection>

      <FormDialog
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={isNew ? "新建技能" : `编辑技能 /${editing?.name}`}
        wide
      >
        {editing && (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <LabeledField label="名称（小写字母、数字、中划线）">
                <Input
                  className="font-mono text-xs"
                  value={editing.name}
                  disabled={!isNew}
                  onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                  placeholder="code-review"
                />
              </LabeledField>
              <LabeledField label="描述">
                <Input
                  value={editing.description}
                  onChange={(e) => setEditing({ ...editing, description: e.target.value })}
                  placeholder="这个技能做什么"
                />
              </LabeledField>
            </div>
            <LabeledField label="内容（Markdown，将注入到 Agent 上下文）">
              <Textarea
                rows={14}
                className="font-mono text-xs"
                value={editing.content}
                onChange={(e) => setEditing({ ...editing, content: e.target.value })}
                placeholder={"# 指南\n\n1. ...\n2. ..."}
              />
            </LabeledField>
            <SettingsDialogFooter>
              <Button variant="outline" size="sm" onClick={() => setEditing(null)}>
                取消
              </Button>
              <Button
                size="sm"
                disabled={!editing.name.trim()}
                onClick={() => {
                  if (!editing.name.trim()) return;
                  void saveSkill(
                    editing.name.trim(),
                    editing.description.trim(),
                    editing.content,
                  );
                  setEditing(null);
                }}
              >
                保存
              </Button>
            </SettingsDialogFooter>
          </>
        )}
      </FormDialog>

      <ConfirmDialog
        open={deletingSkill !== null}
        onOpenChange={(open) => !open && setDeletingSkill(null)}
        title="删除技能？"
        description={deletingSkill ? `将从服务器删除技能 /${deletingSkill}。` : ""}
        confirmLabel="删除"
        destructive
        onConfirm={() => {
          if (deletingSkill) void deleteSkill(deletingSkill);
          setDeletingSkill(null);
        }}
      />
    </SettingsPageContainer>
  );
}
