import { createHash, randomUUID } from "node:crypto";
import WebSocket from "ws";
import { notificationText } from "./notifications";

export interface BotConfig {
  enabled: boolean;
  botId: string;
  botSecret: string;
  allowedUsers: string[];
  notificationChatId: string;
}

export type BotCommand = "status" | "update";
export interface BotOptions {
  getConfig: () => BotConfig;
  onCommand: (command: BotCommand) => Promise<string>;
  log: (level: "info" | "warn" | "error", event: string, message: string) => void;
  WebSocketImpl?: typeof WebSocket;
}

type Frame = Record<string, unknown>;
type Pending = {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
const WS_URL = "wss://openws.work.weixin.qq.com";
const asObject = (value: unknown): Frame => value && typeof value === "object" && !Array.isArray(value) ? value as Frame : {};
const identifier = (value: unknown, max = 128): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && !/[\s\p{Cc}]/u.test(value);

function safeConfig(value: BotConfig): BotConfig | null {
  if (!value.enabled || !identifier(value.botId) || !identifier(value.botSecret, 512) ||
      !identifier(value.notificationChatId, 256) || !Array.isArray(value.allowedUsers) ||
      value.allowedUsers.length < 1 || value.allowedUsers.length > 128 ||
      !value.allowedUsers.every((item) => identifier(item))) return null;
  return {
    enabled: true,
    botId: value.botId,
    botSecret: value.botSecret,
    notificationChatId: value.notificationChatId,
    allowedUsers: [...new Set(value.allowedUsers)].sort(),
  };
}

/** This digest is only a change detector, never an authentication credential. */
const fingerprint = (value: BotConfig): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * Single-process WeCom bot. No remote QR login, Cookie management, media upload,
 * implicit recipient discovery, or legacy password-in-header command endpoint.
 */
export class BotController {
  private readonly options: BotOptions;
  private running = false;
  private socket: WebSocket | null = null;
  private authenticated = false;
  private config: BotConfig | null = null;
  private configFingerprint = "";
  private generation = 0;
  private backoff = 1_000;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  private heartbeatDeadline?: ReturnType<typeof setTimeout>;
  private subscribeId = "";
  private heartbeatId = "";
  private pending = new Map<string, Pending>();
  private seen = new Map<string, number>();
  private rates = new Map<string, { start: number; count: number }>();
  private commandBusy = false;

  constructor(options: BotOptions) { this.options = options; }

  start(): void {
    this.running = true;
    this.reconcile();
  }

  stop(): void {
    this.running = false;
    this.disconnect();
    this.config = null;
    this.configFingerprint = "";
    this.seen.clear();
    this.rates.clear();
  }

  reconcile(): void {
    if (!this.running) return;
    let next: BotConfig | null;
    try { next = safeConfig(this.options.getConfig()); } catch { next = null; }
    const nextFingerprint = next ? fingerprint(next) : "";
    if (nextFingerprint === this.configFingerprint && (this.socket || this.reconnectTimer || !next)) return;
    this.disconnect();
    this.rates.clear();
    this.seen.clear();
    this.config = next;
    this.configFingerprint = nextFingerprint;
    if (next) {
      this.backoff = 1_000;
      this.connect();
    }
  }

  async notify(message: string): Promise<void> {
    const config = this.currentConfig();
    if (!config || !this.authenticated) throw new Error("智能机器人未连接或配置不完整");
    const content = notificationText(message);
    // The destination comes exclusively from saved administrator configuration.
    await this.request("aibot_send_msg", {
      chatid: config.notificationChatId,
      msgtype: "markdown",
      markdown: { content },
    });
  }

  private currentConfig(): BotConfig | null {
    try {
      const live = safeConfig(this.options.getConfig());
      return this.running && live && this.config && fingerprint(live) === this.configFingerprint ? this.config : null;
    } catch { return null; }
  }

  private disconnect(): void {
    this.generation++;
    this.authenticated = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    clearTimeout(this.handshakeTimer);
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.heartbeatDeadline);
    this.handshakeTimer = this.heartbeatTimer = this.heartbeatDeadline = undefined;
    this.heartbeatId = this.subscribeId = "";
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      // Keep its error listener attached, but generation-check every callback.
      try { socket.terminate(); } catch { /* no raw transport error logging */ }
    }
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("智能机器人连接已断开"));
    }
    this.pending.clear();
  }

  private connect(): void {
    const config = this.currentConfig();
    if (!config) return;
    const generation = ++this.generation;
    let socket: WebSocket;
    try {
      const Socket = this.options.WebSocketImpl ?? WebSocket;
      socket = new Socket(WS_URL, {
        followRedirects: false,
        handshakeTimeout: 10_000,
        maxPayload: 65_536,
        perMessageDeflate: false,
      });
    } catch {
      this.retry();
      return;
    }
    this.socket = socket;
    const active = () => this.running && generation === this.generation && this.socket === socket;
    socket.on("open", () => {
      if (!active() || !this.currentConfig()) return;
      this.subscribeId = `subscribe_${randomUUID()}`;
      try {
        this.send({ cmd: "aibot_subscribe", headers: { req_id: this.subscribeId }, body: { bot_id: config.botId, secret: config.botSecret } });
      } catch { this.fail(); return; }
      this.handshakeTimer = setTimeout(() => { if (active()) this.fail(); }, 10_000);
      this.handshakeTimer.unref();
    });
    socket.on("message", (raw) => {
      if (!active() || !this.currentConfig()) return;
      let frame: Frame;
      try {
        const text = raw.toString();
        if (Buffer.byteLength(text, "utf8") > 65_536) return;
        frame = asObject(JSON.parse(text));
      } catch { return; }
      this.receive(frame, generation);
    });
    socket.on("error", () => { if (active()) this.fail(); });
    socket.on("close", () => { if (active()) this.fail(); });
  }

  private retry(): void {
    if (!this.running || !this.currentConfig() || this.reconnectTimer) return;
    const generation = this.generation;
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 60_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (generation === this.generation && this.running) this.connect();
    }, delay);
    this.reconnectTimer.unref();
  }

  private fail(): void {
    this.disconnect();
    this.options.log("warn", "bot.connection", "智能机器人连接中断，将自动重连");
    this.retry();
  }

  private send(frame: Frame): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN || !this.currentConfig()) throw new Error("智能机器人未连接");
    this.socket.send(JSON.stringify(frame));
  }

  private request(cmd: string, body: Frame): Promise<void> {
    if (this.pending.size >= 16) return Promise.reject(new Error("机器人通知过于频繁"));
    const reqId = `request_${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error("企业微信未确认机器人通知"));
      }, 10_000);
      this.pending.set(reqId, { resolve, reject, timer });
      try { this.send({ cmd, headers: { req_id: reqId }, body }); }
      catch {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(new Error("智能机器人通知发送失败"));
      }
    });
  }

  private receive(frame: Frame, generation: number): void {
    const reqId = asObject(frame.headers).req_id;
    if (reqId === this.subscribeId && this.subscribeId) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
      this.subscribeId = "";
      if (frame.errcode !== 0) { this.fail(); return; }
      this.authenticated = true;
      this.backoff = 1_000;
      this.options.log("info", "bot.connected", "智能机器人已连接");
      this.heartbeatTimer = setInterval(() => this.heartbeat(), 25_000);
      this.heartbeatTimer.unref();
      return;
    }
    if (!this.authenticated) return;
    if (reqId === this.heartbeatId && this.heartbeatId) {
      clearTimeout(this.heartbeatDeadline);
      this.heartbeatDeadline = undefined;
      this.heartbeatId = "";
      if (frame.errcode !== 0) this.fail();
      return;
    }
    if (typeof reqId === "string" && this.pending.has(reqId)) {
      const pending = this.pending.get(reqId)!;
      clearTimeout(pending.timer);
      this.pending.delete(reqId);
      if (frame.errcode === 0) pending.resolve();
      else pending.reject(new Error("企业微信拒绝了机器人通知"));
      return;
    }
    // Ignore all events: they must never discover or modify notification routing.
    if (frame.cmd !== "aibot_msg_callback") return;
    const config = this.currentConfig();
    const body = asObject(frame.body);
    const sender = asObject(body.from).userid;
    // Check sender BEFORE deduplication, replies, commands, counters or other state.
    if (!config || typeof sender !== "string" || !config.allowedUsers.includes(sender)) return;
    if (typeof reqId !== "string" || !/^[\x21-\x7e]{1,200}$/.test(reqId) || body.msgtype !== "text") return;
    const content = asObject(body.text).content;
    if (typeof content !== "string" || content.length > 128) return;
    const now = Date.now();
    for (const [id, until] of this.seen) if (until <= now) this.seen.delete(id);
    const messageId = typeof body.msgid === "string" && body.msgid.length <= 200 ? body.msgid : reqId;
    const key = `${sender}:${messageId}`;
    if (this.seen.has(key)) return;
    if (this.seen.size >= 512) this.seen.delete(this.seen.keys().next().value!);
    this.seen.set(key, now + 300_000);
    const rate = this.rates.get(sender);
    if (!rate || now - rate.start >= 60_000) this.rates.set(sender, { start: now, count: 1 });
    else {
      if (rate.count >= 4) return;
      rate.count++;
    }
    const command: BotCommand | null = ["状态", "status"].includes(content.trim()) ? "status"
      : ["更新IP", "更新 IP", "update"].includes(content.trim()) ? "update" : null;
    if (!command) { this.reply(reqId, "仅支持“状态”和“更新IP”。登录操作请在管理网页完成。", generation); return; }
    if (this.commandBusy) { this.reply(reqId, "正在处理上一项请求，请稍后重试。", generation); return; }
    this.commandBusy = true;
    const startingFingerprint = this.configFingerprint;
    void (async () => {
      try {
        const text = await this.options.onCommand(command);
        const live = this.currentConfig();
        if (live && live.allowedUsers.includes(sender) && startingFingerprint === this.configFingerprint) this.reply(reqId, text, generation);
      } catch {
        this.reply(reqId, "操作失败，请在管理网页查看状态。", generation);
      } finally { this.commandBusy = false; }
    })();
  }

  private heartbeat(): void {
    if (!this.authenticated || !this.currentConfig()) return;
    if (this.heartbeatId) { this.fail(); return; }
    this.heartbeatId = `ping_${randomUUID()}`;
    try { this.send({ cmd: "ping", headers: { req_id: this.heartbeatId } }); }
    catch { this.fail(); return; }
    this.heartbeatDeadline = setTimeout(() => this.fail(), 15_000);
    this.heartbeatDeadline.unref();
  }

  private reply(reqId: string, message: string, generation: number): void {
    if (generation !== this.generation || !this.authenticated || !this.currentConfig()) return;
    try {
      this.send({ cmd: "aibot_respond_msg", headers: { req_id: reqId }, body: {
        msgtype: "stream", stream: { id: randomUUID(), finish: true, content: notificationText(message) },
      } });
    } catch { /* Never forward raw exceptions or received frames to the user/log. */ }
  }
}
