import { useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  Archive,
  Clock,
  FolderGit2,
  Loader2,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import type { ThreadMeta } from "@cca/protocol";
import { useApp } from "../../lib/store";
import {
  archivedDaysRemaining,
  groupArchivedThreads,
} from "../../lib/threadGroups";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  SettingsBadge,
  SettingsEmptyState,
  SettingsEmptyTile,
  SettingsEmptyTiles,
  SettingsNotice,
  SettingsPageContainer,
  SettingsRow,
  SettingsSearchTarget,
  SettingsSection,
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

function retentionLabel(thread: ThreadMeta) {
  const days = archivedDaysRemaining(thread);
  if (days === null) return "等待自动清理";
  if (days === 0) return "今天自动删除";
  return `还剩 ${days} 天自动删除`;
}

export function ArchivedThreadsSettings() {
  const projects = useApp((state) => state.projects);
  const threads = useApp((state) => state.threads);
  const setThreadArchived = useApp((state) => state.setThreadArchived);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  const groups = useMemo(
    () => groupArchivedThreads(threads, projects),
    [projects, threads],
  );

  const filteredGroups = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return groups;
    return groups
      .map((group) => {
        if (group.project.name.toLowerCase().includes(query)) return group;
        const matched = group.threads.filter((thread) =>
          thread.title.toLowerCase().includes(query),
        );
        return matched.length > 0 ? { ...group, threads: matched } : null;
      })
      .filter((group): group is NonNullable<typeof group> => group !== null);
  }, [groups, searchQuery]);

  const restore = async (thread: ThreadMeta) => {
    if (restoring) return;
    setRestoring(thread.id);
    setError("");
    try {
      await setThreadArchived(thread.id, false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "恢复会话失败");
    } finally {
      setRestoring(null);
    }
  };

  const clearSearch = () => {
    setSearchQuery("");
    searchInputRef.current?.focus();
  };

  if (groups.length === 0) {
    return (
      <SettingsPageContainer className="min-h-full justify-center">
        {error ? <SettingsNotice tone="error">{error}</SettingsNotice> : null}
        <SettingsSearchTarget id="settings-archived" as="section">
          <h2 className="sr-only">归档对话</h2>
          <SettingsEmptyState
            icon={<Archive />}
            title="还没有归档对话"
            description="归档的会话只读保留，满 30 天后自动删除。可按工作区查看并随时恢复。"
          >
            <SettingsEmptyTiles>
              <SettingsEmptyTile
                icon={<Archive />}
                title="归档会话"
                description="在左侧会话菜单中选择「归档会话」即可移到这里。"
              />
              <SettingsEmptyTile
                icon={<Clock />}
                title="自动保留 30 天"
                description="到期前可随时点击恢复，会话将回到对应工作区。"
              />
            </SettingsEmptyTiles>
          </SettingsEmptyState>
        </SettingsSearchTarget>
      </SettingsPageContainer>
    );
  }

  return (
    <SettingsPageContainer>
      <SettingsSearchTarget id="settings-archived" as="section" className="space-y-3">
        <div className="px-3 sm:px-4">
          <h2 className="text-base font-semibold tracking-tight text-foreground">归档对话</h2>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            归档的会话只读保留，满 30 天后自动删除。可按工作区查看并随时恢复。
          </p>
        </div>

        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            ref={searchInputRef}
            type="text"
            role="searchbox"
            aria-label="搜索归档对话"
            placeholder="搜索归档对话标题或工作区…"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && searchQuery.length > 0) {
                event.preventDefault();
                clearSearch();
              }
            }}
            className="h-9 rounded-xl bg-card/70 pr-9 pl-9 dark:bg-card/55"
          />
          {searchQuery.length > 0 ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="清除搜索"
              className="absolute top-1/2 right-1.5 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              onClick={clearSearch}
            >
              <X className="size-3.5" />
            </Button>
          ) : null}
        </div>
      </SettingsSearchTarget>

      {error ? <SettingsNotice tone="error">{error}</SettingsNotice> : null}

      {filteredGroups.length === 0 ? (
        <div role="status">
          <SettingsEmptyState
            icon={<Search />}
            title="没有匹配的归档对话"
            description="尝试更换对话标题或工作区名称重新搜索。"
            className="py-10"
          >
            <Button type="button" variant="outline" size="sm" onClick={clearSearch}>
              清除搜索条件
            </Button>
          </SettingsEmptyState>
        </div>
      ) : (
        filteredGroups.map((group) => (
          <SettingsSection
            key={group.project.id}
            icon={<FolderGit2 className="size-4 text-muted-foreground" strokeWidth={1.75} />}
            title={group.project.name}
            headerAction={
              <SettingsBadge tone="neutral" className="tabular-nums">
                {group.threads.length} 个会话
              </SettingsBadge>
            }
          >
            {group.threads.map((thread) => {
              const days = archivedDaysRemaining(thread);
              return (
                <SettingsRow
                  key={thread.id}
                  hoverable
                  title={
                    <Link
                      to={`/thread/${thread.id}`}
                      className="block truncate hover:underline"
                      title={thread.title}
                    >
                      {thread.title}
                    </Link>
                  }
                  description={
                    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                      <span>归档于 {formatDate(thread.archivedAt ?? thread.updatedAt)}</span>
                      <span aria-hidden="true">·</span>
                      <span className={days === 0 ? "text-warning-foreground" : undefined}>
                        {retentionLabel(thread)}
                      </span>
                    </span>
                  }
                  control={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={restoring !== null}
                      onClick={() => void restore(thread)}
                    >
                      {restoring === thread.id ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <RotateCcw className="size-3.5" />
                      )}
                      恢复
                    </Button>
                  }
                />
              );
            })}
          </SettingsSection>
        ))
      )}
    </SettingsPageContainer>
  );
}
