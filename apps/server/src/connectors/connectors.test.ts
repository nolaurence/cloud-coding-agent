import assert from "node:assert/strict";
import test from "node:test";
import type { ConnectorConfig, MessageAttachment, Project, ThreadEvent, TurnAttachment } from "@cca/protocol";
import type { CopilotManager } from "../copilot.js";
import { store } from "../store.js";
import { ConnectorManager } from "./manager.js";
import { removeUploadedImages, storeUploadedImage } from "../uploads.js";
import type { InboundConnectorMessage, ConnectorClientCallbacks, ConnectorTarget } from "./types.js";
import { normalizeFeishuMessage, parseFeishuText } from "./feishu.js";
import { QQConnectorClient, createQQMarkdownMessage, fetchQQImage, getQQImageAttachments, normalizeQQMessage } from "./qq.js";

const TEST_PROJECT = {
  id: "project-1",
  name: "Project",
  path: process.cwd(),
  ownerId: "admin",
} satisfies Project;

test("QQ 消息事件归一化会保留会话和回复目标", () => {
  assert.deepEqual(
    normalizeQQMessage("GROUP_AT_MESSAGE_CREATE", {
      id: "message-1",
      content: "  帮我检查代码  ",
      group_openid: "group-1",
      author: { member_openid: "user-1" },
    }),
    {
      eventId: "message-1",
      messageId: "message-1",
      conversationId: "group:group-1",
      conversationLabel: "QQ群 group-1",
      senderId: "user-1",
      text: "帮我检查代码",
      target: { platform: "qq", kind: "group", id: "group-1" },
    },
  );
});

test("QQ 纯图片消息可归一化并提取图片附件", () => {
  const data = {
    id: "message-image",
    content: " ",
    author: { user_openid: "user-1" },
    attachments: [{
      content_type: "image/png",
      filename: "screenshot.png",
      size: 8,
      url: "https://multimedia.nt.qq.com.cn/download/image",
    }],
  };

  assert.deepEqual(normalizeQQMessage("C2C_MESSAGE_CREATE", data), {
    eventId: "message-image",
    messageId: "message-image",
    conversationId: "private:user-1",
    conversationLabel: "QQ 私聊 user-1",
    senderId: "user-1",
    text: "",
    target: { platform: "qq", kind: "private", id: "user-1" },
  });
  assert.deepEqual(getQQImageAttachments(data), [{
    contentType: "image/png",
    filename: "screenshot.png",
    size: 8,
    url: "https://multimedia.nt.qq.com.cn/download/image",
  }]);
});

test("QQ 图片下载会校验格式并保留文件名", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const fetchImpl: typeof fetch = async (input) => {
    assert.equal(String(input), "https://multimedia.nt.qq.com.cn/download/image");
    return new Response(png, { headers: { "Content-Type": "image/png" } });
  };

  const image = await fetchQQImage({
    contentType: "image/png",
    filename: "screenshot.png",
    url: "https://multimedia.nt.qq.com.cn/download/image",
  }, fetchImpl);
  assert.equal(image.mimeType, "image/png");
  assert.equal(image.displayName, "screenshot.png");
  assert.deepEqual(image.buffer, png);
});

test("QQ 回复使用原生 Markdown 消息体", () => {
  assert.deepEqual(
    createQQMarkdownMessage(
      { platform: "qq", kind: "group", id: "group-1" },
      "## 结果\n\n- 已完成",
      7,
      "message-1",
    ),
    {
      markdown: { content: "## 结果\n\n- 已完成" },
      msg_type: 2,
      msg_seq: 7,
      msg_id: "message-1",
    },
  );
  assert.deepEqual(
    createQQMarkdownMessage(
      { platform: "qq", kind: "channel", id: "channel-1" },
      "**完成**",
      8,
    ),
    { markdown: { content: "**完成**" }, msg_type: 2 },
  );
});

