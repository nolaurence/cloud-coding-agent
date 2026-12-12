import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Circle,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  LoaderCircle,
  LockKeyhole,
  Presentation,
  RefreshCw,
  Search,
  WrapText,
  X,
} from "lucide-react";
import {
  isProjectImagePath,
  type ProjectDirectoryEntry,
  type ProjectDirectoryListing,
  type ProjectFileContent,
  type ProjectFileEntry,
  type ProjectFileWriteResult,
} from "@cca/protocol";
import { downloadProjectFile, request } from "../../lib/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { FileContextMenu } from "./FileContextMenu";
import {
  isProjectDocumentPath,
  ProjectDocumentPreview,
  projectDocumentKind,
} from "./ProjectDocumentPreview";
import { ProjectImagePreview } from "./ProjectImagePreview";
import { clearFileDraft } from "./fileDrafts";
import type { FileSaveState, ProjectFileEditorHandle } from "./ProjectFileEditor";

const ProjectFileEditor = lazy(async () => {
  const module = await import("./ProjectFileEditor");
  return { default: module.ProjectFileEditor };
});

type DirectoryChildren = Record<string, ProjectDirectoryEntry[]>;

interface FilesPanelProps {
  projectId: string;
  threadId: string;
  draftOwner: string;
  editable: boolean;
}

function errorMessage(reason: unknown, fallback: string) {
  return reason instanceof Error ? reason.message : fallback;
}

function baseName(path: string) {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

function parentPath(path: string) {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
}

function shortenSegment(segment: string, maxSegment = 20) {
  if (segment.length <= maxSegment) return segment;
  return `${segment.slice(0, 6)}…${segment.slice(-8)}`;
}

function formatSearchParentPath(dir: string, maxLength = 44) {
  if (!dir) return ".";
  if (dir.length <= maxLength) return dir;
  const segments = dir.split("/").filter(Boolean).map((seg, idx, arr) =>
    idx < arr.length - 1 ? shortenSegment(seg) : shortenSegment(seg, 28),
  );
  const compact = segments.join("/");
  if (compact.length <= maxLength || segments.length <= 2) return compact;
  const head = segments[0]!;
  const tailSegments: string[] = [];
  let tailLen = 0;
  for (let i = segments.length - 1; i >= 1; i--) {
    const seg = segments[i]!;
    const added = tailSegments.length === 0 ? seg.length : seg.length + 1;
    if (tailSegments.length >= 1 && head.length + 3 + tailLen + added > maxLength) break;
    tailSegments.unshift(seg);
    tailLen += added;
  }
  return `${head}/…/${tailSegments.join("/")}`;
}

function sortEntries(entries: readonly ProjectDirectoryEntry[]) {
  return [...entries].sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
    return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" });
  });
}

function flatEntriesToChildren(entries: readonly ProjectFileEntry[]): DirectoryChildren {
  const children: DirectoryChildren = {};
  for (const entry of entries) {
    const parent = parentPath(entry.path);
    const value: ProjectDirectoryEntry = {
      ...entry,
      name: baseName(entry.path),
      modifiedAt: 0,
    };
    children[parent] = [...(children[parent] ?? []), value];
  }
  for (const [directory, values] of Object.entries(children)) {
    children[directory] = sortEntries(values);
  }
  return children;
}

function FileTypeIcon({ path }: { path: string }) {
  if (isProjectImagePath(path)) {
    return <FileImage className="h-3.5 w-3.5 shrink-0 text-violet-500 dark:text-violet-400" />;
  }
  const docKind = projectDocumentKind(path);
  if (docKind === "word") {
    return <FileText className="h-3.5 w-3.5 shrink-0 text-blue-500 dark:text-blue-400" />;
  }
  if (docKind === "excel") {
    return <FileSpreadsheet className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />;
  }
  if (docKind === "powerpoint") {
    return <Presentation className="h-3.5 w-3.5 shrink-0 text-orange-500 dark:text-orange-400" />;
  }
  return <FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground/80" />;
}

