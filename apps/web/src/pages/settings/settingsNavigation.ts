export type SettingsNavPath =
  | "general"
  | "archived"
  | "providers"
  | "connectors"
  | "mcp"
  | "users";

export interface SettingsNavItem {
  readonly to: SettingsNavPath;
  readonly label: string;
}

export interface SettingsNavGroup {
  readonly id: string;
  readonly heading: string;
  readonly headingHidden?: boolean;
  readonly adminOnly?: boolean;
  readonly items: readonly SettingsNavItem[];
}

export interface SettingsSearchItem {
  readonly id: string;
  readonly title: string;
  readonly section: string;
  readonly to: `/settings/${SettingsNavPath}`;
  readonly targetId?: string;
  readonly keywords: readonly string[];
  readonly adminOnly?: boolean;
}

export const SETTINGS_ROUTE_LABELS: Readonly<Record<SettingsNavPath, string>> = {
  general: "通用",
  archived: "归档对话",
  providers: "模型",
  connectors: "连接器",
  mcp: "MCP 服务器",
  users: "用户管理",
};

const ALL_SETTINGS_NAV_GROUPS: readonly SettingsNavGroup[] = [
  {
    id: "preferences",
    heading: "偏好设置",
    headingHidden: true,
    items: [
      { to: "general", label: SETTINGS_ROUTE_LABELS.general },
      { to: "archived", label: SETTINGS_ROUTE_LABELS.archived },
    ],
  },
  {
    id: "agents",
    heading: "智能体与集成",
    adminOnly: true,
    items: [
      { to: "providers", label: SETTINGS_ROUTE_LABELS.providers },
      { to: "connectors", label: SETTINGS_ROUTE_LABELS.connectors },
      { to: "mcp", label: SETTINGS_ROUTE_LABELS.mcp },
    ],
  },
  {
    id: "admin",
    heading: "系统管理",
    adminOnly: true,
    items: [{ to: "users", label: SETTINGS_ROUTE_LABELS.users }],
  },
];

export function getSettingsNavGroups(isAdmin: boolean): readonly SettingsNavGroup[] {
  return isAdmin
    ? ALL_SETTINGS_NAV_GROUPS
    : ALL_SETTINGS_NAV_GROUPS.filter((group) => !group.adminOnly);
}

export function getSettingsSectionLabel(pathname: string): string {
  const match = pathname.match(/^\/settings\/([^/?#]+)/);
  const slug = match?.[1] as SettingsNavPath | undefined;
  return (slug && SETTINGS_ROUTE_LABELS[slug]) || SETTINGS_ROUTE_LABELS.general;
}

export const SETTINGS_SEARCH_ITEMS: readonly SettingsSearchItem[] = [
  {
    id: "general-appearance",
    title: "外观与界面主题",
    section: "通用",
    to: "/settings/general",
    targetId: "settings-appearance",
    keywords: ["外观", "主题", "深色", "浅色", "跟随系统", "dark", "light", "theme", "appearance"],
  },
  {
    id: "general-pwa",
    title: "手机桌面应用（iOS / PWA）",
    section: "通用",
    to: "/settings/general",
    targetId: "settings-pwa",
    keywords: ["手机", "主屏幕", "ios", "ipad", "safari", "pwa", "桌面应用"],
  },
  {
    id: "general-git-bindings",
    title: "代码托管账户（GitHub / Gitee）",
    section: "通用",
    to: "/settings/general",
    targetId: "settings-git-bindings",
    keywords: ["git", "github", "gitee", "token", "令牌", "代码托管", "仓库", "clone", "push"],
  },
  {
    id: "general-default-model",
    title: "默认模型",
    section: "通用",
    to: "/settings/general",
    targetId: "settings-default-model",
    keywords: ["默认模型", "新会话", "model", "codex", "openai"],
    adminOnly: true,
  },
  {
    id: "general-image-generation",
    title: "图片生成",
    section: "通用",
    to: "/settings/general",
    targetId: "settings-image-generation",
    keywords: ["图片", "生图", "gpt image", "image", "chatgpt"],
    adminOnly: true,
  },
  {
    id: "general-mem0",
    title: "个人助手记忆（Mem0）",
    section: "通用",
    to: "/settings/general",
    targetId: "settings-mem0",
    keywords: ["mem0", "记忆", "语义", "向量", "画像", "个人助手"],
    adminOnly: true,
  },
  {
    id: "general-mem0-advanced",
    title: "Mem0 高级检索与命名空间",
    section: "通用",
    to: "/settings/general",
    targetId: "settings-mem0-advanced",
    keywords: ["mem0", "rerank", "重排", "混合检索", "top-k", "阈值", "org id", "project id", "agent id"],
    adminOnly: true,
  },
  {
    id: "general-runtime",
    title: "运行环境与刷新",
    section: "通用",
    to: "/settings/general",
    targetId: "settings-runtime",
    keywords: ["运行环境", "自动批准", "工具调用", "刷新", "reload"],
  },
  {
    id: "archived-threads",
    title: "归档对话与恢复",
    section: "归档对话",
    to: "/settings/archived",
    targetId: "settings-archived",
    keywords: ["归档", "历史", "恢复", "30天", "自动删除", "archive"],
  },
  {
    id: "providers-list",
    title: "模型服务与推理强度",
    section: "模型",
    to: "/settings/providers",
    targetId: "settings-providers",
    keywords: ["模型", "服务", "provider", "openai", "azure", "responses", "deepseek", "api key", "推理"],
    adminOnly: true,
  },
  {
    id: "connectors-list",
    title: "消息连接器（QQ / 飞书）",
    section: "连接器",
    to: "/settings/connectors",
    targetId: "settings-connectors",
    keywords: ["连接器", "qq", "飞书", "feishu", "bot", "长连接", "预发", "线上"],
    adminOnly: true,
  },
  {
    id: "mcp-servers",
    title: "MCP 服务器",
    section: "MCP 服务器",
    to: "/settings/mcp",
    targetId: "settings-mcp",
    keywords: ["mcp", "stdio", "http", "sse", "工具", "外部工具", "server"],
    adminOnly: true,
  },
  {
    id: "users-registration",
    title: "注册设置与邀请码",
    section: "用户管理",
    to: "/settings/users",
    targetId: "settings-users-registration",
    keywords: ["邀请码", "注册", "invite", "权限"],
    adminOnly: true,
  },
  {
    id: "users-list",
    title: "注册用户与角色管理",
    section: "用户管理",
    to: "/settings/users",
    targetId: "settings-users-list",
    keywords: ["用户", "管理员", "角色", "role", "admin", "user"],
    adminOnly: true,
  },
];

export function searchSettingsItems(
  query: string,
  isAdmin: boolean,
): readonly SettingsSearchItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  const terms = normalized.split(/\s+/).filter(Boolean);
  return SETTINGS_SEARCH_ITEMS.filter((item) => {
    if (item.adminOnly && !isAdmin) return false;
    const haystack = [item.title, item.section, ...item.keywords].join(" ").toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
