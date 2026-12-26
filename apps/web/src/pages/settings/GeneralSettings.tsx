import { useEffect, useState } from "react";
import type { Mem0Config, Mem0Mode } from "@cca/protocol";
import { useApp } from "../../lib/store";
import { testBotMem0Connection } from "../../lib/botClient";
import { THEME_OPTIONS, useTheme, type ThemePreference } from "../../lib/theme";
import { getBrowserPwaEnvironment } from "../../lib/pwa";
import { ComposerModelPicker } from "../../components/ComposerModelPicker";
import { IosInstallGuideDialog } from "../../components/IosInstallPrompt";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { GitBindingsSettings } from "./GitBindingsSettings";

const DEFAULT_MEM0_CLOUD_URL = "https://api.mem0.ai";
const DEFAULT_MEM0_SELF_HOSTED_URL = "http://127.0.0.1:8888";

export function GeneralSettings() {
  const user = useApp((s) => s.user);
  const settings = useApp((s) => s.settings);
  const updateSettings = useApp((s) => s.updateSettings);
  const { theme, resolvedTheme, setTheme } = useTheme();
  const [pwaEnv] = useState(getBrowserPwaEnvironment);
  const [iosGuideOpen, setIosGuideOpen] = useState(false);
  const [updatingImageGeneration, setUpdatingImageGeneration] = useState(false);
  const [imageGenerationError, setImageGenerationError] = useState("");

  // Mem0 configuration form state (admin only)
  const [mem0Enabled, setMem0Enabled] = useState(false);
  const [mem0Mode, setMem0Mode] = useState<Mem0Mode>("cloud");
  const [mem0BaseUrl, setMem0BaseUrl] = useState(DEFAULT_MEM0_CLOUD_URL);
  const [mem0ApiKey, setMem0ApiKey] = useState("");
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
      setMem0BaseUrl(nextMode === "self_hosted" ? DEFAULT_MEM0_SELF_HOSTED_URL : DEFAULT_MEM0_CLOUD_URL);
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
      setMem0Notice({ ok: true, text: mem0.enabled ? "Mem0 配置已保存并生效" : "已保存（Mem0 当前未启用）" });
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

  return (
    <div className="flex flex-col gap-6">
      <section>
        <h2 className="mb-2.5 text-[15px] font-semibold tracking-tight text-foreground">外观</h2>
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3.5">
          <div>
            <div className="text-sm font-medium text-foreground">界面主题</div>
            <div className="text-xs text-muted-foreground">
              当前显示：{resolvedTheme === "dark" ? "深色" : "浅色"}
            </div>
          </div>
          <div className="w-36">
            <Select
              value={theme}
              onValueChange={(value) => setTheme(value as ThemePreference)}
            >
              <SelectTrigger className="w-full" aria-label="界面主题">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {THEME_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </section>

      <section>
        <h2 className="mb-2.5 text-[15px] font-semibold tracking-tight text-foreground">手机桌面应用</h2>
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-foreground">添加到主屏幕（iOS / PWA）</div>
            <div className="text-xs text-muted-foreground">
              {pwaEnv.isStandalone
                ? "当前已通过主屏幕独立应用模式运行"
                : "在 iPhone / iPad 的 Safari 中选择「分享 → 添加到主屏幕」，即可全屏启动"}
            </div>
          </div>
          {!pwaEnv.isStandalone && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setIosGuideOpen(true)}
            >
              查看添加步骤
            </Button>
          )}
        </div>
        <IosInstallGuideDialog
          open={iosGuideOpen}
          onOpenChange={setIosGuideOpen}
          isSafari={pwaEnv.isIosSafari}
          isSupportedBrowser={!pwaEnv.isIos || pwaEnv.isIosSupportedBrowser}
        />
      </section>

      <GitBindingsSettings />

      {user?.role === "admin" && (
        <section>
          <h2 className="mb-2.5 text-[15px] font-semibold tracking-tight text-foreground">默认模型</h2>
          <div className="flex flex-col gap-3 rounded-xl border border-border bg-card px-4 py-3.5 xl:flex-row xl:items-center xl:justify-between">
            <div>
              <div className="text-sm font-medium text-foreground">新会话默认使用的模型</div>
              <div className="text-xs text-muted-foreground">
                可在「模型」页添加 OpenAI / OpenAI Responses 协议的服务
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <ComposerModelPicker
                value={settings.defaultModel}
                side="bottom"
                onChange={(ref) => void updateSettings({ ...settings, defaultModel: ref })}
              />
            </div>
          </div>
        </section>
      )}

      {user?.role === "admin" && (
        <section>
          <h2 className="mb-2.5 text-[15px] font-semibold tracking-tight text-foreground">图片生成</h2>
          <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3.5">
            <div>
              <label htmlFor="image-generation-enabled" className="text-sm font-medium text-foreground">启用生图功能</label>
              <div id="image-generation-description" className="text-xs text-muted-foreground">
                使用 Codex 原生生图工具。自定义模型服务会把图片请求转到「模型」页配置的 GPT Image 模型；原生 Codex 账号使用 ChatGPT 生图能力。修改前请先停止正在运行的任务。
              </div>
            </div>
            <Switch
              id="image-generation-enabled"
              aria-describedby="image-generation-description"
              checked={settings.imageGenerationEnabled !== false}
              disabled={updatingImageGeneration}
              onCheckedChange={(checked) => void setImageGenerationEnabled(checked)}
            />
          </div>
          {imageGenerationError && (
            <p role="alert" className="mt-2 text-xs text-error-foreground">{imageGenerationError}</p>
          )}
        </section>
      )}

      {user?.role === "admin" && (
        <section>
          <h2 className="mb-2.5 text-[15px] font-semibold tracking-tight text-foreground">个人助手记忆（Mem0）</h2>
          <div className="flex flex-col gap-4 rounded-xl border border-border bg-card px-4 py-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <label htmlFor="mem0-enabled" className="text-sm font-medium text-foreground">启用 Mem0 语义记忆引擎</label>
                <div id="mem0-description" className="text-xs text-muted-foreground">
                  接入 Mem0 Cloud 或自托管 Mem0 服务，为个人助手提供语义向量召回与自动事实提炼；未启用或远端异常时自动使用本地四级记忆。
                </div>
              </div>
              <Switch
                id="mem0-enabled"
                aria-describedby="mem0-description"
                checked={mem0Enabled}
                onCheckedChange={setMem0Enabled}
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="mem0-mode">部署模式</Label>
                <Select
                  value={mem0Mode}
                  onValueChange={(value) => handleMem0ModeChange(value as Mem0Mode)}
                >
                  <SelectTrigger id="mem0-mode" className="w-full" aria-label="Mem0 部署模式">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="cloud">Mem0 Cloud (api.mem0.ai)</SelectItem>
                    <SelectItem value="self_hosted">自托管 Mem0 (Self-Hosted)</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="mem0-base-url">服务地址</Label>
                <Input
                  id="mem0-base-url"
                  value={mem0BaseUrl}
                  onChange={(e) => setMem0BaseUrl(e.target.value)}
                  placeholder={mem0Mode === "self_hosted" ? DEFAULT_MEM0_SELF_HOSTED_URL : DEFAULT_MEM0_CLOUD_URL}
                />
              </div>

              <div className="flex flex-col gap-1.5 sm:col-span-2">
                <Label htmlFor="mem0-api-key">
                  API Key {mem0Mode === "self_hosted" ? "（可选）" : "（必填）"}
                </Label>
                <Input
                  id="mem0-api-key"
                  type="password"
                  autoComplete="off"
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
              </div>

              {mem0Mode === "cloud" && (
                <>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="mem0-org-id">Org ID（可选）</Label>
                    <Input
                      id="mem0-org-id"
                      value={mem0OrgId}
                      onChange={(e) => setMem0OrgId(e.target.value)}
                      placeholder="留空使用默认组织"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="mem0-project-id">Project ID（可选）</Label>
                    <Input
                      id="mem0-project-id"
                      value={mem0ProjectId}
                      onChange={(e) => setMem0ProjectId(e.target.value)}
                      placeholder="留空使用默认项目"
                    />
                  </div>
                </>
              )}

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="mem0-agent-id">Agent ID（命名空间）</Label>
                <Input
                  id="mem0-agent-id"
                  value={mem0AgentId}
                  onChange={(e) => setMem0AgentId(e.target.value)}
                  placeholder="cca-personal-bot（留空跨应用共享）"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="mem0-top-k">每轮召回条数 (Top-K)</Label>
                <Input
                  id="mem0-top-k"
                  type="number"
                  min={1}
                  max={20}
                  value={mem0TopK}
                  onChange={(e) => setMem0TopK(e.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="mem0-threshold">相似度阈值（0~1，可选）</Label>
                <Input
                  id="mem0-threshold"
                  type="number"
                  min={0}
                  max={1}
                  step={0.05}
                  value={mem0Threshold}
                  onChange={(e) => setMem0Threshold(e.target.value)}
                  placeholder="留空不过滤，如 0.3"
                />
              </div>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <label htmlFor="mem0-profile" className="text-sm">常驻用户画像</label>
                <div className="text-xs text-muted-foreground">
                  每轮对话自动注入 Mem0 中的静态画像（身份与偏好）与近期动态，不依赖本轮提问内容。
                </div>
              </div>
              <Switch id="mem0-profile" checked={mem0ProfileEnabled} onCheckedChange={setMem0ProfileEnabled} />
            </div>

            {mem0Mode === "cloud" && (
              <>
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <label htmlFor="mem0-rerank" className="text-sm">召回重排序（Rerank）</label>
                    <div className="text-xs text-muted-foreground">
                      对召回结果二次重排以提升相关性，会略增加延迟。
                    </div>
                  </div>
                  <Switch id="mem0-rerank" checked={mem0Rerank} onCheckedChange={setMem0Rerank} />
                </div>
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <label htmlFor="mem0-keyword" className="text-sm">关键词混合检索</label>
                    <div className="text-xs text-muted-foreground">
                      在语义向量检索之外叠加关键词匹配，提高专有名词命中率。
                    </div>
                  </div>
                  <Switch id="mem0-keyword" checked={mem0KeywordSearch} onCheckedChange={setMem0KeywordSearch} />
                </div>
              </>
            )}

            {mem0Notice && (
              <p
                role="status"
                className={
                  mem0Notice.ok
                    ? "text-xs text-success-foreground"
                    : "text-xs text-error-foreground"
                }
              >
                {mem0Notice.text}
              </p>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={mem0Testing || mem0Saving}
                onClick={() => void handleTestMem0()}
              >
                {mem0Testing ? "测试中…" : "测试连接"}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={mem0Saving}
                onClick={() => void handleSaveMem0()}
              >
                {mem0Saving ? "保存中…" : "保存配置"}
              </Button>
            </div>
          </div>
        </section>
      )}

      <section>
        <h2 className="mb-2.5 text-[15px] font-semibold tracking-tight text-foreground">运行环境</h2>
        <div className="rounded-xl border border-border bg-card px-4 py-3.5 text-sm leading-6 text-muted-foreground">
          Agent 工具调用（读写文件、执行命令）由服务端自动批准并在服务器工作目录内执行，适合云端部署场景。
        </div>
      </section>

      <div>
        <Button variant="outline" onClick={() => location.reload()}>
          刷新页面
        </Button>
      </div>
    </div>
  );
}