test("飞书文本和富文本消息可提取为纯文本", () => {
  assert.equal(parseFeishuText("text", JSON.stringify({ text: " 你好 " })), "你好");
  assert.equal(
    parseFeishuText("post", JSON.stringify({ zh_cn: { title: "标题", content: [[{ tag: "text", text: "第一行" }, { tag: "text", text: "第二行" }]] } })),
    "第一行\n第二行",
  );
});

test("飞书消息按 chat_id 映射外部会话", () => {
  assert.deepEqual(
    normalizeFeishuMessage({
      event_id: "event-1",
      sender: { sender_id: { open_id: "open-user" } },
      message: {
        message_id: "message-1",
        chat_id: "chat-1",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "开始任务" }),
      },
    }),
    {
      eventId: "event-1",
      messageId: "message-1",
      conversationId: "chat:chat-1",
      conversationLabel: "飞书群聊 chat-1",
      senderId: "open-user",
      text: "开始任务",
      target: { platform: "feishu", kind: "chat", id: "chat-1" },
    },
  );
});

test("连接器会去重消息、复用映射会话并回传完整回复", async (t) => {
  const previousProjects = store.projects;
  const previousThreads = store.threads;
  const previousUpsertThread = store.upsertThread;
  store.projects = [{ ...TEST_PROJECT }];
  store.threads = [];
  store.upsertThread = (thread) => {
    const index = store.threads.findIndex((candidate) => candidate.id === thread.id);
    if (index >= 0) store.threads[index] = thread;
    else store.threads.push(thread);
  };
  t.after(() => {
    store.projects = previousProjects;
    store.threads = previousThreads;
    store.upsertThread = previousUpsertThread;
  });

  let sink: ((threadId: string, event: ThreadEvent) => void) | undefined;
  let callbacks: ConnectorClientCallbacks | undefined;
  let subscriptions = 0;
  let unsubscriptions = 0;
  const sent: Array<{ target: ConnectorTarget; text: string; attachments?: MessageAttachment[] }> = [];
  const generatedImages: MessageAttachment[] = [{ id: "generated.png", displayName: "生成图片.png", kind: "image", ownerId: "admin" }];
  let receivedAttachments: TurnAttachment[] | undefined;
  const fakeManager = {
    onThreadEvent(next: typeof sink) { sink = next; },
    async subscribe() { subscriptions += 1; return { kind: "snapshot", messages: [], activities: [], running: false }; },
    unsubscribe() { unsubscriptions += 1; },
    async sendMessage(threadId: string, _text: string, attachments?: TurnAttachment[]) {
      receivedAttachments = attachments;
      sink?.(threadId, {
        kind: "assistant.message",
        message: { id: "assistant-1", role: "assistant", text: _text === "只返回图片" ? "" : "任务完成", attachments: generatedImages, turnId: "turn-1", createdAt: Date.now() },
      });
      sink?.(threadId, { kind: "turn.end", turnId: "turn-1" });
    },
  } as unknown as CopilotManager;
  const config: ConnectorConfig = {
    id: "feishu-1",
    name: "飞书助手",
    platform: "feishu",
    enabled: true,
    appId: "app",
    appSecret: "secret",
    projectId: "project-1",
    model: { providerId: "copilot", modelId: "model-1" },
    ownerId: "admin",
  };
  const manager = new ConnectorManager(fakeManager, () => {}, () => {}, {
    qq: () => { throw new Error("not used"); },
    feishu: (_config, nextCallbacks) => {
      callbacks = nextCallbacks;
      return {
        async start() { nextCallbacks.onStatus("connected"); },
        async stop() {},
        async send(target, text, _replyTo, attachments) { sent.push({ target, text, attachments }); },
      };
    },
  });
  await manager.applySettings([config]);
  const message = {
    eventId: "event-1",
    messageId: "message-1",
    conversationId: "chat:chat-1",
    conversationLabel: "飞书私聊 chat-1",
    senderId: "user-1",
    text: "执行任务",
    attachments: [{
      path: "/tmp/qq-image.png",
      displayName: "qq-image.png",
      imageId: "00000000-0000-4000-8000-000000000000.png",
    }],
    target: { platform: "feishu", kind: "chat", id: "chat-1" } as const,
  };
  await callbacks!.onMessage(message);
  await callbacks!.onMessage(message);

  assert.equal(store.threads.length, 1);
  assert.equal(store.threads[0]?.modelProviderId, "copilot");
  assert.equal(subscriptions, 1);
  assert.equal(unsubscriptions, 1);
  assert.deepEqual(receivedAttachments, message.attachments);
  assert.deepEqual(sent, [{ target: message.target, text: "任务完成", attachments: generatedImages }]);
  await callbacks!.onMessage({ ...message, eventId: "event-2", messageId: "message-2", text: "只返回图片", attachments: undefined });
  assert.deepEqual(sent[1], { target: message.target, text: "", attachments: generatedImages });
  await manager.shutdown();
});

