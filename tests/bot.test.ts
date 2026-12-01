import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type WebSocket from "ws";
import { BotController, type BotCommand, type BotConfig } from "../src/lib/bot";

type Frame = Record<string, any>;
class FakeSocket extends EventEmitter {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: Frame[] = [];
  terminated = false;
  autoAckNotifications = true;
  constructor(readonly url: string, readonly options: Record<string, unknown>) {
    super();
    FakeSocket.instances.push(this);
  }
  open(): void { this.readyState = 1; this.emit("open"); }
  send(value: string): void {
    const frame = JSON.parse(value) as Frame;
    this.sent.push(frame);
    if (frame.cmd === "aibot_send_msg" && this.autoAckNotifications) {
      queueMicrotask(() => this.receive({ headers: { req_id: frame.headers.req_id }, errcode: 0 }));
    }
  }
  terminate(): void { this.readyState = 3; this.terminated = true; this.emit("close"); }
  receive(frame: Frame): void { this.emit("message", Buffer.from(JSON.stringify(frame))); }
  authenticate(): void {
    this.open();
    const subscribe = this.sent.find((frame) => frame.cmd === "aibot_subscribe")!;
    this.receive({ headers: { req_id: subscribe.headers.req_id }, errcode: 0 });
  }
}
const goodConfig = (): BotConfig => ({
  enabled: true,
  botId: "test-bot-id",
  botSecret: "private-bot-secret",
  allowedUsers: ["authorized-user"],
  notificationChatId: "pinned-admin-chat",
});
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function harness() {
  FakeSocket.instances = [];
  let config = goodConfig();
  const commands: BotCommand[] = [];
  const logs: unknown[] = [];
  const bot = new BotController({
    getConfig: () => config,
    onCommand: async (command) => { commands.push(command); return "操作完成"; },
    log: (...entry) => { logs.push(entry); },
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
  });
  return { bot, commands, logs, setConfig: (next: BotConfig) => { config = next; } };
}
function message(sender = "authorized-user", content = "状态", id = "message-1", chat = "attacker-chat"): Frame {
  return { cmd: "aibot_msg_callback", headers: { req_id: id }, body: {
    msgid: id, chatid: chat, from: { userid: sender }, msgtype: "text", text: { content },
  } };
}

test("bot is default-deny and will not connect without allowlist or pinned recipient", () => {
  for (const invalid of [
    { ...goodConfig(), enabled: false },
    { ...goodConfig(), botId: "" },
    { ...goodConfig(), botSecret: "" },
    { ...goodConfig(), allowedUsers: [] },
    { ...goodConfig(), notificationChatId: "" },
    { ...goodConfig(), allowedUsers: [" "] },
  ]) {
    const { bot, setConfig } = harness();
    setConfig(invalid);
    bot.start();
    assert.equal(FakeSocket.instances.length, 0);
    bot.stop();
  }
});

test("bot uses fixed TLS host and does not follow handshake redirects", () => {
  const { bot } = harness();
  try {
    bot.start();
    const socket = FakeSocket.instances[0];
    assert.equal(socket.url, "wss://openws.work.weixin.qq.com");
    assert.equal(socket.options.followRedirects, false);
    assert.equal(socket.options.perMessageDeflate, false);
    assert.equal(socket.options.maxPayload, 65_536);
    socket.authenticate();
    assert.equal(socket.sent[0].body.bot_id, "test-bot-id");
  } finally { bot.stop(); }
});

test("unauthorized callbacks and events cannot run commands or redirect notifications", async () => {
  const { bot, commands } = harness();
  try {
    bot.start();
    const socket = FakeSocket.instances[0];
    socket.authenticate();
    socket.receive(message("attacker", "更新IP", "unauthorized", "attacker-chat"));
    socket.receive({ cmd: "aibot_event_callback", headers: { req_id: "event" }, body: {
      from: { userid: "attacker" }, chatid: "attacker-chat", event: { eventtype: "enter_chat" },
    } });
    await tick();
    assert.deepEqual(commands, []);
    assert.equal(socket.sent.filter((frame) => frame.cmd === "aibot_respond_msg").length, 0);
    await bot.notify("后台检查完成");
    const push = socket.sent.find((frame) => frame.cmd === "aibot_send_msg")!;
    assert.equal(push.body.chatid, "pinned-admin-chat");
  } finally { bot.stop(); }
});

test("even an allowed user cannot implicitly change the pinned notification destination", async () => {
  const { bot, commands } = harness();
  try {
    bot.start();
    const socket = FakeSocket.instances[0];
    socket.authenticate();
    socket.receive(message("authorized-user", "状态", "status-request", "different-chat"));
    await tick();
    assert.deepEqual(commands, ["status"]);
    await bot.notify("状态通知");
    assert.equal(socket.sent.find((frame) => frame.cmd === "aibot_send_msg")!.body.chatid, "pinned-admin-chat");
    const reply = socket.sent.find((frame) => frame.cmd === "aibot_respond_msg")!;
    assert.equal(reply.headers.req_id, "status-request");
  } finally { bot.stop(); }
});