function formatBytes(size: number) {
  if (size < 1_024) return `${size} B`;
  if (size < 1_024 * 1_024) return `${(size / 1_024).toFixed(size < 10_240 ? 1 : 0)} KB`;
  return `${(size / (1_024 * 1_024)).toFixed(1)} MB`;
}

function SaveIndicator({ state, onRetry }: { state: FileSaveState; onRetry: () => void }) {
  if (state.status === "saving") {
    return (
      <span className="flex w-14 shrink-0 items-center justify-end gap-1 text-[10px] text-muted-foreground" aria-live="polite">
        <LoaderCircle className="h-3 w-3 animate-spin" />保存中
      </span>
    );
  }
  if (state.status === "dirty") {
    return (
      <span className="flex w-14 shrink-0 items-center justify-end gap-1 text-[10px] text-amber-600 dark:text-amber-400" aria-live="polite">
        <Circle className="h-2.5 w-2.5 fill-current" />未保存
      </span>
    );
  }
  if (state.status === "error") {
    return (
      <button
        type="button"
        className="flex w-14 shrink-0 items-center justify-end gap-1 text-[10px] text-destructive hover:opacity-80"
        title={`${state.message}，点击重试`}
        aria-label={`保存失败：${state.message}，点击重试`}
        aria-live="assertive"
        onClick={onRetry}
      >
        <AlertCircle className="h-3 w-3" />失败
      </button>
    );
  }
  return (
    <span className="flex w-14 shrink-0 items-center justify-end gap-1 text-[10px] text-muted-foreground/70" aria-live="polite">
      <Check className="h-3 w-3" />已保存
    </span>
  );
}

