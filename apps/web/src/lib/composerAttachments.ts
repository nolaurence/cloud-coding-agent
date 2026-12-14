import type { TurnAttachment } from "@cca/protocol";
import { create } from "zustand";
import { discardUpload, uploadFile, uploadImage } from "./client.js";

export const ACCEPTED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
export const MAX_IMAGE_SIZE = 10 * 1024 * 1024;
export const MAX_FILE_SIZE = 20 * 1024 * 1024;

export interface ComposerAttachment {
  id: string;
  file: File;
  kind: "image" | "file";
  previewUrl?: string;
  status: "uploading" | "ready" | "error";
  error?: string;
  uploaded?: TurnAttachment;
  attempt: number;
}

const EMPTY_ATTACHMENTS: ComposerAttachment[] = [];
let nextAttachmentId = 0;

const IMAGE_EXTENSION_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
};

const IMAGE_MIME_EXTENSIONS: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

const FILE_READ_RETRY_DELAY_MS = 150;
const fileByteSnapshots = new WeakMap<File, Promise<ArrayBuffer>>();

// Browser files and object URLs stay in memory with the draft when switching sessions.
const useAttachmentStore = create<{ drafts: Record<string, ComposerAttachment[]> }>(() => ({ drafts: {} }));

function attachmentsFor(draftKey: string): ComposerAttachment[] {
  return useAttachmentStore.getState().drafts[draftKey] ?? EMPTY_ATTACHMENTS;
}

function updateAttachments(draftKey: string, update: (items: ComposerAttachment[]) => ComposerAttachment[]) {
  useAttachmentStore.setState((state) => {
    const drafts = { ...state.drafts };
    const next = update(drafts[draftKey] ?? EMPTY_ATTACHMENTS);
    if (next.length > 0) drafts[draftKey] = next;
    else delete drafts[draftKey];
    return { drafts };
  });
}

function discard(uploaded: TurnAttachment | undefined) {
  if (uploaded) void discardUpload(uploaded).catch(() => {});
}

function readBlobWithFileReader(blob: Blob): Promise<ArrayBuffer> {
  if (typeof FileReader === "undefined") {
    return Promise.reject(new Error("当前环境不支持读取本地文件"));
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
      else reject(new Error("文件读取结果无效"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("文件读取失败"));
    reader.onabort = () => reject(new Error("文件读取已取消"));
    reader.readAsArrayBuffer(blob);
  });
}

function readBlobOnce(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === "function") {
    return blob.arrayBuffer().catch(() => readBlobWithFileReader(blob));
  }
  return readBlobWithFileReader(blob);
}

/**
 * 在 `<input type="file">` 的 change 事件同步调用栈内立刻启动字节读取，
 * 避免安卓 Chrome 清空 input 或临时 `content://` 授权失效后触发 `ERR_UPLOAD_FILE_CHANGED`。
 */
function primeFileBytes(file: File): Promise<ArrayBuffer> {
  const existing = fileByteSnapshots.get(file);
  if (existing) return existing;
  const reading = readBlobOnce(file)
    .catch(async () => {
      await new Promise((resolve) => setTimeout(resolve, FILE_READ_RETRY_DELAY_MS));
      return readBlobOnce(file);
    })
    .catch((error) => {
      fileByteSnapshots.delete(file);
      throw new Error("无法读取所选文件，请确认文件已下载到本地后重新选择", { cause: error });
    });
  fileByteSnapshots.set(file, reading);
  return reading;
}

