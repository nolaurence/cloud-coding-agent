import assert from "node:assert/strict";
import test from "node:test";
import {
  getSettingsNavGroups,
  getSettingsSectionLabel,
  searchSettingsItems,
} from "./settingsNavigation.js";

test("non-admin settings navigation only exposes general and archived", () => {
  const groups = getSettingsNavGroups(false);
  assert.deepEqual(
    groups.flatMap((group) => group.items.map((item) => item.to)),
    ["general", "archived"],
  );
});

test("admin settings navigation preserves all six settings routes across T3-style groups", () => {
  const groups = getSettingsNavGroups(true);
  assert.equal(groups.length, 3);
  assert.deepEqual(
    groups.flatMap((group) => group.items.map((item) => item.to)),
    ["general", "archived", "providers", "connectors", "mcp", "users"],
  );
});

test("breadcrumb label resolves active settings section and falls back to general", () => {
  assert.equal(getSettingsSectionLabel("/settings/general"), "通用");
  assert.equal(getSettingsSectionLabel("/settings/archived"), "归档对话");
  assert.equal(getSettingsSectionLabel("/settings/providers"), "模型");
  assert.equal(getSettingsSectionLabel("/settings/connectors"), "连接器");
  assert.equal(getSettingsSectionLabel("/settings/mcp"), "MCP 服务器");
  assert.equal(getSettingsSectionLabel("/settings/users"), "用户管理");
  assert.equal(getSettingsSectionLabel("/settings"), "通用");
});

test("settings search filters admin-only items for regular users and matches keywords", () => {
  assert.deepEqual(searchSettingsItems("   ", true), []);
  assert.deepEqual(searchSettingsItems("mem0", false), []);
  assert.equal(searchSettingsItems("mem0", true).some((item) => item.id === "general-mem0"), true);
  assert.equal(
    searchSettingsItems("rerank", true).some((item) => item.id === "general-mem0-advanced"),
    true,
  );
  assert.equal(
    searchSettingsItems("github token", false).some((item) => item.id === "general-git-bindings"),
    true,
  );
  assert.equal(
    searchSettingsItems("飞书", true).some((item) => item.id === "connectors-list"),
    true,
  );
  assert.equal(searchSettingsItems("飞书", false).length, 0);
});
