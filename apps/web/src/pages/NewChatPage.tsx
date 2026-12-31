import { useEffect, useMemo, useState } from "react";
import { ArrowLeftRight, FolderPlus, Loader2, PanelRightOpen } from "lucide-react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  DEFAULT_AGENT_RUNTIME,
  DEFAULT_MODEL_PROVIDER_ID,
  type AgentMode,
  type AgentRuntime,
  type ModelRef,
  type PermissionMode,
  type TurnAttachment,
} from "@cca/protocol";
import { useApp } from "../lib/store";
import { NEW_CHAT_DRAFT_KEY, threadComposerDraftKey } from "../lib/composerDrafts";
import {
  finalizeSentAttachments,
  restoreFailedAttachments,
  takeSentAttachments,
  type ComposerAttachment,
} from "../lib/composerAttachments";
import {
  registerOptimisticImagePreview,
  revokeOptimisticImagePreview,
} from "../lib/optimisticAttachments";
import { sortSidebarWorkspaces } from "../lib/workspaceOrder";
import { BrandLogo } from "../components/BrandLogo";
import { Composer } from "../components/Composer";
import { ComposerModelPicker } from "../components/ComposerModelPicker";
import { ComposerPermissionPicker } from "../components/ComposerPermissionPicker";
import { ComposerContextStrip } from "../components/chat/ComposerContextStrip";
import { RightPanel } from "../components/RightPanel";
import { WorkspacePicker } from "../components/WorkspacePicker";
import { WorkspaceSplitLayout } from "../components/WorkspaceSplitLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function NewChatPage() {
  const projects = useApp((s) => s.projects);
  const workspaceOrder = useApp((s) => s.workspaceOrder);
  const settings = useApp((s) => s.settings);
  const models = useApp((s) => s.models);
  const createWorkspace = useApp((s) => s.createWorkspace);
  const createThread = useApp((s) => s.createThread);
  const sendMessage = useApp((s) => s.sendMessage);
  const clearComposerDraft = useApp((s) => s.clearComposerDraft);
  const setComposerDraft = useApp((s) => s.setComposerDraft);
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const initialRuntime: AgentRuntime =
    searchParams.get("runtime") === "dsh"
      ? "dsh"
      : searchParams.get("runtime") === "codex"
        ? "codex"
        : DEFAULT_AGENT_RUNTIME;
  const [projectId, setProjectId] = useState<string>("");
  const [model, setModel] = useState<ModelRef | undefined>(undefined);
  const [runtime, setRuntime] = useState<AgentRuntime>(initialRuntime);
  const [agentMode, setAgentMode] = useState<AgentMode>("standard");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("full");
  const [creating, setCreating] = useState(false);
  const [workspaceName, setWorkspaceName] = useState("");
  const [workspaceError, setWorkspaceError] = useState("");
  const [runtimeError, setRuntimeError] = useState("");

  const orderedProjects = useMemo(
    () => sortSidebarWorkspaces(projects, workspaceOrder),
    [projects, workspaceOrder],
  );
  const isDshCompatibleProvider = (providerId: string) => {
    if (providerId === DEFAULT_MODEL_PROVIDER_ID) return false;
    const provider = settings?.providers.find((candidate) => candidate.id === providerId);
    return Boolean(provider && provider.type !== "azure");
  };

  const firstDshModel = useMemo(
    () => models.find((option) => isDshCompatibleProvider(option.ref.providerId)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [models, settings?.providers],
  );

  const effectiveProject =
    orderedProjects.find((project) => project.id === projectId) ?? orderedProjects[0];
  const effectiveProjectId = effectiveProject?.id ?? "";
  const effectiveModel = useMemo<ModelRef | undefined>(() => {
    if (runtime !== "dsh") return model ?? settings?.defaultModel;
    if (model && isDshCompatibleProvider(model.providerId)) return model;
    if (settings?.defaultModel && isDshCompatibleProvider(settings.defaultModel.providerId)) {
      return settings.defaultModel;
    }
    return firstDshModel
      ? { ...firstDshModel.ref, reasoningEffort: firstDshModel.defaultReasoningEffort }
      : undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtime, model, settings?.defaultModel, settings?.providers, firstDshModel]);
  const effectiveProjectName = effectiveProject?.name ?? "";
  const hasWorkspace = Boolean(effectiveProjectId);
  const panelOpen = useApp((s) => s.workspacePanelOpen);
  const setPanelOpen = useApp((s) => s.setWorkspacePanelOpen);
  const panelPlacement = useApp((s) => s.panelPlacement);
  const setPanelPlacement = useApp((s) => s.setPanelPlacement);

  useEffect(() => {
    if (!hasWorkspace && panelOpen) setPanelOpen(false);
  }, [hasWorkspace, panelOpen, setPanelOpen]);

  /** DSH 只能使用应用侧配置的自定义模型服务，切到 DSH 时自动落到第一个可用模型。 */
  const selectRuntime = (next: AgentRuntime) => {
    setRuntime(next);
    if (searchParams.get("runtime")) {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete("runtime");
      setSearchParams(nextParams, { replace: true });
    }
    setRuntimeError("");
    if (next !== "dsh") return;
    const current = model ?? settings?.defaultModel;
    if (current && isDshCompatibleProvider(current.providerId)) return;
    if (!firstDshModel) {
      setRuntimeError("DSH 引擎需要先在「设置 → 模型」中配置自定义模型");
      return;
    }
    setModel({
      ...firstDshModel.ref,
      reasoningEffort: firstDshModel.defaultReasoningEffort,
    });
  };

  const selectModel = (next: ModelRef) => {
    setModel(next);
    setRuntimeError("");
  };

  const dshModelIssue = (): string => {
    if (runtime !== "dsh") return "";
    if (!effectiveModel) return "DSH 引擎需要选择已配置的模型服务";
    if (effectiveModel.providerId === DEFAULT_MODEL_PROVIDER_ID) {
      return "DSH 引擎不能使用 Codex 内置模型，请选择自定义模型服务";
    }
    const provider = settings?.providers.find((candidate) => candidate.id === effectiveModel.providerId);
    if (!provider) return "DSH 引擎使用的模型提供方不存在";
    if (provider.type === "azure") {
      return "DSH 引擎暂不支持 Azure 模型提供方，请改用 OpenAI 兼容或 Anthropic 提供方";
    }
    return "";
  };

  const onSend = async (
    text: string,
    attachments: TurnAttachment[],
    sentDraftAttachments: readonly ComposerAttachment[] = [],
  ) => {
    if (!effectiveProjectId || creating) return;
    const issue = dshModelIssue();
    if (issue) {
      setRuntimeError(issue);
      return;
    }
    setRuntimeError("");
    setCreating(true);
    const rawDraftText = useApp.getState().composerDrafts[NEW_CHAT_DRAFT_KEY] ?? text;
    try {
      // 先仅创建会话元数据并立刻跳转，首条消息以乐观方式直接显示在新会话对话流中。
      const thread = await createThread(
        effectiveProjectId,
        effectiveModel,
        agentMode,
        permissionMode,
        undefined,
        runtime,
      );
      const registeredImageIds: string[] = [];
      for (const item of sentDraftAttachments) {
        if (item.kind === "image" && item.uploaded?.imageId) {
          registerOptimisticImagePreview(item.uploaded.imageId, item.file);
          registeredImageIds.push(item.uploaded.imageId);
        }
      }
      clearComposerDraft(NEW_CHAT_DRAFT_KEY, rawDraftText);
      takeSentAttachments(NEW_CHAT_DRAFT_KEY, sentDraftAttachments);

      const targetDraftKey = threadComposerDraftKey(thread.id);
      const sending = sendMessage(thread.id, text, attachments);
      void sending.then(
        () => {
          finalizeSentAttachments(sentDraftAttachments);
        },
        (sendError) => {
          for (const imageId of registeredImageIds) {
            revokeOptimisticImagePreview(imageId);
          }
          if (!useApp.getState().composerDrafts[targetDraftKey]) {
            setComposerDraft(targetDraftKey, rawDraftText);
          }
          restoreFailedAttachments(
            targetDraftKey,
            sentDraftAttachments,
            sendError instanceof Error ? sendError.message : undefined,
          );
        },
      );
      navigate(`/thread/${thread.id}`);
    } catch (error) {
      setRuntimeError(error instanceof Error ? error.message : "创建会话失败");
    } finally {
      setCreating(false);
    }
  };

  const onCreateWorkspace = async () => {
    const name = workspaceName.trim();
    if (creating || !name) return;
    setCreating(true);
    setWorkspaceError("");
    try {
      const workspace = await createWorkspace(name);
      setProjectId(workspace.id);
      setWorkspaceName("");
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : "创建工作区失败");
    } finally {
      setCreating(false);
    }
  };

  return (
    <WorkspaceSplitLayout
      panelAvailable={hasWorkspace}
      panelOpen={panelOpen}
      panelPlacement={panelPlacement}
      panelKey={`workspace-${effectiveProjectId}`}
      panel={
        <RightPanel
          key={effectiveProjectId}
          threadId={`workspace-${effectiveProjectId}`}
          projectId={effectiveProjectId}
          hasSession={false}
          panelVisible={panelOpen}
          onClose={() => setPanelOpen(false)}
        />
      }
    >
      {hasWorkspace && (
        <header className="hidden h-[var(--workspace-topbar-height)] shrink-0 items-center justify-end gap-1 border-b border-transparent bg-background px-5 md:flex">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={panelOpen ? "收起工作区面板" : "打开工作区面板"}
            title={panelOpen ? "收起工作区面板" : "打开工作区面板"}
            aria-controls="thread-workspace-panel"
            aria-expanded={panelOpen}
            className={panelOpen ? "bg-accent text-foreground" : "text-muted-foreground"}
            onClick={() => setPanelOpen(!panelOpen)}
          >
            <PanelRightOpen className="h-4 w-4" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="互换对话区与工作区位置"
            title={panelPlacement === "right" ? "将工作区移到左侧" : "将工作区移到右侧"}
            className="text-muted-foreground"
            onClick={() => setPanelPlacement(panelPlacement === "right" ? "left" : "right")}
          >
            <ArrowLeftRight className="h-4 w-4" />
          </Button>
        </header>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto md:[scrollbar-gutter:stable]">
        <div className="flex min-h-full w-full flex-col justify-center px-3 py-6 pb-[max(2rem,env(safe-area-inset-bottom))] sm:px-4 sm:py-10">
          <div className="chat-content-lane">
          <div className="mb-6 text-center sm:mb-7">
            <BrandLogo className="mx-auto mb-3 h-9 w-9 sm:mb-3.5 sm:h-10 sm:w-10" />
            {orderedProjects.length > 0 && effectiveProjectName ? (
              <h1 className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1 text-[20px] font-medium leading-[1.4] tracking-[-0.02em] text-label-1 sm:text-[24px]">
                <span>我们应该在</span>
                <WorkspacePicker
                  projects={orderedProjects}
                  value={effectiveProjectId}
                  onChange={setProjectId}
                  disabled={creating}
                />
                <span>中做些什么？</span>
              </h1>
            ) : (
              <h1 className="text-[20px] font-medium leading-[1.4] tracking-[-0.02em] text-label-1 sm:text-[24px]">
                今天要处理什么？
              </h1>
            )}
          </div>
          {orderedProjects.length === 0 ? (
            <form
              className="mx-auto w-full max-w-sm rounded-xl border border-border bg-card p-5 shadow-sm"
              onSubmit={(event) => {
                event.preventDefault();
                void onCreateWorkspace();
              }}
            >
              <div className="mb-4 text-center">
                <FolderPlus className="mx-auto mb-2 h-5 w-5 text-muted-foreground" />
                <h2 className="text-sm font-medium">创建你的第一个工作区</h2>
                <p className="mt-1 text-xs text-muted-foreground">工作区文件会与其他用户完全隔离</p>
              </div>
              <Input
                value={workspaceName}
                onChange={(event) => setWorkspaceName(event.target.value)}
                placeholder="工作区名称"
                aria-label="工作区名称"
                maxLength={80}
                autoFocus
                disabled={creating}
              />
              {workspaceError && <p className="mt-2 text-xs text-destructive">{workspaceError}</p>}
              <Button className="mt-3 w-full" type="submit" disabled={creating || !workspaceName.trim()}>
                {creating && <Loader2 className="animate-spin" />}
                创建工作区
              </Button>
            </form>
          ) : (
            <Composer
              draftKey={NEW_CHAT_DRAFT_KEY}
              projectId={effectiveProjectId}
              running={creating}
              onSend={(text, attachments, sentDraftAttachments) =>
                onSend(text, attachments, sentDraftAttachments)
              }
              autoFocus
              placeholder="想问什么都可以。@ 引用文件，/ 使用技能"
              footerError={runtimeError || undefined}
              leadingControls={
                permissionMode !== "full" ? (
                  <ComposerPermissionPicker
                    value={permissionMode}
                    onChange={setPermissionMode}
                    runtime={runtime}
                    disabled={creating}
                  />
                ) : undefined
              }
              footerControls={
                <ComposerModelPicker
                  value={effectiveModel}
                  onChange={selectModel}
                  runtime={runtime}
                  onRuntimeChange={selectRuntime}
                  showRuntimeRail
                  disabled={creating}
                  agentMode={agentMode}
                  onAgentModeChange={setAgentMode}
                  permissionMode={permissionMode}
                  onPermissionModeChange={setPermissionMode}
                />
              }
              contextStrip={
                <ComposerContextStrip
                  projectId={effectiveProjectId}
                  projectName={effectiveProjectName}
                  runtime={runtime}
                  onToggleRuntime={selectRuntime}
                />
              }
            />
          )}
          </div>
        </div>
      </div>
    </WorkspaceSplitLayout>
  );
}
