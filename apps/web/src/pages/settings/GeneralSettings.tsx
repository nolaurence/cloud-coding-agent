import { useEffect, useState } from "react";
import { Eye, EyeOff, Loader2, RefreshCw, Smartphone } from "lucide-react";
import type { Mem0Config, Mem0Mode } from "@cca/protocol";
import { useApp } from "../../lib/store";
import { testBotMem0Connection } from "../../lib/botClient";
import { useTheme } from "../../lib/theme";
import { getBrowserPwaEnvironment } from "../../lib/pwa";
import { ComposerModelPicker } from "../../components/ComposerModelPicker";
import { IosInstallGuideDialog } from "../../components/IosInstallPrompt";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { GitBindingsSettings } from "./GitBindingsSettings";
import { SettingsThemeSelector } from "./SettingsThemeSelector";
import {
  SettingsAdvancedFold,
  SettingsBadge,
  SettingsNotice,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsPrimitives";

const DEFAULT_MEM0_CLOUD_URL = "https://api.mem0.ai";
const DEFAULT_MEM0_SELF_HOSTED_URL = "http://127.0.0.1:8888";
const MEM0_ADVANCED_TARGET_IDS = ["settings-mem0-advanced"] as const;

export function GeneralSettings() {
  const user = useApp((s) => s.user);
  const settings = useApp((s) => s.settings);
  const updateSettings = useApp((s) => s.updateSettings);
  const { theme, resolvedTheme, setTheme } = useTheme();
  const [pwaEnv] = useState(getBrowserPwaEnvironment);
  const [iosGuideOpen, setIosGuideOpen] = useState(false);
  const [updatingImageGeneration, setUpdatingImageGeneration] = useState(false);
  const [imageGenerationError, setImageGenerationError] = useState("");

  // Mem0 配置表单状态（仅管理员可见）
  const [mem0Enabled, setMem0Enabled] = useState(false);
  const [mem0Mode, setMem0Mode] = useState<Mem0Mode>("cloud");
  const [mem0BaseUrl, setMem0BaseUrl] = useState(DEFAULT_MEM0_CLOUD_URL);
  const [mem0ApiKey, setMem0ApiKey] = useState("");
  const [mem0KeyVisible, setMem0KeyVisible] = useState(false);
  const [mem0OrgId, setMem0OrgId] = useState("");
  const [mem0ProjectId, setMem0ProjectId] = useState("");
  const [mem0AgentId, setMem0AgentId] = useState("cca-personal-bot");
  const [mem0TopK, setMem0TopK] = useState("6");
  const [mem0Rerank, setMem0Rerank] = useState(false);
  const [mem0KeywordSearch, setMem0KeywordSearch] = useState(false);
  const [mem0Threshold, setMem0Threshold] = useState("");
  const [mem0ProfileEnabled, setMem0ProfileEnabled] = useState(true);
  const [mem0Saving, setMem0Saving] = useState(false);
  const [mem0Testing, setMem0Testing] = useState(false);
  const [mem0Notice, setMem0Notice] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    const cfg = settings?.mem0;
    if (!cfg) return;
    const mode: Mem0Mode = cfg.mode === "self_hosted" ? "self_hosted" : "cloud";
    setMem0Enabled(Boolean(cfg.enabled));
    setMem0Mode(mode);
    setMem0BaseUrl(
      cfg.baseUrl || (mode === "self_hosted" ? DEFAULT_MEM0_SELF_HOSTED_URL : DEFAULT_MEM0_CLOUD_URL),
    );
    setMem0ApiKey("");
    setMem0OrgId(cfg.orgId ?? "");
    setMem0ProjectId(cfg.projectId ?? "");
    setMem0AgentId(cfg.agentId ?? "cca-personal-bot");
    setMem0TopK(String(cfg.topK ?? 6));
    setMem0Rerank(Boolean(cfg.rerank));
    setMem0KeywordSearch(Boolean(cfg.keywordSearch));
    setMem0Threshold(cfg.scoreThreshold !== undefined ? String(cfg.scoreThreshold) : "");
    setMem0ProfileEnabled(cfg.profileEnabled !== false);
  }, [settings?.mem0]);

  if (!settings) return null;

  const hasSavedMem0Key = Boolean(settings.mem0?.apiKey);

  const buildMem0Payload = (): Mem0Config => {
    const parsedTopK = Number.parseInt(mem0TopK, 10);
    const topK = Number.isFinite(parsedTopK) ? Math.max(1, Math.min(20, parsedTopK)) : 6;
    const parsedThreshold = Number.parseFloat(mem0Threshold);
    const scoreThreshold = Number.isFinite(parsedThreshold)
      ? Math.max(0, Math.min(1, parsedThreshold))
      : undefined;
    return {
      enabled: mem0Enabled,
      mode: mem0Mode,
      ...(mem0BaseUrl.trim() ? { baseUrl: mem0BaseUrl.trim() } : {}),
      ...(mem0ApiKey.trim() ? { apiKey: mem0ApiKey.trim() } : {}),
      ...(mem0Mode === "cloud" && mem0OrgId.trim() ? { orgId: mem0OrgId.trim() } : {}),
      ...(mem0Mode === "cloud" && mem0ProjectId.trim() ? { projectId: mem0ProjectId.trim() } : {}),
      agentId: mem0AgentId.trim(),
      topK,
      profileEnabled: mem0ProfileEnabled,
      ...(mem0Mode === "cloud" ? { rerank: mem0Rerank, keywordSearch: mem0KeywordSearch } : {}),
      ...(scoreThreshold !== undefined ? { scoreThreshold } : {}),
    };
  };

  const handleMem0ModeChange = (nextMode: Mem0Mode) => {
    setMem0Mode(nextMode);
    const current = mem0BaseUrl.trim();
    if (
      !current ||
      current === DEFAULT_MEM0_CLOUD_URL ||
      current === DEFAULT_MEM0_SELF_HOSTED_URL
    ) {
      setMem0BaseUrl(
        nextMode === "self_hosted" ? DEFAULT_MEM0_SELF_HOSTED_URL : DEFAULT_MEM0_CLOUD_URL,
      );
    }
  };

  const handleSaveMem0 = async () => {
    if (mem0Saving) return;
    setMem0Saving(true);
    setMem0Notice(null);
    try {
      const mem0 = buildMem0Payload();
      await updateSettings({ ...settings, mem0 });
      setMem0ApiKey("");
      setMem0Notice({
        ok: true,
        text: mem0.enabled ? "Mem0 配置已保存并生效" : "已保存（Mem0 当前未启用）",
      });
    } catch (error) {
      setMem0Notice({
        ok: false,
        text: error instanceof Error ? error.message : "保存 Mem0 配置失败",
      });
    } finally {
      setMem0Saving(false);
    }
  };

  const handleTestMem0 = async () => {
    if (mem0Testing) return;
    setMem0Testing(true);
    setMem0Notice(null);
    try {
      const res = await testBotMem0Connection({ ...buildMem0Payload(), enabled: true });
      setMem0Notice({ ok: res.ok, text: res.message });
    } catch (error) {
      setMem0Notice({
        ok: false,
        text: error instanceof Error ? error.message : "测试连接失败",
      });
    } finally {
      setMem0Testing(false);
    }
  };

  const setImageGenerationEnabled = async (imageGenerationEnabled: boolean) => {
    if (updatingImageGeneration) return;
    setUpdatingImageGeneration(true);
    setImageGenerationError("");
    try {
      await updateSettings({ ...settings, imageGenerationEnabled });
    } catch (error) {
      setImageGenerationError(error instanceof Error ? error.message : "修改生图设置失败");
    } finally {
      setUpdatingImageGeneration(false);
    }
  };

  const mem0AdvancedSummary = [
    `Top-K ${mem0TopK || "6"}`,
    mem0Threshold.trim() ? `阈值 ${mem0Threshold.trim()}` : null,
    mem0Mode === "cloud" && mem0Rerank ? "Rerank" : null,
    mem0Mode === "cloud" && mem0KeywordSearch ? "混合检索" : null,
    mem0AgentId.trim() ? mem0AgentId.trim() : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <SettingsPageContainer>
      {/* 外观：对齐 T3 Code ThemeSettings 三模式线框选择卡片 */}
      <SettingsSection
        id="settings-appearance"
        title="外观"
        description={`选择界面配色方案，当前显示：${resolvedTheme === "dark" ? "深色" : "浅色"}。`}
        variant="plain"
      >
        <SettingsThemeSelector
          theme={theme}
          resolvedTheme={resolvedTheme}
          onSelect={setTheme}
        />
      </SettingsSection>

      {/* 手机桌面应用：对齐 T3 Code MobileAppSettingsRow */}
      <SettingsSection id="settings-pwa" title="手机桌面应用">
        <SettingsRow
          leading={
            <span className="inline-flex size-8 items-center justify-center rounded-lg border border-border/70 bg-muted/40 text-foreground/80">
              <Smartphone className="size-4" />
            </span>
          }
          title="添加到主屏幕（iOS / PWA）"
          badge={
            pwaEnv.isStandalone ? (
              <SettingsBadge tone="success">独立应用模式</SettingsBadge>
            ) : null
          }
          description={
            pwaEnv.isStandalone
              ? "当前已通过主屏幕独立应用模式运行。"
              : "在 iPhone / iPad 的 Safari 中选择「分享 → 添加到主屏幕」，即可全屏启动。"
          }
          control={
            !pwaEnv.isStandalone ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setIosGuideOpen(true)}
              >
                查看添加步骤
              </Button>
            ) : null
          }
        />
      </SettingsSection>

      <IosInstallGuideDialog
        open={iosGuideOpen}
        onOpenChange={setIosGuideOpen}
        isSafari={pwaEnv.isIosSafari}
        isSupportedBrowser={!pwaEnv.isIos || pwaEnv.isIosSupportedBrowser}
      />

      {/* 代码托管账户：对齐 T3 Code SourceControlSettings */}
      <GitBindingsSettings />

      {/* 管理员默认模型与生图设置 */}
      {user?.role === "admin" && (
        <SettingsSection
          title="模型与能力"
          description="配置新会话默认模型及 Codex 原生图片生成能力。"
        >
          <SettingsRow
            id="settings-default-model"
            title="默认模型"
            description="新会话默认使用的模型，可在「模型」页添加 OpenAI / OpenAI Responses 协议的服务。"
            control={
              <ComposerModelPicker
                value={settings.defaultModel}
                side="bottom"
                onChange={(ref) => void updateSettings({ ...settings, defaultModel: ref })}
              />
            }
          />
          <SettingsRow
            id="settings-image-generation"
            title={
              <label htmlFor="image-generation-enabled" className="cursor-pointer">
                启用生图功能
              </label>
            }
            description={
              <span id="image-generation-description">
                使用 Codex 原生生图工具。自定义模型服务会把图片请求转到「模型」页配置的 GPT
                Image 模型；原生 Codex 账号使用 ChatGPT 生图能力。修改前请先停止正在运行的任务。
              </span>
            }
            status={
              imageGenerationError ? (
                <span role="alert" className="text-error-foreground">
                  {imageGenerationError}
                </span>
              ) : null
            }
            control={
              <Switch
                id="image-generation-enabled"
                aria-describedby="image-generation-description"
                checked={settings.imageGenerationEnabled !== false}
                disabled={updatingImageGeneration}
                onCheckedChange={(checked) => void setImageGenerationEnabled(checked)}
              />
            }
          />
        </SettingsSection>
      )}

      {/* 个人助手记忆（Mem0）：行式分组 + T3 风格高级折叠区 */}
      {user?.role === "admin" && (
        <SettingsSection
          id="settings-mem0"
          title="个人助手记忆（Mem0）"
          titleAction={
            <SettingsBadge tone={mem0Enabled ? "success" : "neutral"}>
              {mem0Enabled ? "已启用" : "未启用"}
            </SettingsBadge>
          }
          description="接入 Mem0 Cloud 或自托管 Mem0 服务，为个人助手提供语义向量召回与自动事实提炼；未启用或远端异常时自动使用本地四级记忆。"
        >
          <SettingsRow
            title={
              <label htmlFor="mem0-enabled" className="cursor-pointer">
                启用 Mem0 语义记忆引擎
              </label>
            }
            description={
              <span id="mem0-description">
                开启后个人助手将向配置的 Mem0 服务写入并检索跨对话长期记忆。
              </span>
            }
            control={
              <Switch
                id="mem0-enabled"
                aria-describedby="mem0-description"
                checked={mem0Enabled}
                onCheckedChange={setMem0Enabled}
              />
            }
          />

          <SettingsRow
            title={<label htmlFor="mem0-mode">部署模式</label>}
            description="选择 Mem0 官方云服务或自托管实例。"
            control={
              <div className="w-full sm:w-56">
                <Select
                  value={mem0Mode}
                  onValueChange={(value) => handleMem0ModeChange(value as Mem0Mode)}
                >
                  <SelectTrigger
                    id="mem0-mode"
                    size="sm"
                    className="w-full"
                    aria-label="Mem0 部署模式"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="cloud">Mem0 Cloud (api.mem0.ai)</SelectItem>
                    <SelectItem value="self_hosted">自托管 Mem0 (Self-Hosted)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            }
          />

          <SettingsRow
            title={<label htmlFor="mem0-base-url">服务地址</label>}
            description="Mem0 REST API 基础 URL。"
            control={
              <Input
                id="mem0-base-url"
                className="w-full font-mono text-xs sm:w-72"
                value={mem0BaseUrl}
                onChange={(e) => setMem0BaseUrl(e.target.value)}
                placeholder={
                  mem0Mode === "self_hosted"
                    ? DEFAULT_MEM0_SELF_HOSTED_URL
                    : DEFAULT_MEM0_CLOUD_URL
                }
              />
            }
          />

          <SettingsRow
            title={
              <label htmlFor="mem0-api-key">
                API Key {mem0Mode === "self_hosted" ? "（可选）" : "（必填）"}
              </label>
            }
            badge={
              hasSavedMem0Key ? <SettingsBadge tone="success">已保存</SettingsBadge> : null
            }
            description={
              hasSavedMem0Key
                ? "留空将保持服务端已保存的密钥不变。"
                : mem0Mode === "cloud"
                  ? "在 Mem0 控制台生成的项目密钥。"
                  : "仅在自托管实例开启鉴权时填写。"
            }
            control={
              <div className="relative w-full sm:w-72">
                <Input
                  id="mem0-api-key"
                  type={mem0KeyVisible ? "text" : "password"}
                  autoComplete="off"
                  className="pr-9 font-mono text-xs"
                  value={mem0ApiKey}
                  onChange={(e) => setMem0ApiKey(e.target.value)}
                  placeholder={
                    hasSavedMem0Key
                      ? "已保存密钥，留空保持不变"
                      : mem0Mode === "cloud"
                        ? "m0-..."
                        : "如自托管开启鉴权则填写"
                  }
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={mem0KeyVisible ? "隐藏 API Key" : "显示 API Key"}
                  className="absolute top-1/2 right-1 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  onClick={() => setMem0KeyVisible((visible) => !visible)}
                >
                  {mem0KeyVisible ? (
                    <EyeOff className="size-3.5" />
                  ) : (
                    <Eye className="size-3.5" />
                  )}
                </Button>
              </div>
            }
          />

          <SettingsRow
            title={
              <label htmlFor="mem0-profile" className="cursor-pointer">
                常驻用户画像
              </label>
            }
            description="每轮对话自动注入 Mem0 中的静态画像（身份与偏好）与近期动态，不依赖本轮提问内容。"
            control={
              <Switch
                id="mem0-profile"
                checked={mem0ProfileEnabled}
                onCheckedChange={setMem0ProfileEnabled}
              />
            }
          />

          <SettingsAdvancedFold
            label="高级检索与命名空间"
            summary={mem0AdvancedSummary}
            targetIds={MEM0_ADVANCED_TARGET_IDS}
          >
            {mem0Mode === "cloud" && (
              <>
                <SettingsRow
                  title={<label htmlFor="mem0-org-id">Org ID（可选）</label>}
                  description="留空使用默认组织。"
                  control={
                    <Input
                      id="mem0-org-id"
                      className="w-full font-mono text-xs sm:w-64"
                      value={mem0OrgId}
                      onChange={(e) => setMem0OrgId(e.target.value)}
                      placeholder="留空使用默认组织"
                    />
                  }
                />
                <SettingsRow
                  title={<label htmlFor="mem0-project-id">Project ID（可选）</label>}
                  description="留空使用默认项目。"
                  control={
                    <Input
                      id="mem0-project-id"
                      className="w-full font-mono text-xs sm:w-64"
                      value={mem0ProjectId}
                      onChange={(e) => setMem0ProjectId(e.target.value)}
                      placeholder="留空使用默认项目"
                    />
                  }
                />
              </>
            )}

            <SettingsRow
              title={<label htmlFor="mem0-agent-id">Agent ID（命名空间）</label>}
              description="用于隔离记忆命名空间，留空则跨应用共享。"
              control={
                <Input
                  id="mem0-agent-id"
                  className="w-full font-mono text-xs sm:w-64"
                  value={mem0AgentId}
                  onChange={(e) => setMem0AgentId(e.target.value)}
                  placeholder="cca-personal-bot（留空跨应用共享）"
                />
              }
            />

            <SettingsRow
              title={<label htmlFor="mem0-top-k">每轮召回条数 (Top-K)</label>}
              description="单次对话最多召回的记忆条数（1–20）。"
              control={
                <Input
                  id="mem0-top-k"
                  type="number"
                  min={1}
                  max={20}
                  className="w-full font-mono text-xs tabular-nums sm:w-28"
                  value={mem0TopK}
                  onChange={(e) => setMem0TopK(e.target.value)}
                />
              }
            />

            <SettingsRow
              title={<label htmlFor="mem0-threshold">相似度阈值（0~1，可选）</label>}
              description="低于该阈值的召回结果将被过滤，留空则不过滤。"
              control={
                <Input
                  id="mem0-threshold"
                  type="number"
                  min={0}
                  max={1}
                  step={0.05}
                  className="w-full font-mono text-xs tabular-nums sm:w-36"
                  value={mem0Threshold}
                  onChange={(e) => setMem0Threshold(e.target.value)}
                  placeholder="如 0.3"
                />
              }
            />

            {mem0Mode === "cloud" && (
              <>
                <SettingsRow
                  title={
                    <label htmlFor="mem0-rerank" className="cursor-pointer">
                      召回重排序（Rerank）
                    </label>
                  }
                  description="对召回结果二次重排以提升相关性，会略增加延迟。"
                  control={
                    <Switch
                      id="mem0-rerank"
                      checked={mem0Rerank}
                      onCheckedChange={setMem0Rerank}
                    />
                  }
                />
                <SettingsRow
                  title={
                    <label htmlFor="mem0-keyword" className="cursor-pointer">
                      关键词混合检索
                    </label>
                  }
                  description="在语义向量检索之外叠加关键词匹配，提高专有名词命中率。"
                  control={
                    <Switch
                      id="mem0-keyword"
                      checked={mem0KeywordSearch}
                      onCheckedChange={setMem0KeywordSearch}
                    />
                  }
                />
              </>
            )}
          </SettingsAdvancedFold>

          <div className="flex flex-col gap-3 rounded-b-xl bg-muted/25 px-3 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-4">
            <div className="min-w-0 flex-1">
              {mem0Notice ? (
                <SettingsNotice
                  tone={mem0Notice.ok ? "success" : "error"}
                  className="py-1.5"
                >
                  {mem0Notice.text}
                </SettingsNotice>
              ) : (
                <p className="text-xs text-muted-foreground">
                  修改后点击「保存配置」生效，可先「测试连接」验证凭据与网络连通性。
                </p>
              )}
            </div>
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={mem0Testing || mem0Saving}
                onClick={() => void handleTestMem0()}
              >
                {mem0Testing ? <Loader2 className="size-3.5 animate-spin" /> : null}
                {mem0Testing ? "测试中…" : "测试连接"}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={mem0Saving}
                onClick={() => void handleSaveMem0()}
              >
                {mem0Saving ? <Loader2 className="size-3.5 animate-spin" /> : null}
                {mem0Saving ? "保存中…" : "保存配置"}
              </Button>
            </div>
          </div>
        </SettingsSection>
      )}

      {/* 运行环境与界面维护 */}
      <SettingsSection id="settings-runtime" title="运行环境">
        <SettingsRow
          title="服务端工具执行策略"
          badge={<SettingsBadge tone="info">云端自动批准</SettingsBadge>}
          description="Agent 工具调用（读写文件、执行命令）由服务端自动批准并在服务器工作目录内执行，适合云端部署场景。"
        />
        <SettingsRow
          title="重新加载界面"
          description="刷新当前浏览器页面以重新同步前端资源与实时连接状态。"
          control={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => location.reload()}
            >
              <RefreshCw className="size-3.5" />
              刷新页面
            </Button>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