test("连接器配置切换模型后为同一外部聊天创建新会话", async (t) => {
  const previousProjects = store.projects;
  const previousThreads = store.threads;
  const previousUpsertThread = store.upsertThread;
  store.projects = [{ ...TEST_PROJECT }];
  store.threads = [];
  store.upsertThread = (thread) => {
    const index = store.threads.findIndex((candidate) => candidate.id === thread.id);
    if (index >= 0) store.threads[index] = thread;
    else store.threads.push(thread);
  };
  t.after(() => {
    store.projects = previousProjects;
    store.threads = previousThreads;
    store.upsertThread = previousUpsertThread;
  });

  let sink: ((threadId: string, event: ThreadEvent) => void) | undefined;
  let callbacks: ConnectorClientCallbacks | undefined;
  const fakeManager = {
    onThreadEvent(next: typeof sink) { sink = next; },
    async subscribe() { return { kind: "snapshot", messages: [], activities: [], running: false }; },
    unsubscribe() {},
    async sendMessage(threadId: string) {
      sink?.(threadId, { kind: "assistant.message", message: { id: randomId(), role: "assistant", text: "ok", turnId: "turn", createdAt: Date.now() } });
      sink?.(threadId, { kind: "turn.end", turnId: "turn" });
    },
  } as unknown as CopilotManager;
  const factory = (_config: ConnectorConfig, nextCallbacks: ConnectorClientCallbacks) => {
    callbacks = nextCallbacks;
    return { async start() {}, async stop() {}, async send() {} };
  };
  const manager = new ConnectorManager(fakeManager, () => {}, () => {}, { qq: factory, feishu: factory });
  const base: ConnectorConfig = {
    id: "feishu-1", name: "飞书助手", platform: "feishu", enabled: true, appId: "app", appSecret: "secret",
    projectId: "project-1", model: { providerId: "copilot", modelId: "model-1" }, ownerId: "admin",
  };
  const message = {
    eventId: "event-1", messageId: "message-1", conversationId: "chat:chat-1",
    conversationLabel: "飞书私聊 chat-1", senderId: "user-1", text: "第一条",
    target: { platform: "feishu", kind: "chat", id: "chat-1" } as const,
  };
  await manager.applySettings([base]);
  await callbacks!.onMessage(message);
  await manager.applySettings([{ ...base, model: { providerId: "copilot", modelId: "model-2" } }]);
  await callbacks!.onMessage({ ...message, eventId: "event-2", messageId: "message-2" });

  assert.equal(store.threads.length, 2);
  assert.deepEqual(store.threads.map((thread) => thread.model?.modelId), ["model-1", "model-2"]);
  await manager.shutdown();
});

