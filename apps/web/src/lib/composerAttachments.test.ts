import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import React from "react";
import { renderToString } from "react-dom/server";
import { connect, disconnect } from "./client.js";
import {
  finalizeSentAttachments,
  restoreFailedAttachments,
  takeSentAttachments,
  useComposerAttachments,
} from "./composerAttachments.js";

type Composer = ReturnType<typeof useComposerAttachments>;

function captureComposer(draftKey: string): Composer {
  let composer: Composer | undefined;
  function Capture() {
    composer = useComposerAttachments(draftKey);
    return null;
  }
  renderToString(React.createElement(Capture));
  assert.ok(composer);
  return composer;
}

function fixture(t: TestContext) {
  const globals = ["WebSocket", "location"] as const;
  const descriptors = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    value: class {
      static OPEN = 1;
      readyState = 1;
      close() {}
    },
  });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { protocol: "https:", host: "attachments.test" },
  });
  t.after(() => {
    disconnect();
    globals.forEach((key, index) => {
      const descriptor = descriptors[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  });
  connect("attachment-test-token");

  // Zustand's SSR snapshot is the initial state. Read the live snapshot while
  // still calling the real React hook and rendering the real composer API.
  const useSyncExternalStore = React.useSyncExternalStore;
  t.mock.method(React, "useSyncExternalStore", <T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
  ) => useSyncExternalStore(subscribe, getSnapshot, getSnapshot));

  let nextPreview = 0;
  const revoked: string[] = [];
  t.mock.method(URL, "createObjectURL", () => `blob:attachment-test/${++nextPreview}`);
  t.mock.method(URL, "revokeObjectURL", (url: string) => { revoked.push(url); });

  const requests: { url: string; init: RequestInit }[] = [];
  const uploads: { resolve: (response: Response) => void }[] = [];
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    if (init.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
    return new Promise<Response>((resolve) => { uploads.push({ resolve }); });
  });

  return {
    composer: (key = "current") => captureComposer(`${t.name}:${key}`),
    requests,
    uploads,
    revoked,
    deleted: () => requests.filter(({ init }) => init.method === "DELETE").map(({ url }) => url),
    async waitForUploads(count: number) {
      for (let tick = 0; tick < 10 && uploads.length < count; tick++) {
        await setImmediate();
      }
      assert.equal(uploads.length, count);
    },
    async respond(index: number, body: object, status = 200) {
      for (let tick = 0; tick < 10 && !uploads[index]; tick++) {
        await setImmediate();
      }
      const upload = uploads[index];
      assert.ok(upload, `upload ${index} must already have started`);
      upload.resolve(Response.json(body, { status }));
      await setImmediate();
    },
    async succeed(index: number, id: string) {
      await this.respond(index, { id, path: `/uploads/${id}` });
    },
  };
}

function image(name = "photo.png") {
  return new File(["image bytes"], name, { type: "image/png" });
}

function document(name = "notes.txt") {
  return new File(["document bytes"], name, { type: "text/plain" });
}

async function bodyText(body: BodyInit | null | undefined): Promise<string> {
  assert.ok(body instanceof Blob);
  return body.text();
}

test("selecting attachments starts image and file uploads immediately", async (t) => {
  const f = fixture(t);
  const photo = image();
  const notes = document();

  assert.equal(f.composer().addFiles([photo, notes]), "");
  assert.deepEqual(f.composer().attachments.map(({ status }) => status), ["uploading", "uploading"]);

  await f.waitForUploads(2);
  assert.deepEqual(f.requests.map(({ url }) => url), ["/api/uploads/images", "/api/uploads/files"]);
  assert.deepEqual(
    await Promise.all(f.requests.map(({ init }) => bodyText(init.body))),
    ["image bytes", "document bytes"],
  );
  assert.equal(new Headers(f.requests[0]!.init.headers).get("Authorization"), "Bearer attachment-test-token");

  await f.succeed(1, "document-id");
  assert.deepEqual(f.composer().attachments.map(({ status }) => status), ["uploading", "ready"]);
  await f.succeed(0, "image-id");

  assert.deepEqual(f.composer().attachments.map(({ uploaded }) => uploaded), [
    { imageId: "image-id", path: "/uploads/image-id", displayName: photo.name },
    { fileId: "document-id", path: "/uploads/document-id", displayName: notes.name },
  ]);
  assert.deepEqual(f.deleted(), []);
});