export function detectImageMimeType(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function isHeifSignature(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  if (bytes[4] !== 0x66 || bytes[5] !== 0x74 || bytes[6] !== 0x79 || bytes[7] !== 0x70) return false;
  const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
  return brand === "heic" || brand === "heix" || brand === "hevc" || brand === "hevx" || brand === "mif1" || brand === "msf1";
}

function normalizeImageFileName(name: string, mimeType: string): string {
  const trimmed = name.trim();
  const ext = IMAGE_MIME_EXTENSIONS[mimeType] ?? ".jpg";
  if (!trimmed) return `图片${ext}`;
  if (/\.[a-z0-9]{1,16}$/i.test(trimmed)) return trimmed;
  return `${trimmed}${ext}`;
}

async function upload(draftKey: string, id: string) {
  const item = attachmentsFor(draftKey).find((candidate) => candidate.id === id);
  if (!item) return;
  const attempt = item.attempt + 1;
  updateAttachments(draftKey, (items) => items.map((candidate) => candidate.id === id
    ? { ...candidate, attempt, status: "uploading", error: undefined, uploaded: undefined }
    : candidate));
  try {
    const buffer = await primeFileBytes(item.file);
    const afterRead = attachmentsFor(draftKey).find((candidate) => candidate.id === id);
    if (!afterRead || afterRead.attempt !== attempt) return;
    if (buffer.byteLength === 0) {
      throw new Error(`${afterRead.file.name} 内容为空`);
    }

    const bytes = new Uint8Array(buffer);
    const detectedImageMime = detectImageMimeType(bytes);
    let effectiveKind: "image" | "file" = detectedImageMime ? "image" : afterRead.kind;
    if (effectiveKind === "image" && !detectedImageMime && isHeifSignature(bytes)) {
      throw new Error("仅支持 JPG、PNG、GIF 和 WebP 图片，请转换格式后上传");
    }

    const limit = effectiveKind === "image" ? MAX_IMAGE_SIZE : MAX_FILE_SIZE;
    if (buffer.byteLength > limit) {
      throw new Error(`${afterRead.file.name} 超过 ${limit / (1024 * 1024)} MB`);
    }

    const resolvedType = detectedImageMime
      ?? (effectiveKind === "image" ? afterRead.file.type : (afterRead.file.type || "application/octet-stream"));
    const resolvedName = detectedImageMime
      ? normalizeImageFileName(afterRead.file.name, detectedImageMime)
      : afterRead.file.name;
    const materializedFile = new File([buffer], resolvedName, {
      type: resolvedType,
      lastModified: afterRead.file.lastModified,
    });
    fileByteSnapshots.set(materializedFile, Promise.resolve(buffer));

    const needsPreview = effectiveKind === "image" && !afterRead.previewUrl;
    const createdPreviewUrl = needsPreview ? URL.createObjectURL(materializedFile) : undefined;
    updateAttachments(draftKey, (items) => items.map((candidate) => candidate.id === id && candidate.attempt === attempt
      ? {
          ...candidate,
          kind: effectiveKind,
          file: materializedFile,
          previewUrl: candidate.previewUrl ?? createdPreviewUrl,
        }
      : candidate));
    if (createdPreviewUrl && !attachmentsFor(draftKey).some((candidate) => candidate.id === id && candidate.previewUrl === createdPreviewUrl)) {
      URL.revokeObjectURL(createdPreviewUrl);
      return;
    }

    const uploaded = await (effectiveKind === "image" ? uploadImage(materializedFile) : uploadFile(materializedFile));
    const current = attachmentsFor(draftKey).find((candidate) => candidate.id === id);
    if (!current || current.attempt !== attempt) {
      discard(uploaded);
      return;
    }
    updateAttachments(draftKey, (items) => items.map((candidate) => candidate.id === id
      ? { ...candidate, status: "ready", uploaded }
      : candidate));
  } catch (error) {
    updateAttachments(draftKey, (items) => items.map((candidate) => candidate.id === id && candidate.attempt === attempt
      ? { ...candidate, status: "error", error: error instanceof Error ? error.message : "附件上传失败" }
      : candidate));
  }
}

export function fileSizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function takeSentAttachments(draftKey: string, sent: readonly ComposerAttachment[]) {
  if (sent.length === 0) return;
  const ids = new Set(sent.map((item) => item.id));
  updateAttachments(draftKey, (items) => items.filter((item) => !ids.has(item.id)));
}

export function finalizeSentAttachments(sent: readonly ComposerAttachment[]) {
  sent.forEach((item) => {
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
  });
}

export function restoreFailedAttachments(draftKey: string, sent: readonly ComposerAttachment[], reason?: string) {
  if (sent.length === 0) return;
  const ids = new Set(sent.map((item) => item.id));
  const detail = reason?.trim();
  const errorText = detail ? `发送未成功（${detail}），请点击重试上传` : "发送未成功，请点击重试上传";
  const invalidated = sent.map((item): ComposerAttachment => ({
    ...item,
    status: "error",
    uploaded: undefined,
    error: errorText,
  }));
  updateAttachments(draftKey, (items) => [
    ...invalidated,
    ...items.filter((item) => !ids.has(item.id)),
  ]);
  sent.forEach((item) => discard(item.uploaded));
}

export function useComposerAttachments(draftKey: string) {
  const attachments = useAttachmentStore((state) => state.drafts[draftKey] ?? EMPTY_ATTACHMENTS);

  const addFiles = (files: Iterable<File>): string => {
    const added: ComposerAttachment[] = [];
    const errors: string[] = [];
    for (const input of files) {
      const extension = input.name.split(".").pop()?.toLowerCase();
      const imageType = extension ? IMAGE_EXTENSION_TYPES[extension] : undefined;
      const kind = ACCEPTED_IMAGE_TYPES.has(input.type) || Boolean(imageType) ? "image" : "file";
      if (input.size === 0) {
        errors.push(`${input.name} 内容为空`);
        continue;
      }
      const limit = kind === "image" ? MAX_IMAGE_SIZE : MAX_FILE_SIZE;
      if (input.size > limit) {
        errors.push(`${input.name} 超过 ${limit / (1024 * 1024)} MB`);
        continue;
      }
      // 必须在原始 File 对象上立即启动读取（不能先包装成新 File 延迟消费），确保在 input 重置前锁定字节流。
      const snapshotPromise = primeFileBytes(input);
      snapshotPromise.catch(() => {});
      const file = imageType && !ACCEPTED_IMAGE_TYPES.has(input.type)
        ? new File([input], input.name, { type: imageType, lastModified: input.lastModified })
        : input;
      if (file !== input) {
        fileByteSnapshots.set(file, snapshotPromise);
      }
      added.push({
        id: `attachment-${++nextAttachmentId}`,
        file,
        kind,
        previewUrl: kind === "image" ? URL.createObjectURL(file) : undefined,
        status: "uploading",
        attempt: 0,
      });
    }
    if (added.length > 0) {
      updateAttachments(draftKey, (items) => [...items, ...added]);
      for (const item of added) void upload(draftKey, item.id);
    }
    return [...new Set(errors)].join("；");
  };

  const removeAttachment = (id: string) => {
    const removed = attachmentsFor(draftKey).find((item) => item.id === id);
    updateAttachments(draftKey, (items) => items.filter((item) => item.id !== id));
    if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
    discard(removed?.uploaded);
  };

  const clearSentAttachments = (sent: readonly ComposerAttachment[]) => {
    takeSentAttachments(draftKey, sent);
    finalizeSentAttachments(sent);
  };

  const invalidateAttachments = (sent: readonly ComposerAttachment[]) => {
    const ids = new Set(sent.map((item) => item.id));
    updateAttachments(draftKey, (items) => items.map((item) => ids.has(item.id)
      ? { ...item, status: "error", uploaded: undefined, error: "发送未成功，请点击重试上传" }
      : item));
    sent.forEach((item) => discard(item.uploaded));
  };

  return {
    attachments,
    addFiles,
    removeAttachment,
    retryAttachment: (id: string) => { void upload(draftKey, id); },
    clearSentAttachments,
    invalidateAttachments,
    takeSentAttachments: (sent: readonly ComposerAttachment[]) => takeSentAttachments(draftKey, sent),
    finalizeSentAttachments,
    restoreFailedAttachments: (sent: readonly ComposerAttachment[], reason?: string) =>
      restoreFailedAttachments(draftKey, sent, reason),
  };
}