test("运行中任务在热更新后使用新客户端回复", async (t) => {
  const previousProjects = store.projects;
  const previousThreads = store.threads;
  const previousUpsertThread = store.upsertThread;
  store.projects = [{ ...TEST_PROJECT }];
  store.threads = [];
  store.upsertThread = (thread) => {
    const index = store.threads.findIndex((candidate) => candidate.id === thread.id);
    if (index >= 0) store.threads[index] = thread;
    else store.threads.push(thread);
  };

  let sink: ((threadId: string, event: ThreadEvent) => void) | undefined;
  let activeThreadId = "";
  let markStarted!: () => void;
  let releaseSend!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const sendReleased = new Promise<void>((resolve) => { releaseSend = resolve; });
  const callbacks: ConnectorClientCallbacks[] = [];
  const stoppedClients: string[] = [];
  const replies: string[] = [];
  const fakeManager = {
    onThreadEvent(next: typeof sink) {
      sink = next;
      return () => { sink = undefined; };
    },
    async subscribe() { return { kind: "snapshot", messages: [], activities: [], running: false }; },
    unsubscribe() {},
    async sendMessage(threadId: string) {
      activeThreadId = threadId;
      markStarted();
      await sendReleased;
    },
  } as unknown as CopilotManager;
  const factory = (config: ConnectorConfig, nextCallbacks: ConnectorClientCallbacks) => {
    const clientName = config.appSecret;
    callbacks.push(nextCallbacks);
    return {
      async start() {},
      async stop() { stoppedClients.push(clientName); },
      async send(_target: ConnectorTarget, text: string) { replies.push(`${clientName}:${text}`); },
    };
  };
  const manager = new ConnectorManager(fakeManager, () => {}, () => {}, { qq: factory, feishu: factory });
  t.after(async () => {
    await manager.shutdown();
    store.projects = previousProjects;
    store.threads = previousThreads;
    store.upsertThread = previousUpsertThread;
  });
  const config: ConnectorConfig = {
    id: "feishu-1", name: "飞书助手", platform: "feishu", enabled: true, appId: "app", appSecret: "old",
    projectId: "project-1", model: { providerId: "copilot", modelId: "model-1" }, ownerId: "admin",
  };
  const message = {
    eventId: "event-1", messageId: "message-1", conversationId: "chat:chat-1",
    conversationLabel: "飞书私聊 chat-1", senderId: "user-1", text: "执行任务",
    target: { platform: "feishu", kind: "chat", id: "chat-1" } as const,
  };

  await manager.applySettings([config]);
  const processing = callbacks[0]!.onMessage(message);
  await started;
  await manager.applySettings([{ ...config, appSecret: "new" }]);
  sink?.(activeThreadId, {
    kind: "assistant.message",
    message: { id: "assistant-1", role: "assistant", text: "热更新完成", turnId: "turn-1", createdAt: Date.now() },
  });
  sink?.(activeThreadId, { kind: "turn.end", turnId: "turn-1" });
  releaseSend();
  await processing;

  assert.deepEqual(stoppedClients, ["old"]);
  assert.deepEqual(replies, ["new:热更新完成"]);
});

test("启用的连接器必须关联所有者自己的工作区", async (t) => {
  const previousProjects = store.projects;
  store.projects = [{ id: "project-1", name: "Project", path: process.cwd(), ownerId: "workspace-owner" }];
  t.after(() => { store.projects = previousProjects; });

  const fakeManager = { onThreadEvent() { return () => {}; } } as unknown as CopilotManager;
  const factory = () => ({ async start() {}, async stop() {}, async send() {} });
  const manager = new ConnectorManager(fakeManager, () => {}, () => {}, { qq: factory, feishu: factory });
  t.after(() => manager.shutdown());

  const config: ConnectorConfig = {
    id: "feishu-1",
    name: "飞书助手",
    platform: "feishu",
    enabled: true,
    appId: "app",
    appSecret: "secret",
    projectId: "project-1",
    model: { providerId: "copilot", modelId: "model-1" },
    ownerId: "other-user",
  };
  await assert.rejects(manager.applySettings([config]), /工作区与所有者不匹配/);

  // QQ 连接器直连个人助手，无需关联工作区即可启动
  const qqConfig: ConnectorConfig = {
    id: "qq-bot-no-ws",
    name: "QQ 个人助手",
    platform: "qq",
    enabled: true,
    appId: "app",
    appSecret: "secret",
    model: { providerId: "copilot", modelId: "model-1" },
    ownerId: "other-user",
  };
  await manager.applySettings([qqConfig]);
});