test("accepts more than four images in one selection", async (context) => {
  const attachmentFixture = fixture(context);
  const photos = Array.from({ length: 8 }, (_value, index) => image(`photo-${index}.png`));

  assert.equal(attachmentFixture.composer().addFiles(photos), "");
  await attachmentFixture.waitForUploads(photos.length);
  assert.deepEqual(
    attachmentFixture.composer().attachments.map(({ file }) => file.name),
    photos.map(({ name }) => name),
  );
  assert.ok(attachmentFixture.requests.every(({ url }) => url === "/api/uploads/images"));

  await Promise.all(photos.map((_photo, index) => attachmentFixture.succeed(index, `image-${index}`)));

  assert.ok(attachmentFixture.composer().attachments.every(({ status }) => status === "ready"));
});

test("accepts additional images when a draft already has four images", async (context) => {
  const attachmentFixture = fixture(context);
  const initialPhotos = Array.from({ length: 4 }, (_value, index) => image(`initial-${index}.png`));
  const addedPhotos = Array.from({ length: 3 }, (_value, index) => image(`added-${index}.png`));

  assert.equal(attachmentFixture.composer().addFiles(initialPhotos), "");
  await Promise.all(initialPhotos.map((_photo, index) => attachmentFixture.succeed(index, `initial-${index}`)));
  assert.equal(attachmentFixture.composer().addFiles(addedPhotos), "");

  const photos = [...initialPhotos, ...addedPhotos];
  await attachmentFixture.waitForUploads(photos.length);
  assert.deepEqual(
    attachmentFixture.composer().attachments.map(({ file }) => file.name),
    photos.map(({ name }) => name),
  );

  await Promise.all(addedPhotos.map((_photo, index) => attachmentFixture.succeed(initialPhotos.length + index, `added-${index}`)));

  assert.ok(attachmentFixture.composer().attachments.every(({ status }) => status === "ready"));
});

test("drafts keep their own attachments when uploads finish after switching contexts", async (t) => {
  const f = fixture(t);
  f.composer("new-chat").addFiles([document("new.txt")]);
  f.composer("thread-one").addFiles([document("one.txt")]);
  f.composer("thread-two").addFiles([document("two.txt")]);

  await f.waitForUploads(3);
  await f.succeed(2, "two");
  await f.succeed(0, "new");
  await f.succeed(1, "one");

  assert.equal(f.composer("new-chat").attachments[0]?.file.name, "new.txt");
  assert.equal(f.composer("thread-one").attachments[0]?.uploaded?.fileId, "one");
  assert.equal(f.composer("thread-two").attachments[0]?.uploaded?.fileId, "two");
  const first = f.composer("thread-one").attachments[0]!;
  f.composer("thread-one").removeAttachment(first.id);

  assert.deepEqual(f.composer("thread-one").attachments, []);
  assert.equal(f.composer("new-chat").attachments[0]?.uploaded?.fileId, "new");
  assert.equal(f.composer("thread-two").attachments[0]?.uploaded?.fileId, "two");
  assert.deepEqual(f.deleted(), ["/api/uploads/files/one"]);
});

test("removing an uploading attachment deletes its late response without restoring it", async (t) => {
  const f = fixture(t);
  f.composer().addFiles([image()]);
  await f.waitForUploads(1);
  const selected = f.composer().attachments[0]!;

  f.composer().removeAttachment(selected.id);

  assert.deepEqual(f.composer().attachments, []);
  assert.deepEqual(f.revoked, [selected.previewUrl]);
  assert.deepEqual(f.deleted(), []);

  await f.succeed(0, "removed/image");

  assert.deepEqual(f.composer().attachments, []);
  assert.deepEqual(f.deleted(), ["/api/uploads/images/removed%2Fimage"]);
});

test("a failed upload preserves the file and can be retried", async (t) => {
  const f = fixture(t);
  const file = document();
  f.composer().addFiles([file]);
  const id = f.composer().attachments[0]!.id;

  await f.respond(0, { error: "upload temporarily unavailable" }, 503);

  const failed = f.composer().attachments[0]!;
  assert.equal(failed.status, "error");
  assert.equal(failed.error, "upload temporarily unavailable");
  assert.equal(failed.file.name, file.name);
  assert.equal(failed.uploaded, undefined);

  f.composer().retryAttachment(id);

  await f.waitForUploads(2);
  assert.equal(await bodyText(f.requests[1]?.init.body), "document bytes");
  assert.equal(f.composer().attachments[0]?.status, "uploading");
  assert.equal(f.composer().attachments[0]?.error, undefined);

  await f.succeed(1, "retried");

  assert.equal(f.composer().attachments[0]?.id, id);
  assert.equal(f.composer().attachments[0]?.status, "ready");
  assert.equal(f.composer().attachments[0]?.uploaded?.fileId, "retried");
  assert.deepEqual(f.deleted(), []);
});

