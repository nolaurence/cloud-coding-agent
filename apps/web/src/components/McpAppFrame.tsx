import { useEffect, useMemo, useRef, useState } from "react";
import { Minimize2, RotateCcw } from "lucide-react";
import {
  clampMcpAppHeight,
  extractMcpAppFromToolOutput,
  MCP_APP_COLOR_SCHEME_PARAM,
  MCP_APP_DEFAULT_HEIGHT,
  MCP_APP_MAX_HEIGHT,
  mcpAppAllowAttribute,
  type McpAppCallToolResult,
  type McpAppDisplayMode,
  type McpAppReference,
  type ToolActivity,
} from "@cca/protocol";
import { Button } from "@/components/ui/button";
import { useHtmlRenderTheme } from "../hooks/useHtmlRenderTheme";
import {
  issueHtmlRenderTicket,
  mcpAppCallTool,
  mcpAppReadResource,
  mcpAppToolInfo,
  mcpAppUpdateModelContext,
} from "../lib/client";
import {
  attachMcpAppDocumentLink,
  makeMcpAppHost,
  McpAppHostRefusal,
  mcpAppStyleVariables,
  mcpResourceBytes,
  type McpAppHost,
  type McpAppHostContext,
} from "../lib/mcpAppHost";
import { cn } from "../lib/utils";

const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function parseInitialArguments(raw: string | undefined): unknown {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (record.arguments && typeof record.arguments === "object") return record.arguments;
      return record;
    }
    return {};
  } catch {
    return {};
  }
}

interface ConfirmPrompt {
  title: string;
  detail?: string;
  resolve: (approved: boolean) => void;
}