function randomId(): string {
  return Math.random().toString(36).slice(2);
}

test("QQ images accept schemeless URLs and generic MIME headers", async () => {
  for (const url of ["//multimedia.nt.qq.com.cn/image", "multimedia.nt.qq.com.cn/image", "http://multimedia.nt.qq.com.cn/image"]) {
    const result = await fetchQQImage({ url }, async (input) => {
      assert.equal(String(input), "https://multimedia.nt.qq.com.cn/image");
      return new Response(Buffer.from("GIF89a"), { headers: { "Content-Type": "application/octet-stream" } });
    });
    assert.equal(result.mimeType, "image/gif");
  }
  await assert.rejects(fetchQQImage({ url: "https://example.com/image" }, async () => new Response("not an image")), /格式不受支持/);
});

test("QQ group images and same-group quoted images reach the callback", async (t) => {
  const messages: InboundConnectorMessage[] = [];
  const replies: string[] = [];
  const ownerId = "qq-image-regression";
  const client = new QQConnectorClient({
    id: "qq-image", name: "QQ", platform: "qq", enabled: true, appId: "app", appSecret: "secret",
    projectId: "project-1", model: { providerId: "copilot", modelId: "model" }, ownerId,
    allowedUserIds: ["user-1"],
  }, { async onMessage(message) { messages.push(message); }, onStatus() {} }, async () => new Response(Buffer.from("GIF89a")));
  client.send = async (_target, text) => { replies.push(text); };
  t.after(async () => {
    await client.stop();
    for (const message of messages) removeUploadedImages(ownerId, message.attachments);
  });
  const original = {
    id: "original", group_openid: "group-1", author: { member_openid: "user-1" },
    content: "@bot", attachments: [{ url: "//multimedia.nt.qq.com.cn/image", width: 10, height: 10 }],
  };
  await client["receiveMessage"]("GROUP_AT_MESSAGE_CREATE", original);
  assert.equal(messages[0]?.attachments?.length, 1);
  await client["receiveMessage"]("GROUP_AT_MESSAGE_CREATE", {
    id: "reply", group_openid: "group-1", author: original.author, content: "describe",
    message_reference: { message_id: "original" },
  });
  assert.equal(messages[1]?.attachments?.length, 1);
  assert.notEqual(messages[0]?.attachments?.[0]?.path, messages[1]?.attachments?.[0]?.path);
  await client["receiveMessage"]("GROUP_AT_MESSAGE_CREATE", {
    id: "other-group", group_openid: "group-2", author: original.author, content: "describe",
    message_reference: { message_id: "original" },
  });
  assert.equal(messages.length, 2);
  assert.match(replies[0]!, /无法获取/);
  await client["receiveMessage"]("GROUP_AT_MESSAGE_CREATE", { ...original, id: "denied", author: { member_openid: "denied" } });
  assert.equal(messages.length, 2);
});