export function FilesPanel({ projectId, threadId, draftOwner, editable }: FilesPanelProps) {
  const projectRef = useRef(projectId);
  projectRef.current = projectId;
  const editorRef = useRef<ProjectFileEditorHandle | null>(null);
  const treeGenerationRef = useRef(0);
  const searchRequestRef = useRef(0);
  const previewRequestRef = useRef(0);
  const directoryRequestsRef = useRef(new Map<string, number>());
  const actionScope = useMemo(() => ({}), [projectId, threadId, draftOwner]);
  const actionScopeRef = useRef(actionScope);
  actionScopeRef.current = actionScope;
  const busyPathsRef = useRef(new Set<string>());
  const [busyPaths, setBusyPaths] = useState<Set<string>>(new Set());
  const [pendingDeletePath, setPendingDeletePath] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [children, setChildren] = useState<DirectoryChildren>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loadingDirectories, setLoadingDirectories] = useState<Set<string>>(new Set([""]));
  const [treeError, setTreeError] = useState("");
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<string[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchRefresh, setSearchRefresh] = useState(0);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const selectedPathRef = useRef(selectedPath);
  selectedPathRef.current = selectedPath;
  const [selected, setSelected] = useState<ProjectFileContent | null>(null);
  const [previewVersion, setPreviewVersion] = useState(0);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [saveState, setSaveState] = useState<FileSaveState>({ status: "saved" });
  const [saveRequest, setSaveRequest] = useState(0);
  const [wordWrap, setWordWrap] = useState(false);

  const loadDirectory = useCallback(async (
    directory: string,
    replace = false,
    generation = treeGenerationRef.current,
  ) => {
    const requestProject = projectId;
    const revision = (directoryRequestsRef.current.get(directory) ?? 0) + 1;
    directoryRequestsRef.current.set(directory, revision);
    const isCurrent = () => projectRef.current === requestProject
      && treeGenerationRef.current === generation
      && directoryRequestsRef.current.get(directory) === revision;
    setLoadingDirectories((current) => new Set(current).add(directory));
    if (!directory) setTreeError("");
    try {
      try {
        const listing = await request<ProjectDirectoryListing>({
          type: "project.directory.list",
          projectId: requestProject,
          path: directory || undefined,
        });
        if (!isCurrent()) return false;
        setChildren((current) => ({
          ...(replace ? {} : current),
          [directory]: sortEntries(listing.entries),
        }));
      } catch (directoryError) {
        if (directory) throw directoryError;
        const flatEntries = await request<ProjectFileEntry[]>({ type: "project.files", projectId: requestProject });
        if (!isCurrent()) return false;
        setChildren(flatEntriesToChildren(flatEntries));
      }
      return true;
    } catch (reason) {
      if (isCurrent()) {
        setTreeError(errorMessage(reason, "文件列表加载失败"));
      }
      return false;
    } finally {
      if (isCurrent()) {
        setLoadingDirectories((current) => {
          const next = new Set(current);
          next.delete(directory);
          return next;
        });
      }
    }
  }, [projectId]);

  useEffect(() => {
    const generation = ++treeGenerationRef.current;
    ++previewRequestRef.current;
    setChildren({});
    setExpanded(new Set());
    setLoadingDirectories(new Set([""]));
    setTreeError("");
    setQuery("");
    setSearchResults(null);
    setSelectedPath(null);
    setSelected(null);
    setPreviewVersion(0);
    setPreviewError("");
    setSaveState({ status: "saved" });
    setSaveRequest(0);
    setPreviewLoading(false);
    setPendingDeletePath(null);
    setActionError("");
    busyPathsRef.current = new Set();
    setBusyPaths(new Set());
    void loadDirectory("", true, generation);
  }, [loadDirectory, threadId, draftOwner]);

  useEffect(() => {
    const normalized = query.trim();
    if (!normalized) {
      ++searchRequestRef.current;
      setSearchResults(null);
      setSearching(false);
      return;
    }
    const requestId = ++searchRequestRef.current;
    setSearchResults(null);
    setSearching(true);
    const timeout = window.setTimeout(() => {
      void request<string[]>({ type: "files.search", projectId, query: normalized })
        .then((results) => {
          if (requestId === searchRequestRef.current) setSearchResults(results);
        })
        .catch((reason) => {
          if (requestId === searchRequestRef.current) {
            setSearchResults([]);
            setTreeError(errorMessage(reason, "搜索文件失败"));
          }
        })
        .finally(() => {
          if (requestId === searchRequestRef.current) setSearching(false);
        });
    }, 220);
    return () => window.clearTimeout(timeout);
  }, [projectId, query, searchRefresh]);

  const openFile = useCallback(async (path: string) => {
    const requestProject = projectId;
    const requestId = ++previewRequestRef.current;
    setSelectedPath(path);
    setSelected(null);
    setPreviewError("");
    setSaveState({ status: "saved" });
    if (isProjectImagePath(path) || isProjectDocumentPath(path)) {
      setPreviewLoading(false);
      setPreviewVersion((value) => value + 1);
      return;
    }
    setPreviewLoading(true);
    try {
      const content = await request<ProjectFileContent>({ type: "project.file.read", projectId, path });
      if (projectRef.current === requestProject && requestId === previewRequestRef.current) {
        setSelected(content);
        setPreviewVersion((value) => value + 1);
      }
    } catch (reason) {
      if (projectRef.current === requestProject && requestId === previewRequestRef.current) {
        setPreviewError(errorMessage(reason, "文件读取失败"));
      }
    } finally {
      if (projectRef.current === requestProject && requestId === previewRequestRef.current) {
        setPreviewLoading(false);
      }
    }
  }, [projectId]);

  const toggleDirectory = async (path: string) => {
    if (expanded.has(path)) {
      setExpanded((current) => {
        const next = new Set(current);
        next.delete(path);
        return next;
      });
      return;
    }
    setExpanded((current) => new Set(current).add(path));
    if (!(path in children)) {
      const loaded = await loadDirectory(path);
      if (!loaded) {
        setExpanded((current) => {
          const next = new Set(current);
          next.delete(path);
          return next;
        });
      }
    }
  };

  const refreshTree = () => {
    const generation = ++treeGenerationRef.current;
    setChildren({});
    setExpanded(new Set());
    setLoadingDirectories(new Set([""]));
    setTreeError("");
    if (query.trim()) setSearchRefresh((value) => value + 1);
    void loadDirectory("", true, generation);
  };

  const runFileAction = async (path: string, action: "download" | "delete") => {
    if (busyPathsRef.current.has(path) || (action === "delete" && !editable)) return;
    busyPathsRef.current.add(path);
    setBusyPaths(new Set(busyPathsRef.current));
    setActionError("");
    const scope = actionScope;
    try {
      if (action === "download") {
        await downloadProjectFile(projectId, path);
      } else {
        await request({ type: "project.file.delete", threadId, projectId, path });
        clearFileDraft(draftOwner, projectId, path);
        if (actionScopeRef.current !== scope) return;
        if (selectedPathRef.current === path) {
          editorRef.current?.discard();
          ++previewRequestRef.current;
          setSelectedPath(null);
          setSelected(null);
          setPreviewLoading(false);
          setPreviewError("");
          setSaveState({ status: "saved" });
        }
        setChildren((current) => Object.fromEntries(Object.entries(current).map(([directory, entries]) => [
          directory, entries.filter((entry) => entry.path !== path),
        ])));
        ++searchRequestRef.current;
        setSearchResults((current) => current?.filter((entry) => entry !== path) ?? null);
        setSearchRefresh((value) => value + 1);
        void loadDirectory(parentPath(path));
      }
    } catch (reason) {
      if (actionScopeRef.current === scope) {
        setActionError(errorMessage(reason, action === "download" ? "文件下载失败" : "文件删除失败"));
      }
    } finally {
      if (actionScopeRef.current === scope) {
        busyPathsRef.current.delete(path);
        setBusyPaths(new Set(busyPathsRef.current));
      }
    }
  };

  const actionFeedback = (
    <>
      {actionError && (
        <div role="alert" className="flex shrink-0 items-start gap-2 border-b border-destructive/20 bg-destructive/10 p-2 text-xs text-destructive">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{actionError}</span>
          <button type="button" aria-label="关闭文件操作错误" onClick={() => setActionError("")}><X className="h-3.5 w-3.5" /></button>
        </div>
      )}
      <ConfirmDialog
        open={pendingDeletePath !== null}
        onOpenChange={(open) => { if (!open) setPendingDeletePath(null); }}
        title="删除文件"
        description={`确定删除「${pendingDeletePath ?? ""}」吗？此操作不可撤销，未保存的修改也会被丢弃。`}
        confirmLabel="删除"
        destructive
        onConfirm={() => { if (pendingDeletePath) void runFileAction(pendingDeletePath, "delete"); }}
      />
    </>
  );

  const renderDirectory = (directory: string, depth: number): ReactNode => {
    const entries = children[directory];
    if (!entries) return null;
    return entries.map((entry) => {
      const isDirectory = entry.kind === "directory";
      const isExpanded = isDirectory && expanded.has(entry.path);
      const isLoading = isDirectory && loadingDirectories.has(entry.path);
      return (
        <div key={entry.path}>
          <FileContextMenu
            enabled={!isDirectory}
            editable={editable}
            busy={busyPaths.has(entry.path)}
            onDownload={() => void runFileAction(entry.path, "download")}
            onDelete={() => setPendingDeletePath(entry.path)}
          >
            <button
              type="button"
              role="treeitem"
              aria-expanded={isDirectory ? isExpanded : undefined}
              className="group flex h-7 w-full min-w-0 items-center gap-1 rounded-md pr-2 text-left text-xs text-foreground/85 outline-none transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:bg-accent/60 focus-visible:ring-1 focus-visible:ring-ring/50"
              style={{ paddingLeft: `${6 + depth * 14}px` }}
              title={entry.path}
              onClick={() => isDirectory ? void toggleDirectory(entry.path) : void openFile(entry.path)}
            >
              <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground/70">
                {isLoading
                  ? <LoaderCircle className="h-3 w-3 animate-spin" />
                  : isDirectory
                    ? isExpanded
                      ? <ChevronDown className="h-3.5 w-3.5" />
                      : <ChevronRight className="h-3.5 w-3.5" />
                    : null}
              </span>
              {isDirectory
                ? isExpanded
                  ? <FolderOpen className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
                  : <Folder className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
                : <FileTypeIcon path={entry.path} />}
              <span className="truncate">{entry.name}</span>
            </button>
          </FileContextMenu>
          {isExpanded && (
            <>
              {renderDirectory(entry.path, depth + 1)}
              {!isLoading && children[entry.path]?.length === 0 && (
                <div className="h-7 truncate pr-2 text-xs leading-7 text-muted-foreground/70" style={{ paddingLeft: `${40 + depth * 14}px` }}>
                  空文件夹
                </div>
              )}
            </>
          )}
        </div>
      );
    });
  };

  const imagePreviewPath = selectedPath && isProjectImagePath(selectedPath) ? selectedPath : null;
  const documentPreviewPath = selectedPath && isProjectDocumentPath(selectedPath) ? selectedPath : null;
  const readOnlyPreview = Boolean(imagePreviewPath || documentPreviewPath);

  if (selectedPath) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-background">
        <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-2">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="返回文件树"
            title="返回文件树"
            onClick={() => {
              ++previewRequestRef.current;
              setSelectedPath(null);
              setSelected(null);
              setPreviewLoading(false);
              setPreviewError("");
              setSaveState({ status: "saved" });
            }}
          >
            <ArrowLeft className="size-3.5" />
          </Button>
          <FileContextMenu
            editable={editable}
            busy={busyPaths.has(selectedPath)}
            onDownload={() => void runFileAction(selectedPath, "download")}
            onDelete={() => setPendingDeletePath(selectedPath)}
          >
            <div tabIndex={0} className="min-w-0 flex-1 truncate font-mono text-xs text-foreground" title={selectedPath}>{selectedPath}</div>
          </FileContextMenu>
          {selected && <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">{formatBytes(selected.size)}</span>}
          {!readOnlyPreview && selected && (editable ? (
            <SaveIndicator state={saveState} onRetry={() => setSaveRequest((value) => value + 1)} />
          ) : (
            <span className="flex w-14 shrink-0 items-center justify-end gap-1 text-[10px] text-muted-foreground">
              <LockKeyhole className="h-3 w-3" />只读
            </span>
          ))}
          {!readOnlyPreview && (
            <Button
              type="button"
              variant={wordWrap ? "secondary" : "ghost"}
              size="icon-xs"
              aria-label={wordWrap ? "关闭自动换行" : "开启自动换行"}
              aria-pressed={wordWrap}
              title={wordWrap ? "关闭自动换行" : "开启自动换行"}
              onClick={() => setWordWrap((value) => !value)}
            >
              <WrapText className="size-3.5" />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={previewLoading || saveState.status === "saving"}
            aria-label="重新加载文件"
            title="重新加载文件"
            onClick={() => {
              if (
                editable
                && (saveState.status === "dirty" || saveState.status === "error")
                && !window.confirm("文件尚未保存，确定放弃修改并重新加载吗？")
              ) return;
              editorRef.current?.discard();
              void openFile(selectedPath);
            }}
          >
            <RefreshCw className={`size-3.5 ${previewLoading ? "animate-spin" : ""}`} />
          </Button>
        </div>
        {actionFeedback}
        {previewLoading ? (
          <div className="flex min-h-0 flex-1 items-center justify-center text-xs text-muted-foreground">
            <LoaderCircle className="mr-2 h-4 w-4 animate-spin" />加载文件中…
          </div>
        ) : previewError ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <AlertCircle className="h-5 w-5 text-destructive" />
            <div className="max-w-sm text-xs text-destructive">{previewError}</div>
            <Button type="button" variant="outline" size="sm" onClick={() => void openFile(selectedPath)}>重试</Button>
          </div>
        ) : imagePreviewPath ? (
          <ProjectImagePreview
            key={`${projectId}:${imagePreviewPath}:${previewVersion}`}
            projectId={projectId}
            path={imagePreviewPath}
          />
        ) : documentPreviewPath ? (
          <ProjectDocumentPreview
            key={`${projectId}:${documentPreviewPath}:${previewVersion}`}
            projectId={projectId}
            path={documentPreviewPath}
          />
        ) : selected ? (
          <Suspense fallback={<div className="flex min-h-0 flex-1 items-center justify-center text-xs text-muted-foreground"><LoaderCircle className="mr-2 h-4 w-4 animate-spin" />正在加载编辑器…</div>}>
            <ProjectFileEditor
              ref={editorRef}
              key={`${draftOwner}:${threadId}:${projectId}:${selected.path}:${previewVersion}:${editable}`}
              projectId={projectId}
              threadId={threadId}
              draftOwner={draftOwner}
              editable={editable}
              file={selected}
              wordWrap={wordWrap}
              saveRequest={saveRequest}
              onSaveStateChange={setSaveState}
              onSaved={(result: ProjectFileWriteResult, content: string) => {
                setSelected((current) => current?.path === result.path
                  ? {
                      ...current,
                      content,
                      size: result.size,
                      modifiedAt: result.modifiedAt,
                      version: result.version,
                    }
                  : current);
              }}
            />
          </Suspense>
        ) : null}
      </div>
    );
  }

  const normalizedQuery = query.trim();
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {actionFeedback}
      <div className="shrink-0 border-b border-border p-2">
        <div className="flex items-center gap-1">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/70" />
            <Input
              value={query}
              onChange={(event) => { setQuery(event.target.value); setTreeError(""); }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setQuery("");
                  setTreeError("");
                }
              }}
              className="h-7 rounded-md pr-7 pl-7 text-xs"
              placeholder="搜索文件"
              aria-label="搜索文件"
            />
            {query && (
              <button
                type="button"
                className="absolute top-1/2 right-1 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label="清除搜索"
                title="清除搜索"
                onClick={() => {
                  setQuery("");
                  setTreeError("");
                }}
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="全部折叠" title="全部折叠" disabled={expanded.size === 0 || Boolean(normalizedQuery)} onClick={() => setExpanded(new Set())}>
            <ChevronsDownUp className="size-3.5" />
          </Button>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="刷新文件" title="刷新文件" onClick={refreshTree}>
            <RefreshCw className={`size-3.5 ${loadingDirectories.has("") || searching ? "animate-spin" : ""}`} />
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-1.5">
        {treeError && (
          <div className="mb-1 flex items-start gap-2 rounded-md border border-destructive/20 bg-destructive/10 p-2 text-xs text-destructive">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 break-words">{treeError}</span>
          </div>
        )}
        {normalizedQuery ? (
          searching && searchResults === null ? (
            <div className="flex h-24 items-center justify-center text-xs text-muted-foreground"><LoaderCircle className="mr-2 h-3.5 w-3.5 animate-spin" />正在搜索…</div>
          ) : searchResults?.length ? (
            <div role="list" aria-label="文件搜索结果">
              {searchResults.map((path) => (
                <FileContextMenu
                  key={path}
                  editable={editable}
                  busy={busyPaths.has(path)}
                  onDownload={() => void runFileAction(path, "download")}
                  onDelete={() => setPendingDeletePath(path)}
                >
                  <button
                    type="button"
                    role="listitem"
                    title={path}
                    className="flex min-h-9 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/50"
                    onClick={() => void openFile(path)}
                  >
                    <FileTypeIcon path={path} />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-medium text-foreground">{baseName(path)}</span>
                      <span className="truncate font-mono text-[10px] leading-4 text-muted-foreground">
                        {formatSearchParentPath(parentPath(path))}
                      </span>
                    </span>
                  </button>
                </FileContextMenu>
              ))}
            </div>
          ) : !searching ? (
            <div className="flex h-24 items-center justify-center text-xs text-muted-foreground">没有匹配的文件</div>
          ) : null
        ) : loadingDirectories.has("") && !("" in children) ? (
          <div className="flex h-24 items-center justify-center text-xs text-muted-foreground"><LoaderCircle className="mr-2 h-3.5 w-3.5 animate-spin" />正在加载文件…</div>
        ) : children[""]?.length ? (
          <div role="tree" aria-label="项目文件">{renderDirectory("", 0)}</div>
        ) : !treeError ? (
          <div className="flex h-24 items-center justify-center text-xs text-muted-foreground">项目中暂无文件</div>
        ) : (
          <div className="flex justify-center pt-4"><Button type="button" variant="outline" size="sm" onClick={refreshTree}>重试</Button></div>
        )}
      </div>
    </div>
  );
}