export function McpAppFrame({
  threadId,
  activity,
  app,
  shareToken,
  onSendMessage,
}: {
  threadId: string;
  activity: ToolActivity;
  app: McpAppReference;
  shareToken?: string;
  onSendMessage?: (text: string) => Promise<void>;
}) {
  const theme = useHtmlRenderTheme();
  const boxRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const hostRef = useRef<McpAppHost | null>(null);

  const [width, setWidth] = useState(0);
  const [height, setHeight] = useState(MCP_APP_DEFAULT_HEIGHT);
  const [displayMode, setDisplayMode] = useState<McpAppDisplayMode>("inline");
  const [closed, setClosed] = useState(false);
  const [navigatedAway, setNavigatedAway] = useState(false);
  const [bridgeMissing, setBridgeMissing] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [src, setSrc] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");
  const [toolDefinition, setToolDefinition] = useState<unknown>(undefined);
  const [confirmPrompt, setConfirmPrompt] = useState<ConfirmPrompt | null>(null);

  const toolCall = useMemo(() => {
    const extracted = extractMcpAppFromToolOutput(activity.result);
    return {
      arguments: parseInitialArguments(activity.args),
      result: extracted?.toolResult as McpAppCallToolResult | undefined,
    };
  }, [activity.args, activity.result]);

  const liveRef = useRef({
    theme,
    width,
    displayMode,
    toolDefinition,
    onSendMessage,
    threadId,
    activityId: activity.id,
    app,
  });
  liveRef.current = {
    theme,
    width,
    displayMode,
    toolDefinition,
    onSendMessage,
    threadId,
    activityId: activity.id,
    app,
  };

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    setWidth(box.clientWidth);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [closed]);

  useEffect(() => {
    if (closed) return;
    const controller = new AbortController();
    let active = true;
    setLoadError("");
    void issueHtmlRenderTicket(app.id, threadId, {
      shareToken,
      renderIntent: "mcp-app",
      signal: controller.signal,
    })
      .then((result) => {
        if (!active) return;
        const url = new URL(result.url, window.location.origin);
        url.searchParams.set(MCP_APP_COLOR_SCHEME_PARAM, liveRef.current.theme.appearance);
        setSrc(url.toString());
      })
      .catch((reason: unknown) => {
        if (!active || (reason instanceof DOMException && reason.name === "AbortError")) return;
        setLoadError(reason instanceof Error ? reason.message : "无法加载 MCP 应用");
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [app.id, closed, generation, shareToken, threadId]);

  useEffect(() => {
    if (closed || shareToken) return;
    let active = true;
    void mcpAppToolInfo(threadId, activity.id, app.tool)
      .then((info) => {
        if (active && info.tool !== undefined) setToolDefinition(info.tool);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activity.id, app.tool, closed, shareToken, threadId]);

  const loads = useRef({ generation: 0, count: 0 });
  const onFrameLoad = () => {
    if (loads.current.generation !== generation) {
      loads.current = { generation, count: 0 };
    }
    loads.current.count += 1;
    if (loads.current.count > 1) {
      hostRef.current?.dispose();
      setNavigatedAway(true);
    }
  };

  const askApproval = (title: string, detail?: string): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      setDisplayMode("inline");
      setConfirmPrompt({ title, detail, resolve });
    });

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame || !src || closed || navigatedAway) return;

    const hostContext = (): McpAppHostContext => {
      const current = liveRef.current;
      return {
        theme: current.theme.appearance,
        styles: { variables: mcpAppStyleVariables(current.theme.variables) },
        displayMode: current.displayMode,
        availableDisplayModes: ["inline", "fullscreen"],
        containerDimensions:
          current.displayMode === "fullscreen"
            ? {
                width: frameRef.current?.clientWidth || window.innerWidth,
                height: frameRef.current?.clientHeight || window.innerHeight,
              }
            : { width: current.width, maxHeight: MCP_APP_MAX_HEIGHT },
        platform: "web",
        locale: navigator.language,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        userAgent: "cloud-coding-agent/0.1.0",
        deviceCapabilities: {
          touch: window.matchMedia("(pointer: coarse)").matches,
          hover: window.matchMedia("(hover: hover)").matches,
        },
        safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
        ...(current.toolDefinition === undefined
          ? {}
          : { toolInfo: { tool: current.toolDefinition } }),
      };
    };

    const documentLink = attachMcpAppDocumentLink(
      frame,
      (data) => host.receive(data),
      () => setBridgeMissing(true),
    );

    const host = makeMcpAppHost({
      app,
      hostVersion: "0.1.0",
      post: documentLink.post,
      hostContext,
      callTool: async ({ name, arguments: args }) => {
        const current = liveRef.current;
        const info = await mcpAppToolInfo(current.threadId, current.activityId, name);
        if (!info.callable) throw new McpAppHostRefusal("该 MCP 应用无权调用此工具");
        if (!info.readOnly) {
          const approved = await askApproval(
            `允许「${current.app.server}」执行工具 ${info.title ?? name}？`,
            JSON.stringify(args, null, 2),
          );
          if (!approved) throw new McpAppHostRefusal("用户已拒绝此操作");
        }
        return mcpAppCallTool(current.threadId, current.activityId, name, args);
      },
      readResource: async ({ uri }) => {
        const current = liveRef.current;
        return mcpAppReadResource(current.threadId, current.activityId, uri);
      },
      openLink: async (url) => {
        if (document.activeElement !== frameRef.current && !navigator.userActivation?.isActive) {
          throw new McpAppHostRefusal("仅允许由应用内点击打开链接");
        }
        window.open(url, "_blank", "noopener,noreferrer");
      },
      sendMessage: async (text) => {
        const send = liveRef.current.onSendMessage;
        if (!send) throw new McpAppHostRefusal("当前会话为只读模式，无法发送消息");
        const approved = await askApproval(`允许「${liveRef.current.app.server}」发送消息到对话？`, text);
        if (!approved) throw new McpAppHostRefusal("用户已拒绝发送消息");
        await send(text);
      },
      updateModelContext: async (context) => {
        const current = liveRef.current;
        await mcpAppUpdateModelContext(current.threadId, current.activityId, context);
      },
      requestDisplayMode: async (mode) => {
        if (mode === "fullscreen" && confirmPrompt !== null) {
          return liveRef.current.displayMode;
        }
        setDisplayMode(mode);
        return mode;
      },
      downloadFile: async (files) => {
        const names = files.map((file) => file.name).join("、");
        const approved = await askApproval(`允许保存来自「${liveRef.current.app.server}」的文件：${names}？`);
        if (!approved) throw new McpAppHostRefusal("用户已拒绝保存文件");
        for (const file of files) {
          let bytes: Uint8Array | undefined;
          let mimeType = file.mimeType ?? "application/octet-stream";
          if (file.kind === "embedded") {
            bytes = file.bytes;
          } else {
            const current = liveRef.current;
            const read = await mcpAppReadResource(current.threadId, current.activityId, file.uri);
            const content = read.contents[0];
            bytes = mcpResourceBytes(content);
            if (content && typeof content === "object" && typeof (content as { mimeType?: unknown }).mimeType === "string") {
              mimeType = (content as { mimeType: string }).mimeType;
            }
          }
          if (!bytes) throw new McpAppHostRefusal(`${file.name} 内容为空`);
          if (bytes.byteLength > MAX_DOWNLOAD_BYTES) {
            throw new McpAppHostRefusal(`${file.name} 体积过大，无法保存`);
          }
          saveBlob(new Blob([bytes.slice()], { type: mimeType }), file.name);
        }
      },
      onRequestTeardown: () => {
        if (liveRef.current.displayMode === "fullscreen") {
          setDisplayMode("inline");
          return;
        }
        void host.teardown().then(() => {
          if (hostRef.current === host) setClosed(true);
        });
      },
      onSizeChanged: (size) => {
        if (liveRef.current.displayMode === "fullscreen") return;
        if (size.height !== undefined) setHeight(clampMcpAppHeight(size.height));
      },
    });

    hostRef.current = host;
    host.setToolCall(toolCall);
    window.addEventListener("message", documentLink.receive);
    return () => {
      window.removeEventListener("message", documentLink.receive);
      void host.teardown();
      if (hostRef.current === host) hostRef.current = null;
    };
  }, [app, closed, generation, navigatedAway, src]);

  useEffect(() => {
    hostRef.current?.updateHostContext();
  }, [theme, width, displayMode, toolDefinition]);

  useEffect(() => {
    hostRef.current?.setToolCall(toolCall);
  }, [toolCall]);

  useEffect(() => {
    if (displayMode !== "fullscreen") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDisplayMode("inline");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [displayMode]);

  if (closed) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-xl border border-border px-3 py-2 text-xs text-muted-foreground">
        <span>已关闭「{app.server}」应用</span>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => {
            setSrc(null);
            setNavigatedAway(false);
            setBridgeMissing(false);
            setGeneration((value) => value + 1);
            setClosed(false);
          }}
        >
          <RotateCcw className="mr-1 size-3" />
          重新打开
        </Button>
      </div>
    );
  }

  if (bridgeMissing) {
    return (
      <div className="rounded-xl border border-border px-3 py-2 text-xs text-muted-foreground">
        「{app.server}」应用桥接握手失败，已停止加载以保护会话安全。
      </div>
    );
  }

  const fullscreen = displayMode === "fullscreen";

  return (
    <>
      <div style={{ height }}>
        <div
          ref={boxRef}
          className={cn(
            "relative overflow-hidden",
            app.prefersBorder !== false && !fullscreen && "rounded-xl border border-border",
            fullscreen
              ? "fixed inset-0 z-50 flex h-[var(--app-viewport-default-height,100dvh)] w-dvw flex-col bg-background"
              : "size-full",
          )}
        >
          {fullscreen && (
            <header className="flex h-11 shrink-0 items-center justify-between border-b border-border px-4 text-sm">
              <span className="truncate font-medium">
                {app.server} · {app.tool}
              </span>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label="退出全屏"
                onClick={() => setDisplayMode("inline")}
              >
                <Minimize2 className="size-4" />
              </Button>
            </header>
          )}
          {navigatedAway ? (
            <div className="flex size-full items-center justify-center p-4 text-xs text-muted-foreground">
              「{app.server}」应用发生了页面跳转，已自动停止。
            </div>
          ) : src ? (
            <iframe
              ref={frameRef}
              src={src}
              title={`${app.server} 应用`}
              sandbox="allow-scripts allow-forms"
              allow={mcpAppAllowAttribute(app.permissions)}
              onLoad={onFrameLoad}
              className={cn("block w-full border-0", fullscreen ? "min-h-0 flex-1" : "h-full")}
              style={{ colorScheme: theme.appearance }}
            />
          ) : loadError ? (
            <div className="flex size-full items-center justify-center p-4 text-xs text-muted-foreground">
              无法加载「{app.server}」应用：{loadError}
            </div>
          ) : (
            <div className="flex size-full animate-pulse items-center justify-center bg-muted/30 text-xs text-muted-foreground">
              正在加载「{app.server}」应用…
            </div>
          )}
        </div>
      </div>
      {confirmPrompt && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-xl border border-border bg-background p-5 shadow-xl">
            <h3 className="text-sm font-medium text-foreground">{confirmPrompt.title}</h3>
            {confirmPrompt.detail && (
              <pre className="mt-3 max-h-60 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs text-muted-foreground whitespace-pre-wrap break-all">
                {confirmPrompt.detail}
              </pre>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  const resolve = confirmPrompt.resolve;
                  setConfirmPrompt(null);
                  resolve(false);
                }}
              >
                拒绝
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  const resolve = confirmPrompt.resolve;
                  setConfirmPrompt(null);
                  resolve(true);
                }}
              >
                允许
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