test("QQ sends stored images as native media in private and group conversations and multipart in channels", async (t) => {
  const ownerId = "qq-outgoing-images";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ6sAAAAASUVORK5CYII=", "base64");
  const stored = storeUploadedImage(ownerId, png, "image/png", "生成图片.png");
  const attachment = { id: stored.imageId, displayName: "生成图片.png", kind: "image" as const, ownerId };
  t.after(() => removeUploadedImages(ownerId, [stored]));
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const client = new QQConnectorClient({
    id: "qq-image-send", name: "QQ", platform: "qq", enabled: true, appId: "app", appSecret: "secret",
    projectId: "project-1", model: { providerId: "provider", modelId: "chat" }, ownerId,
  }, { async onMessage() {}, onStatus() {} }, async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    return new Response(JSON.stringify(url.includes("getAppAccessToken") ? { access_token: "test-token", expires_in: 7200 } : url.endsWith("/files") ? { file_info: "image-info" } : { id: "sent" }));
  });
  for (const kind of ["private", "group"] as const) {
    calls.length = 0;
    await client.send({ platform: "qq", kind, id: "target" }, "图片已生成", "original", [attachment]);
    const upload = calls.find((call) => call.url.endsWith("/files"));
    const uploadBody = JSON.parse(String(upload?.init?.body));
    assert.equal(uploadBody.file_data, png.toString("base64"));
    assert.equal(uploadBody.file_type, 1);
    assert.equal(uploadBody.srv_send_msg, false);
    const sent = calls.filter((call) => call.url.endsWith("/messages")).map((call) => JSON.parse(String(call.init?.body)));
    assert.equal(sent[0]?.msg_type, 2);
    assert.equal(sent[1]?.msg_type, 7);
    assert.equal(sent[1]?.media.file_info, "image-info");
    assert.equal(sent[1]?.msg_id, "original");
    assert.equal(sent[1]?.msg_seq, sent[0]?.msg_seq + 1);
  }
  calls.length = 0;
  await client.send({ platform: "qq", kind: "channel", id: "channel" }, "", "original", [attachment]);
  assert.equal(calls.length, 1);
  const body = calls[0]?.init?.body;
  assert.ok(body instanceof FormData);
  assert.equal(body.get("msg_id"), "original");
  const file = body.get("file_image");
  assert.ok(file instanceof Blob);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
  assert.equal((calls[0]?.init?.headers as Record<string,string>)["Content-Type"], undefined);
  await assert.rejects(client.send({ platform: "qq", kind: "private", id: "target" }, "", "original", [{ ...attachment, ownerId: "someone-else" }]), /所有者无效/);
});

test("QQ resolves real group names via /v2/groups/{id}/info with cache and falls back gracefully on 11253", async (t) => {
  const messages: InboundConnectorMessage[] = [];
  let infoCalls = 0;
  const client = new QQConnectorClient(
    {
      id: "qq-group-name",
      name: "QQ",
      platform: "qq",
      enabled: true,
      appId: "app",
      appSecret: "secret",
      model: { providerId: "provider", modelId: "chat" },
      ownerId: "admin",
    },
    {
      async onMessage(message) {
        messages.push(message);
      },
      onStatus() {},
    },
    async (input) => {
      const url = String(input);
      if (url.includes("getAppAccessToken")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200 }));
      }
      if (url.endsWith("/v2/groups/group-ok/info")) {
        infoCalls += 1;
        return new Response(JSON.stringify({ group_openid: "group-ok", group_name: "前端交流群" }));
      }
      if (url.endsWith("/v2/groups/group-denied/info")) {
        infoCalls += 1;
        return new Response(JSON.stringify({ code: 11253, message: "no permission" }), { status: 403 });
      }
      return new Response("{}", { status: 404 });
    },
  );
  t.after(async () => {
    await client.stop();
  });

  await client["receiveMessage"]("GROUP_AT_MESSAGE_CREATE", {
    id: "m1",
    group_openid: "group-ok",
    author: { member_openid: "u1" },
    content: "hello",
  });
  await client["receiveMessage"]("GROUP_AT_MESSAGE_CREATE", {
    id: "m2",
    group_openid: "group-ok",
    author: { member_openid: "u2" },
    content: "world",
  });
  assert.equal(messages[0]?.conversationLabel, "前端交流群");
  assert.equal(messages[1]?.conversationLabel, "前端交流群");
  assert.equal(infoCalls, 1, "group name should be cached after first lookup");

  await client["receiveMessage"]("GROUP_AT_MESSAGE_CREATE", {
    id: "m3",
    group_openid: "group-denied",
    author: { member_openid: "u1" },
    content: "fallback",
  });
  assert.equal(messages[2]?.conversationLabel, "QQ群 group-denied");
});
