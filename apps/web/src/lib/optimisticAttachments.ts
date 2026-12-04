// 本地临时图片预览缓存：用于乐观渲染刚发送的图片消息，避免在服务端落盘
// thread.messageAttachments 之前请求 /api/uploads/images/:id 返回 404。
const previewUrls = new Map<string, string>();

export function registerOptimisticImagePreview(imageId: string, file: File): string {
  const existing = previewUrls.get(imageId);
  if (existing) return existing;
  const url = URL.createObjectURL(file);
  previewUrls.set(imageId, url);
  return url;
}

export function getOptimisticImagePreview(imageId: string): string | undefined {
  return previewUrls.get(imageId);
}

export function revokeOptimisticImagePreview(imageId: string): void {
  const url = previewUrls.get(imageId);
  if (!url) return;
  previewUrls.delete(imageId);
  URL.revokeObjectURL(url);
}

export function clearOptimisticImagePreviews(): void {
  for (const url of previewUrls.values()) {
    URL.revokeObjectURL(url);
  }
  previewUrls.clear();
}