test("a successful send clears only its snapshot and never deletes sent uploads", async (t) => {
  const f = fixture(t);
  f.composer().addFiles([image()]);
  await f.succeed(0, "sent");
  const sent = f.composer().attachments;

  f.composer().addFiles([document("added-while-sending.txt")]);
  f.composer("other-draft").addFiles([document("other.txt")]);
  await f.waitForUploads(3);
  const later = f.composer().attachments[1]!;
  const other = f.composer("other-draft").attachments;

  f.composer().clearSentAttachments(sent);

  assert.deepEqual(f.composer().attachments, [later]);
  assert.deepEqual(f.composer("other-draft").attachments, other);
  assert.deepEqual(f.revoked, [sent[0]!.previewUrl]);
  assert.deepEqual(f.deleted(), []);

  await f.succeed(1, "later");
  await f.succeed(2, "other");

  assert.equal(f.composer().attachments[0]?.uploaded?.fileId, "later");
  assert.equal(f.composer("other-draft").attachments[0]?.uploaded?.fileId, "other");
  assert.deepEqual(f.deleted(), []);
});

test("a failed send invalidates only sent uploads and allows uploading them again", async (t) => {
  const f = fixture(t);
  const file = document("sent.txt");
  f.composer().addFiles([file]);
  await f.succeed(0, "failed-send");
  const sent = f.composer().attachments;
  f.composer().addFiles([document("new.txt")]);
  await f.waitForUploads(2);
  const later = f.composer().attachments[1]!;

  f.composer().invalidateAttachments(sent);

  const invalidated = f.composer().attachments[0]!;
  assert.equal(invalidated.id, sent[0]!.id);
  assert.equal(invalidated.file.name, file.name);
  assert.equal(invalidated.status, "error");
  assert.equal(invalidated.uploaded, undefined);
  assert.ok(invalidated.error);
  assert.equal(f.composer().attachments[1], later);
  assert.deepEqual(f.deleted(), ["/api/uploads/files/failed-send"]);

  f.composer().retryAttachment(invalidated.id);

  await f.waitForUploads(3);
  assert.equal(await bodyText(f.requests[3]?.init.body), "document bytes");
  assert.equal(f.composer().attachments[0]?.status, "uploading");
  await f.succeed(2, "resent");
  await f.succeed(1, "new");

  assert.equal(f.composer().attachments[0]?.id, sent[0]!.id);
  assert.equal(f.composer().attachments[0]?.status, "ready");
  assert.equal(f.composer().attachments[0]?.uploaded?.fileId, "resent");
  assert.equal(f.composer().attachments[1]?.uploaded?.fileId, "new");
  assert.deepEqual(f.deleted(), ["/api/uploads/files/failed-send"]);
});

test("optimistic send detaches attachments immediately, revokes on success, or restores to target draft on failure", async (t) => {
  const f = fixture(t);
  const photo = image("optimistic.png");
  f.composer("new-chat").addFiles([photo]);
  await f.succeed(0, "opt-img");
  const sent = f.composer("new-chat").attachments;

  takeSentAttachments(`${t.name}:new-chat`, sent);
  assert.deepEqual(f.composer("new-chat").attachments, []);
  assert.deepEqual(f.revoked, []);
  assert.deepEqual(f.deleted(), []);

  // 发送失败时恢复到目标会话草稿，允许用户直接重试上传
  restoreFailedAttachments(`${t.name}:thread:1`, sent);
  const restored = f.composer("thread:1").attachments;
  assert.equal(restored.length, 1);
  assert.equal(restored[0]?.id, sent[0]!.id);
  assert.equal(restored[0]?.status, "error");
  assert.equal(restored[0]?.error, "发送未成功，请点击重试上传");
  assert.equal(restored[0]?.uploaded, undefined);
  assert.deepEqual(f.deleted(), ["/api/uploads/images/opt-img"]);

  // 发送成功时释放预览 URL 且不删除服务端已上传文件
  f.composer("ok").addFiles([image("ok.png")]);
  await f.succeed(1, "ok-img");
  const okSent = f.composer("ok").attachments;
  takeSentAttachments(`${t.name}:ok`, okSent);
  finalizeSentAttachments(okSent);
  assert.deepEqual(f.composer("ok").attachments, []);
  assert.deepEqual(f.revoked, [okSent[0]!.previewUrl]);
  assert.deepEqual(f.deleted(), ["/api/uploads/images/opt-img"]);
});

