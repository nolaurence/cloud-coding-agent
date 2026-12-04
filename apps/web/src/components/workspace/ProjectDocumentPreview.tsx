import { useEffect, useMemo, useState } from "react";
import { AlertCircle, LoaderCircle } from "lucide-react";
import type { DocumentPreview } from "@cca/protocol";
import { request } from "../../lib/client";
import { Button } from "@/components/ui/button";

export type ProjectDocumentKind = "word" | "excel" | "powerpoint";

export function projectDocumentKind(path: string): ProjectDocumentKind | null {
  const lower = path.toLowerCase();
  if (lower.endsWith(".docx")) return "word";
  if (lower.endsWith(".xlsx")) return "excel";
  if (lower.endsWith(".pptx")) return "powerpoint";
  return null;
}

export function isProjectDocumentPath(path: string): boolean {
  return projectDocumentKind(path) !== null;
}

export function ProjectDocumentPreview({ projectId, path }: { projectId: string; path: string }) {
  const [preview, setPreview] = useState<DocumentPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    setPreview(null);
    void request<DocumentPreview>({ type: "project.document.preview", projectId, path })
      .then((result) => {
        if (!cancelled) setPreview(result);
      })
      .catch((reason) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : "文档读取失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [path, projectId, reloadNonce]);

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background">
      {error ? (
        <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
          <AlertCircle className="h-5 w-5 text-destructive" />
          <span className="max-w-sm text-xs text-destructive">{error}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => setReloadNonce((n) => n + 1)}>
            重试
          </Button>
        </div>
      ) : loading ? (
        <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
          <LoaderCircle className="mr-2 h-4 w-4 animate-spin" />
          正在解析文档…
        </div>
      ) : preview ? (
        <PreviewContent preview={preview} />
      ) : null}
    </div>
  );
}

function PreviewContent({ preview }: { preview: DocumentPreview }) {
  if (preview.kind === "word") {
    return (
      <article className="mx-auto max-w-3xl px-7 py-8 text-[13px] leading-7 text-foreground/90">
        {preview.paragraphs.length > 0 ? (
          preview.paragraphs.map((paragraph, index) => (
            <p key={`${index}-${paragraph.slice(0, 12)}`} className="mb-4">
              {paragraph}
            </p>
          ))
        ) : (
          <p className="text-center text-xs text-muted-foreground">文档暂无可预览的文本内容</p>
        )}
      </article>
    );
  }
  if (preview.kind === "excel") return <SpreadsheetPreview preview={preview} />;
  return (
    <div className="space-y-4 p-5">
      {preview.slides.length > 0 ? (
        preview.slides.map((slide) => (
          <section
            key={slide.index}
            className="aspect-video min-h-40 rounded-lg border border-border bg-card p-6 shadow-sm"
          >
            <div className="mb-5 text-[10px] uppercase tracking-[0.18em] text-muted-foreground">
              Slide {slide.index}
            </div>
            <div className="space-y-3 text-base leading-7 text-card-foreground">
              {slide.text.map((text, index) => (
                <p key={`${index}-${text.slice(0, 12)}`}>{text}</p>
              ))}
            </div>
          </section>
        ))
      ) : (
        <p className="py-12 text-center text-xs text-muted-foreground">演示文稿暂无可预览的文本内容</p>
      )}
    </div>
  );
}

function SpreadsheetPreview({ preview }: { preview: Extract<DocumentPreview, { kind: "excel" }> }) {
  const [sheetName, setSheetName] = useState(preview.sheets[0]?.name ?? "");
  const sheet = useMemo(
    () => preview.sheets.find((candidate) => candidate.name === sheetName) ?? preview.sheets[0],
    [preview.sheets, sheetName],
  );
  useEffect(() => setSheetName(preview.sheets[0]?.name ?? ""), [preview]);

  return (
    <div className="min-w-max p-4">
      <div className="mb-3 flex gap-1 border-b border-border">
        {preview.sheets.map((candidate) => (
          <button
            key={candidate.name}
            type="button"
            className={`border-b-2 px-3 py-2 text-xs transition-colors ${
              candidate.name === sheet?.name
                ? "border-emerald-500 text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => setSheetName(candidate.name)}
          >
            {candidate.name}
          </button>
        ))}
      </div>
      <table className="border-collapse text-xs">
        <tbody>
          {sheet?.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((value, columnIndex) => (
                <td key={columnIndex} className="min-w-24 border border-border px-3 py-2 align-top">
                  {value}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