test("only exact allowed text commands run, and no login/QR/Cookie command exists", async () => {
  const { bot, commands } = harness();
  try {
    bot.start();
    const socket = FakeSocket.instances[0];
    socket.authenticate();
    for (const [index, content] of ["登录", "二维码", "Cookie", "update && shell"].entries()) {
      socket.receive(message("authorized-user", content, `unknown-${index}`));
      await tick();
    }
    assert.deepEqual(commands, []);
    assert.ok(socket.sent.filter((frame) => frame.cmd === "aibot_respond_msg").every((frame) =>
      !JSON.stringify(frame).includes("private-bot-secret")));
  } finally { bot.stop(); }
});

test("messages before authentication, unsupported types, and duplicate callbacks cannot execute", async () => {
  const { bot, commands } = harness();
  try {
    bot.start();
    const socket = FakeSocket.instances[0];
    socket.open();
    socket.receive(message());
    assert.deepEqual(commands, []);
    const subscribe = socket.sent[0];
    socket.receive({ headers: { req_id: subscribe.headers.req_id }, errcode: 0 });
    const voice = message("authorized-user", "更新IP", "voice-message");
    voice.body.msgtype = "voice";
    socket.receive(voice);
    socket.receive(message());
    await tick();
    socket.receive(message());
    await tick();
    assert.deepEqual(commands, ["status"]);
  } finally { bot.stop(); }
});

test("authorized sender command requests are rate limited", async () => {
  const { bot, commands } = harness();
  try {
    bot.start();
    const socket = FakeSocket.instances[0];
    socket.authenticate();
    for (let index = 0; index < 10; index++) {
      socket.receive(message("authorized-user", "update", `rate-${index}`));
      await tick();
    }
    assert.deepEqual(commands, ["update", "update", "update", "update"]);
  } finally { bot.stop(); }
});

test("configuration changes take effect before reconcile and revoke old socket access", async () => {
  const { bot, commands, setConfig } = harness();
  try {
    bot.start();
    const socket = FakeSocket.instances[0];
    socket.authenticate();
    setConfig({ ...goodConfig(), allowedUsers: ["new-user"] });
    socket.receive(message());
    await tick();
    assert.deepEqual(commands, []);
    await assert.rejects(bot.notify("should not send"));
    bot.reconcile();
    assert.equal(socket.terminated, true);
    assert.equal(FakeSocket.instances.length, 2);
  } finally { bot.stop(); }
});

test("stop rejects pending deliveries and old socket events cannot revive connection", async () => {
  const { bot, commands } = harness();
  bot.start();
  const socket = FakeSocket.instances[0];
  socket.authenticate();
  socket.autoAckNotifications = false;
  const pending = bot.notify("pending");
  bot.stop();
  await assert.rejects(pending, /连接已断开/);
  socket.receive(message());
  socket.emit("error", new Error("sensitive transport detail"));
  await tick();
  assert.deepEqual(commands, []);
  assert.equal(FakeSocket.instances.length, 1);
});

test("failed authentication and transport errors never enter logs with raw credentials", () => {
  const { bot, logs } = harness();
  try {
    bot.start();
    const socket = FakeSocket.instances[0];
    socket.open();
    socket.receive({ headers: { req_id: socket.sent[0].headers.req_id }, errcode: -1, errmsg: "private-bot-secret" });
    assert.ok(!JSON.stringify(logs).includes("private-bot-secret"));
    assert.equal(socket.terminated, true);
  } finally { bot.stop(); }
});

test("missing subscription acknowledgement closes the connection and backs off before retry", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { bot } = harness();
  try {
    bot.start();
    const socket = FakeSocket.instances[0];
    socket.open();
    context.mock.timers.tick(10_000);
    assert.equal(socket.terminated, true);
    assert.equal(FakeSocket.instances.length, 1);
    context.mock.timers.tick(999);
    assert.equal(FakeSocket.instances.length, 1);
    context.mock.timers.tick(1);
    assert.equal(FakeSocket.instances.length, 2);
  } finally { bot.stop(); }
});

test("missing heartbeat acknowledgement closes the connection instead of silently hanging", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { bot } = harness();
  try {
    bot.start();
    const socket = FakeSocket.instances[0];
    socket.authenticate();
    context.mock.timers.tick(25_000);
    assert.equal(socket.sent.at(-1)!.cmd, "ping");
    context.mock.timers.tick(15_000);
    assert.equal(socket.terminated, true);
  } finally { bot.stop(); }
});

test("acknowledged heartbeats retain the connection and notification failures are sanitized", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { bot } = harness();
  try {
    bot.start();
    const socket = FakeSocket.instances[0];
    socket.authenticate();
    context.mock.timers.tick(25_000);
    socket.receive({ headers: { req_id: socket.sent.at(-1)!.headers.req_id }, errcode: 0 });
    context.mock.timers.tick(15_000);
    assert.equal(socket.terminated, false);
    socket.autoAckNotifications = false;
    const pending = bot.notify("消息");
    const push = socket.sent.at(-1)!;
    socket.receive({ headers: { req_id: push.headers.req_id }, errcode: -1, errmsg: "sensitive backend value" });
    await assert.rejects(pending, (error: Error) => {
      assert.ok(!error.message.includes("sensitive backend value"));
      return true;
    });
  } finally { bot.stop(); }
});
