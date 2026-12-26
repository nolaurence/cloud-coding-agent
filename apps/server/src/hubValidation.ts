import {
  DEFAULT_MODEL_PROVIDER_ID,
  isReasoningEffort,
  normalizeContextWindowTokens,
  normalizeModelRefReasoning,
  type AppSettings,
  type ConnectorConfig,
  type Mem0Config,
  type ModelOption,
  type ModelRef,
  type Project,
} from "@cca/protocol";

export function normalizeMem0Settings(
  raw: Mem0Config | undefined,
  prev: Mem0Config | undefined,
): Mem0Config | undefined {
  if (raw === undefined) return prev;
  if (raw.topK !== undefined && (!Number.isInteger(raw.topK) || raw.topK < 1 || raw.topK > 20)) {
    throw new Error("Mem0 召回条数 topK 必须在 1~20 之间");
  }
  if (
    raw.scoreThreshold !== undefined &&
    (typeof raw.scoreThreshold !== "number" ||
      !Number.isFinite(raw.scoreThreshold) ||
      raw.scoreThreshold < 0 ||
      raw.scoreThreshold > 1)
  ) {
    throw new Error("Mem0 相似度阈值 scoreThreshold 必须在 0~1 之间");
  }
  const mode = raw.mode === "self_hosted" ? "self_hosted" : "cloud";
  const apiKey = raw.apiKey?.trim() || prev?.apiKey || undefined;
  return {
    enabled: Boolean(raw.enabled),
    mode,
    ...(raw.baseUrl?.trim() ? { baseUrl: raw.baseUrl.trim() } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(raw.orgId?.trim() ? { orgId: raw.orgId.trim() } : {}),
    ...(raw.projectId?.trim() ? { projectId: raw.projectId.trim() } : {}),
    ...(raw.agentId !== undefined ? { agentId: raw.agentId.trim() } : {}),
    ...(raw.topK !== undefined ? { topK: raw.topK } : {}),
    ...(raw.rerank !== undefined ? { rerank: Boolean(raw.rerank) } : {}),
    ...(raw.keywordSearch !== undefined ? { keywordSearch: Boolean(raw.keywordSearch) } : {}),
    ...(raw.scoreThreshold !== undefined ? { scoreThreshold: raw.scoreThreshold } : {}),
    ...(raw.profileEnabled !== undefined ? { profileEnabled: Boolean(raw.profileEnabled) } : {}),
  };
}

export function validateModelContextWindows(settings: AppSettings): void {
  for (const provider of settings.providers) {
    for (const model of provider.models) {
      const value: unknown = model.contextWindowTokens;
      if (value !== undefined && normalizeContextWindowTokens(value) === undefined) {
        throw new Error(`${model.name ?? (model.id || "未命名模型")} 的上下文 Token 必须是正整数`);
      }
    }
  }
}

export function validateModelRef(model: ModelRef, settings: AppSettings): void {
  if (model.providerId === DEFAULT_MODEL_PROVIDER_ID) return;
  const provider = settings.providers.find((candidate) => candidate.id === model.providerId);
  if (!provider) throw new Error("模型提供方不存在");
  if (!provider.models.some((candidate) => candidate.id === model.modelId)) {
    throw new Error("模型不存在");
  }
}

export function validateModelReasoningEffort(
  model: ModelRef,
  settings: AppSettings,
  modelOptions: readonly ModelOption[],
): void {
  validateModelRef(model, settings);
  const effort: unknown = model.reasoningEffort;
  if (effort === undefined) return;
  if (!isReasoningEffort(effort)) throw new Error("不支持的推理强度");

  const option = modelOptions.find(
    (candidate) =>
      candidate.ref.providerId === model.providerId && candidate.ref.modelId === model.modelId,
  );
  if (
    option?.supportedReasoningEfforts !== undefined &&
    !option.supportedReasoningEfforts.includes(effort)
  ) {
    throw new Error("当前模型不支持该推理强度");
  }
}

export function normalizeAndValidateConnectors(
  connectors: ConnectorConfig[],
  settings: AppSettings,
  projects: readonly Project[],
  modelOptions: readonly ModelOption[],
): ConnectorConfig[] {
  const ids = new Set<string>();
  const normalized: ConnectorConfig[] = [];
  for (const connector of connectors) {
    const id = connector.id.trim();
    const name = connector.name.trim();
    const appId = connector.appId.trim();
    const appSecret = connector.appSecret.trim();
    const projectId = (connector.projectId ?? "").trim();
    if (!id || ids.has(id)) throw new Error("连接器标识不能为空或重复");
    ids.add(id);
    if (!name) throw new Error("连接器名称必填");
    if (connector.platform !== "qq" && connector.platform !== "feishu") {
      throw new Error("不支持的连接器平台");
    }
    if (!appId || !appSecret) throw new Error(`${name} 的 App ID（AK）和 App Secret（AS）必填`);
    const ownerId = connector.ownerId?.trim();
    if (!ownerId) {
      throw new Error(`${name} 缺少所有者配置`);
    }
    if (connector.platform !== "qq") {
      const project = projects.find((candidate) => candidate.id === projectId);
      if (!project || project.ownerId !== ownerId) {
        throw new Error(`${name} 关联的工作区与所有者不匹配`);
      }
    }
    const model = normalizeModelRefReasoning(connector.model, modelOptions);
    if (
      !modelOptions.some(
        (option) =>
          option.ref.providerId === model.providerId && option.ref.modelId === model.modelId,
      )
    ) {
      throw new Error(`${name} 选择的模型不存在`);
    }
    validateModelReasoningEffort(model, settings, modelOptions);
    normalized.push({
      ...connector,
      id,
      name,
      preRelease: connector.preRelease === true,
      appId,
      appSecret,
      projectId,
      model,
      allowedUserIds: [
        ...new Set(connector.allowedUserIds?.map((value) => value.trim()).filter(Boolean) ?? []),
      ],
      ownerId,
    });
  }
  return normalized;
}