test("Android ephemeral content:// File stays uploadable and retryable after input reset", async (t) => {
  const f = fixture(t);
  const original = new File(["资产经营部工作人员招聘公告内容"], "资产经营部工作人员(信息化管理岗).pdf", {
    type: "application/pdf",
  });
  let inputAlive = true;
  const rawArrayBuffer = original.arrayBuffer.bind(original);
  Object.defineProperty(original, "arrayBuffer", {
    value: () => {
      if (!inputAlive) return Promise.reject(new DOMException("ERR_UPLOAD_FILE_CHANGED", "NotReadableError"));
      return rawArrayBuffer();
    },
  });

  // 模拟 <input type="file"> onChange 同步执行 addFiles 后立刻清空 input.value = "" 导致原始句柄失效
  assert.equal(f.composer("new-chat").addFiles([original]), "");
  inputAlive = false;

  await f.waitForUploads(1);
  assert.notEqual(f.requests[0]?.init.body, original);
  assert.equal(await bodyText(f.requests[0]?.init.body), "资产经营部工作人员招聘公告内容");
  await f.succeed(0, "first-upload");

  // 模拟新会话发送失败后跳转到会话页并点击重试上传，仍然使用内存快照成功重传
  const sent = f.composer("new-chat").attachments;
  takeSentAttachments(`${t.name}:new-chat`, sent);
  restoreFailedAttachments(`${t.name}:thread:android`, sent, "连接已断开");
  const restored = f.composer("thread:android").attachments[0]!;
  assert.equal(restored.error, "发送未成功（连接已断开），请点击重试上传");

  f.composer("thread:android").retryAttachment(restored.id);
  await f.waitForUploads(2);
  assert.equal(await bodyText(f.requests[2]?.init.body), "资产经营部工作人员招聘公告内容");
  await f.succeed(1, "retried-upload");
  assert.equal(f.composer("thread:android").attachments[0]?.status, "ready");
  assert.equal(f.composer("thread:android").attachments[0]?.uploaded?.fileId, "retried-upload");
});

test("Android extensionless or mismatched-extension images route to image API using magic bytes", async (t) => {
  const f = fixture(t);
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const webpBytes = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x00,
  ]);
  // 安卓系统通用文件选择器返回无扩展名且空 MIME 的媒体 URI，以及后缀为 .jpg 但实际为 WebP 的图片
  const mediaStorePick = new File([pngBytes], "1000023456", { type: "" });
  const wechatWebpAsJpg = new File([webpBytes], "mmexport.jpg", { type: "" });

  assert.equal(f.composer().addFiles([mediaStorePick, wechatWebpAsJpg]), "");
  await f.waitForUploads(2);

  assert.deepEqual(f.requests.map(({ url }) => url), ["/api/uploads/images", "/api/uploads/images"]);
  assert.equal(new Headers(f.requests[0]!.init.headers).get("Content-Type"), "image/png");
  assert.equal(decodeURIComponent(new Headers(f.requests[0]!.init.headers).get("X-File-Name") ?? ""), "1000023456.png");
  assert.equal(new Headers(f.requests[1]!.init.headers).get("Content-Type"), "image/webp");
  assert.deepEqual(f.composer().attachments.map(({ kind }) => kind), ["image", "image"]);
  assert.ok(f.composer().attachments[0]?.previewUrl);
});

test("transient network TypeError on mobile resume automatically retries once and preserves long extension", async (t) => {
  const f = fixture(t);
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    f.requests.push({ url, init });
    attempts += 1;
    if (attempts === 1) throw new TypeError("Failed to fetch");
    return Response.json({ id: "recovered-id", path: "/uploads/recovered-id" }, { status: 200 });
  });

  const longChineseName = `${"资产经营部工作人员信息化岗位".repeat(20)}.docx`;
  assert.equal(f.composer().addFiles([new File(["docx content"], longChineseName, { type: "" })]), "");

  for (let tick = 0; tick < 30 && f.composer().attachments[0]?.status === "uploading"; tick++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  assert.equal(attempts, 2);
  assert.equal(f.composer().attachments[0]?.status, "ready");
  assert.equal(f.composer().attachments[0]?.uploaded?.fileId, "recovered-id");
  const sentHeaderName = decodeURIComponent(new Headers(f.requests[0]!.init.headers).get("X-File-Name") ?? "");
  assert.equal(Array.from(sentHeaderName).length, 200);
  assert.ok(sentHeaderName.endsWith(".docx"), sentHeaderName);
});
