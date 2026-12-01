import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { after, before, test } from "node:test";
import { NextRequest, NextResponse } from "next/server";
import { changePassword, clearSession, COOKIE_NAME, login, requireCsrf, requireHost, requireOrigin, sessionAuth, setSession, setup } from "../src/lib/auth";
import { csrfFor, decryptSecret, encryptSecret, hashPassword, tokenHash } from "../src/lib/crypto";
import { AppError } from "../src/lib/errors";
import { SESSION_TTL, Store } from "../src/lib/store";
import { defaultSettings } from "../src/lib/types";
import { appId, parsedSettings, verifyContent, verifyName } from "../src/lib/validation";
import { Engine } from "../src/lib/engine";
import {BrowserLoginManager} from "../src/lib/browser-login";
import {LoginQrNotifications} from "../src/lib/login-qr-notifications";
import { DELETE as deleteRoute, GET as getRoute, POST as postRoute, PUT as putRoute } from "../src/app/api/[...path]/route";

const password = "test-password-with-entropy-2026";
const nextPassword = "replacement-password-2026";
const origin = "https://helper.example.test";
let oldHash: string;
let newHash: string;
const priorOrigin = process.env.APP_ORIGIN;
const priorKeyFile = process.env.MASTER_KEY_FILE;
before(async () => {
  process.env.APP_ORIGIN = origin;
  delete process.env.MASTER_KEY_FILE;
  [oldHash, newHash] = await Promise.all([hashPassword(password), hashPassword(nextPassword)]);
});
after(() => {
  if (priorOrigin === undefined) delete process.env.APP_ORIGIN; else process.env.APP_ORIGIN = priorOrigin;
  if (priorKeyFile === undefined) delete process.env.MASTER_KEY_FILE; else process.env.MASTER_KEY_FILE = priorKeyFile;
});

function removeTestDirectory(dir: string) {
  const absolute = resolve(dir);
  assert.ok(absolute.startsWith(resolve(tmpdir()) + sep));
  assert.ok(basename(absolute).startsWith("wework-security-"));
  rmSync(absolute, { recursive: true, force: true });
}
function fixture(initialized = true) {
  const dir = mkdtempSync(join(tmpdir(), "wework-security-"));
  const store = new Store(dir);
  if (initialized) { store.finishSetup(oldHash); store.removeSetupToken(); }
  return { dir, store, close: () => { store.close(); removeTestDirectory(dir); } };
}
function denied(status: number) { return (error: unknown) => error instanceof AppError && error.status === status; }
function request(headers: Record<string, string> = {}) {
  return new NextRequest(`${origin}/api/settings`, { headers: { host: "helper.example.test", origin, ...headers } });
}

test("setup requires a local bootstrap token, enforces password strength and is one-time", async () => {
  const f = fixture(false);
  try {
    await assert.rejects(setup(f.store, password, "unknown"), denied(401));
    assert.equal(f.store.initialized, false);
    const token = f.store.setupToken();
    await assert.rejects(setup(f.store, "short", token), denied(400));
    await setup(f.store, password, token);
    assert.equal(f.store.initialized, true);
    assert.equal(readdirSync(f.dir).includes("setup-token"), false);
    assert.ok(f.store.get("password")?.startsWith("scrypt-v1$"));
    assert.notEqual(f.store.get("password"), password);
    await assert.rejects(setup(f.store, nextPassword, token), denied(409));
  } finally { f.close(); }
});

test("parallel setup cannot replace the first administrator password", async () => {
  const f = fixture(false);
  try {
    const token = f.store.setupToken();
    const results = await Promise.allSettled([setup(f.store, password, token), setup(f.store, nextPassword, token)]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(results.filter((result) => result.status === "rejected").length, 1);
    assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key='password'").get()?.n, 1);
  } finally { f.close(); }
});

test("credential encryption authenticates ciphertext and credential names and never stores raw values", () => {
  const f = fixture();
  try {
    const cookie = "wwrtx.sid=private-cookie-123456; wwrtx.ltype=1";
    const botSecret = "private-bot-secret-987654";
    f.store.setSecret("cookie", cookie);
    f.store.setSecret("botSecret", botSecret);
    assert.equal(f.store.secret("cookie"), cookie);
    const ciphertext = f.store.get("secret:cookie")!;
    assert.ok(ciphertext.startsWith("v1."));
    assert.ok(!ciphertext.includes(cookie));
    assert.throws(() => decryptSecret(f.store.key, "botSecret", ciphertext));
    const altered = ciphertext.slice(0, -4) + "AAAA";
    assert.throws(() => decryptSecret(f.store.key, "cookie", altered));
    const fresh = encryptSecret(f.store.key, "cookie", cookie);
    assert.notEqual(fresh, ciphertext, "random nonce prevents deterministic encryption");
    for (const name of readdirSync(f.dir).filter((name) => name.startsWith("helper.sqlite"))) {
      const content = readFileSync(join(f.dir, name));
      assert.equal(content.includes(Buffer.from(cookie)), false);
      assert.equal(content.includes(Buffer.from(botSecret)), false);
      assert.equal(content.includes(Buffer.from(password)), false);
    }
  } finally { f.close(); }
});

test("a missing encryption key fails closed rather than silently replacing credentials", () => {
  const f = fixture();
  const dir = f.dir;
  f.store.setSecret("cookie", "sensitive-cookie");
  f.store.close();
  try {
    unlinkSync(join(dir, "master.key"));
    assert.throws(() => new Store(dir), /Encryption key missing/);
    assert.equal(readdirSync(dir).includes("master.key"), false);
  } finally { removeTestDirectory(dir); }
});

test("sessions store only token hashes, are bounded, expire and revoke immediately", () => {
  const f = fixture();
  try {
    const now = 2_000_000_000_000;
    const token = f.store.createSession(now);
    const row = f.store.session(token, now)!;
    assert.equal(row.hash, tokenHash(token));
    assert.notEqual(row.hash, token);
    assert.equal(f.store.session(token, now + SESSION_TTL), null);
    assert.equal(f.store.session("not-a-token", now), null);
    f.store.revoke(token);
    assert.equal(f.store.session(token, now), null);
    for (let i = 0; i < 20; i++) f.store.createSession(now + i);
    assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n, 10);
    f.store.revokeAll();
    assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n, 0);
  } finally { f.close(); }
});

test("authentication never accepts a management password or arbitrary X-API-KEY", () => {
  const f = fixture();
  try {
    assert.throws(() => sessionAuth(f.store, request({ "x-api-key": password })), denied(401));
    assert.throws(() => sessionAuth(f.store, request({ cookie: `${COOKIE_NAME}=${password}` })), denied(401));
    const token = f.store.createSession();
    assert.throws(() => sessionAuth(f.store, request({ "x-api-key": token })), denied(401));
    const authenticated = sessionAuth(f.store, request({ cookie: `${COOKIE_NAME}=${token}` }));
    assert.equal(authenticated.id, tokenHash(token));
    assert.equal(authenticated.csrfToken, csrfFor(f.store.key, token));
    f.store.revoke(token);
    assert.throws(() => sessionAuth(f.store, request({ cookie: `${COOKIE_NAME}=${token}` })), denied(401));
  } finally { f.close(); }
});

test("Host checks ignore spoofed proxy headers and Origin plus CSRF token are required", () => {
  const f = fixture();
  try {
    const token = f.store.createSession();
    const csrf = csrfFor(f.store.key, token);
    requireHost(request());
    requireOrigin(request());
    requireCsrf(request({ "x-csrf-token": csrf }), csrf);
    assert.throws(() => requireHost(request({ host: "attacker.example", "x-forwarded-host": "helper.example.test" })), denied(403));
    assert.throws(() => requireOrigin(request({ origin: "https://attacker.example" })), denied(403));
    assert.throws(() => requireOrigin(request({ "sec-fetch-site": "cross-site" })), denied(403));
    assert.throws(() => requireCsrf(request(), csrf), denied(403));
    assert.throws(() => requireCsrf(request({ "x-csrf-token": token }), csrf), denied(403));
    assert.throws(() => requireCsrf(request({ origin: "https://attacker.example", "x-csrf-token": csrf }), csrf), denied(403));
    const otherToken = f.store.createSession();
    assert.throws(() => requireCsrf(request({ "x-csrf-token": csrfFor(f.store.key, otherToken) }), csrf), denied(403));
  } finally { f.close(); }
});

test("session cookies are HttpOnly Secure SameSite Strict and logout expires them", () => {
  const response = setSession(NextResponse.json({ ok: true }), "test-session");
  const cookie = response.headers.get("set-cookie")!;
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /Secure/i);
  assert.match(cookie, /SameSite=strict/i);
  assert.match(cookie, /Path=\//i);
  assert.match(clearSession(NextResponse.json({ ok: true })).headers.get("set-cookie")!, /Max-Age=0/i);
});

test("login failures are limited globally and persist across process/store restarts", async () => {
  const f = fixture();
  let reopened: Store | undefined;
  try {
    for (let i = 0; i < 5; i++) await assert.rejects(login(f.store, "incorrect-password"), denied(401));
    await assert.rejects(login(f.store, password), denied(429));
    f.store.close();
    reopened = new Store(f.dir);
    await assert.rejects(login(reopened, password), denied(429));
    assert.ok(!JSON.stringify(reopened.logs()).includes("incorrect-password"));
  } finally {
    if (reopened) reopened.close(); else f.store.close();
    removeTestDirectory(f.dir);
  }
});

test("a password change revokes all active sessions", async () => {
  const f = fixture();
  try {
    const first = await login(f.store, password);
    const second = await login(f.store, password);
    await changePassword(f.store, password, nextPassword);
    assert.equal(f.store.session(first), null);
    assert.equal(f.store.session(second), null);
    await assert.rejects(login(f.store, password), denied(401));
    const fresh = await login(f.store, nextPassword);
    assert.ok(f.store.session(fresh));
  } finally { f.close(); }
});

test("in-flight old-password login cannot create a session after password replacement", async () => {
  const f = fixture();
  try {
    const pending = login(f.store, password);
    // login has captured the old hash and is awaiting scrypt. This synchronous
    // change models another request committing a new password before it settles.
    f.store.transaction(() => { f.store.set("password", newHash); f.store.revokeAll(); });
    await assert.rejects(pending, (error: unknown) => error instanceof AppError);
    assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n, 0);
  } finally { f.close(); }
});

test("an in-flight password change cannot overwrite a newer committed password", async () => {
  const f = fixture();
  try {
    const pending = changePassword(f.store, password, "stale-competing-password");
    f.store.transaction(() => { f.store.set("password", newHash); f.store.revokeAll(); });
    await assert.rejects(pending, (error: unknown) => error instanceof AppError);
    assert.equal(f.store.get("password"), newHash);
  } finally { f.close(); }
});

test("password changes recheck the initiating session after expensive password derivation", async () => {
  const f = fixture();
  try {
    const token = f.store.createSession();
    const original = f.store.get("password");
    const pending = changePassword(f.store, password, nextPassword, () => {
      if (!f.store.session(token)) throw new AppError(401, "UNAUTHENTICATED", "session revoked");
    });
    f.store.revoke(token);
    await assert.rejects(pending, denied(401));
    assert.equal(f.store.get("password"), original);
  } finally { f.close(); }
});

test("logs have bounded retention and messages without uncontrolled newlines or URLs", () => {
  const f = fixture();
  try {
    for (let i = 0; i < 1_010; i++) f.store.log("info", "test.event", `event ${i}`);
    f.store.log("warn", "test\n.invalid", "password=secret-password token=private-token https://example.test/?key=private-key\n" + "x".repeat(1_000));
    assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM logs").get()?.n, 1_000);
    assert.equal(f.store.logs().length, 100);
    const latest = f.store.logs()[0];
    assert.ok(latest.message.length <= 300);
    assert.ok(!latest.message.includes("\n"));
    for (const secret of ["secret-password", "private-token", "private-key"]) assert.ok(!latest.message.includes(secret));
    assert.ok(f.store.logs()[0].id > f.store.logs()[99].id);
  } finally { f.close(); }
});

test("verification file validation blocks path traversal and arbitrary served content", () => {
  assert.equal(verifyName("WW_verify_Ab123.txt"), "WW_verify_Ab123.txt");
  assert.equal(verifyContent("abc_123-code"), "abc_123-code");
  for (const name of ["../WW_verify_abc.txt", "..\\WW_verify_abc.txt", "%2e%2e/WW_verify_abc.txt", "anything.txt", "WW_verify_abc.txt.html", "WW_verify_abc\u0000.txt"]) assert.throws(() => verifyName(name));
  for (const content of ["<script>alert(1)</script>", "line1\nline2", "", "x".repeat(257)]) assert.throws(() => verifyContent(content));
});

test("settings ignore unknown properties and cannot enable dangerous defaults", () => {
  assert.equal(defaultSettings.qrNotificationEnabled,false);
  assert.throws(() => parsedSettings({qrNotificationEnabled:true},defaultSettings));
  assert.throws(() => parsedSettings({qrNotificationEnabled:"true",webhookEnabled:true},defaultSettings));
  assert.equal(parsedSettings({qrNotificationEnabled:true,webhookEnabled:true},defaultSettings).settings.qrNotificationEnabled,true);
  assert.throws(() => parsedSettings({ autoUpdate: true }, defaultSettings));
  assert.throws(() => parsedSettings({ botEnabled: true }, defaultSettings));
  assert.throws(() => parsedSettings({ webhookUrl: "http://127.0.0.1/private" }, defaultSettings));
  assert.throws(() => parsedSettings({ pinnedIps: ["127.0.0.1"] }, defaultSettings));
  assert.throws(() => appId("1000004"));
  const result = parsedSettings({ admin_token: "injected", cookie: "secret", password: "ignored", checkIntervalMinutes: 10 }, defaultSettings);
  assert.equal(result.settings.checkIntervalMinutes, 10);
  assert.equal("admin_token" in result.settings, false);
  assert.equal("cookie" in result.settings, false);
  assert.equal("password" in result.settings, false);
  assert.deepEqual(result.secrets, {});
});

type RuntimeHolder = { weworkRuntime?: { store: Store; engine: Engine; loginQr:LoginQrNotifications } };
function routeFixture(deps?: ConstructorParameters<typeof Engine>[1]) {
  const f = fixture();
  const holder = globalThis as unknown as RuntimeHolder;
  const prior = holder.weworkRuntime;
  const engine = new Engine(f.store, deps);
  const loginQr=new LoginQrNotifications(f.store,engine,new BrowserLoginManager(f.store,engine,{worker:null,cleanupIntervalMs:0}));
  holder.weworkRuntime = { store: f.store, engine, loginQr };
  const token = f.store.createSession();
  const csrf = csrfFor(f.store.key, token);
  return { ...f, engine, token, csrf, close: () => { engine.stop(); holder.weworkRuntime = prior; f.close(); } };
}
function routeRequest(path: string, method = "GET", token?: string, csrf?: string, data?: unknown, extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = { host: "helper.example.test", origin, ...extraHeaders };
  if (token) headers.cookie = `${COOKIE_NAME}=${token}`;
  if (csrf) headers["x-csrf-token"] = csrf;
  if (data !== undefined && !headers["content-type"]) headers["content-type"] = "application/json";
  const req = new NextRequest(`${origin}/api/${path}`, { method, headers, ...(data !== undefined ? { body: JSON.stringify(data) } : {}) });
  const context = { params: Promise.resolve({ path: path.split("/") }) };
  const handler = method === "GET" ? getRoute : method === "DELETE" ? deleteRoute : method === "PUT" ? putRoute : postRoute;
  return handler(req, context);
}

test("notification QR metadata and resend retain authentication, CSRF and fixed-destination boundaries",async()=>{
 const f=routeFixture();try{
  assert.equal((await routeRequest("state")).status,401);
  assert.equal((await routeRequest("notifications/login-qr/resend","POST")).status,401);
  assert.equal((await routeRequest("notifications/login-qr/resend","POST",f.token,undefined,{})).status,403);
  const state=await routeRequest("state","GET",f.token);assert.equal(state.status,200);
  const data=await state.json();assert.equal(data.notificationLogin.enabled,false);assert.equal(data.notificationLogin.active,false);
  assert.ok(!JSON.stringify(data).includes("cookie"));assert.ok(!JSON.stringify(data).includes("webhookUrl"));
  const disabled=await routeRequest("notifications/login-qr/resend","POST",f.token,f.csrf,{});assert.equal(disabled.status,409);assert.equal((await disabled.json()).code,"QR_NOTIFICATION_DISABLED");
 }finally{f.close()}
});

test("manual update returns a sanitized IP-consensus diagnostic through the authenticated route", async () => {
  let logins = 0, writes = 0, notices = 0;
  const message = "公网 IPv4 检测未确认；4.itdog.cn=network";
  const failure = new AppError(502, "PUBLIC_IP_UNCONFIRMED", message);
  Object.setPrototypeOf(failure, Error.prototype); // Same brand, a separate module's prototype.
  const f = routeFixture({
    detectPublicIPv4: async () => { throw failure; },
    checkLogin: async () => { logins++;return { valid: true }; },
    saveTrustedIps: async () => { writes++; },
    syncApps: async () => [],
    sendWebhook: async () => { notices++; },
  });
  try {
    f.store.setSettings({ ...f.store.settings(), allowManagedIpReplace: true });
    f.store.addApp("5629500000000123", "Synthetic application", true);
    f.store.setSecret("cookie", "synthetic-cookie-never-sent");
    const response = await routeRequest("run", "POST", f.token, f.csrf, { force: true });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: message, code: "PUBLIC_IP_UNCONFIRMED" });
    assert.equal(logins, 0);assert.equal(writes, 0);assert.equal(notices, 0);
    assert.equal(f.store.get("last-run"), null);
    assert.ok(f.store.logs().some((entry) => entry.event === "ip.detection_failed"));
    f.engine.assertIdle();
  } finally { f.close(); }
});

test("every sensitive API path rejects anonymous callers and X-API-KEY bypasses", async () => {
  const f = routeFixture();
  try {
    const paths = [
      ["status", "GET"], ["apps", "GET"], ["settings", "GET"], ["logs", "GET"], ["verification", "GET"],
      ["apps", "POST"], ["apps/sync", "POST"], ["login/check", "POST"], ["run", "POST"], ["qr", "POST"],
      ["qr/test/poll", "POST"], ["credentials", "POST"], ["credentials", "DELETE"], ["password", "POST"], ["logout", "POST"],
    ];
    for (const [path, method] of paths) {
      const response = await routeRequest(path, method, undefined, undefined, undefined, { "x-api-key": password });
      assert.equal(response.status, 401, `${method} ${path}`);
      assert.equal(response.headers.get("cache-control"), "no-store, max-age=0");
    }
  } finally { f.close(); }
});

test("protected routes enforce host, origin and CSRF before any settings mutation", async () => {
  const f = routeFixture();
  try {
    assert.equal((await routeRequest("settings", "PUT", f.token, undefined, { checkIntervalMinutes: 17 })).status, 403);
    assert.equal((await routeRequest("settings", "PUT", f.token, f.csrf, { checkIntervalMinutes: 17 }, { origin: "https://attacker.example" })).status, 403);
    assert.equal((await routeRequest("settings", "PUT", f.token, f.csrf, { checkIntervalMinutes: 17 }, { host: "attacker.example", "x-forwarded-host": "helper.example.test" })).status, 403);
    assert.equal(f.store.settings().checkIntervalMinutes, defaultSettings.checkIntervalMinutes);
  } finally { f.close(); }
});

test("settings and status APIs never return stored Cookie, BotSecret, Webhook key or password", async () => {
  const f = routeFixture();
  try {
    f.store.setSecret("cookie", "private-cookie-at-rest-value");
    f.store.setSecret("botId", "private-bot-id");
    f.store.setSecret("botSecret", "private-bot-secret-value");
    f.store.setSecret("webhookUrl", "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=private-webhook-key");
    for (const path of ["settings", "status", "logs", "apps"]) {
      const response = await routeRequest(path, "GET", f.token);
      assert.equal(response.status, 200);
      const serialized = await response.text();
      for (const secret of ["private-cookie-at-rest-value", "private-bot-id", "private-bot-secret-value", "private-webhook-key", password, oldHash]) assert.ok(!serialized.includes(secret), `${path} disclosed ${secret}`);
    }
    assert.equal((await routeRequest("credentials", "GET", f.token)).status, 404);
  } finally { f.close(); }
});

test("logout immediately revokes access to status and QR poll and clears browser cookie", async () => {
  const f = routeFixture();
  try {
    const response = await routeRequest("logout", "POST", f.token, f.csrf);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("set-cookie")!, /Max-Age=0/);
    assert.equal((await routeRequest("status", "GET", f.token)).status, 401);
    assert.equal((await routeRequest("qr/unused-id/poll", "POST", f.token, f.csrf)).status, 401);
    assert.equal(f.store.session(f.token), null);
  } finally { f.close(); }
});

test("API bounds body sizes and refuses unsupported content types before storing credentials", async () => {
  const f = routeFixture();
  try {
    const oversized = await routeRequest("credentials", "POST", f.token, f.csrf, { cookie: "x".repeat(65_537) });
    assert.equal(oversized.status, 413);
    const unsupported = await routeRequest("credentials", "POST", f.token, f.csrf, { cookie: "x" }, { "content-type": "text/plain" });
    assert.equal(unsupported.status, 415);
    assert.equal(f.store.secret("cookie"), "");
  } finally { f.close(); }
});

function delayedBodyRequest(path: string, token: string, csrf: string) {
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(controller) { streamController = controller; } });
  const native = new Request(`${origin}/api/${path}`, {
    method: "PUT", headers: { host: "helper.example.test", origin, cookie: `${COOKIE_NAME}=${token}`, "x-csrf-token": csrf, "content-type": "application/json" },
    body: stream, duplex: "half",
  } as RequestInit);
  const pending = putRoute(new NextRequest(native), { params: Promise.resolve({ path: path.split("/") }) });
  return { pending, finish: (data: unknown) => { streamController.enqueue(Buffer.from(JSON.stringify(data))); streamController.close(); } };
}

test("a session revoked while the request body streams cannot commit a settings change", async () => {
  const f = routeFixture();
  try {
    const slow = delayedBodyRequest("settings", f.token, f.csrf);
    await new Promise<void>((resolve) => setImmediate(resolve));
    f.store.revoke(f.token);
    slow.finish({ checkIntervalMinutes: 17 });
    const response = await slow.pending;
    assert.equal(response.status, 401);
    assert.equal(f.store.settings().checkIntervalMinutes, defaultSettings.checkIntervalMinutes);
  } finally { f.close(); }
});

test("a job beginning while a request body streams still prevents concurrent settings mutation", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const f = routeFixture({
    checkLogin: async () => { await gate; return { valid: true }; },
    detectPublicIPv4: async () => "8.8.8.8",
    saveTrustedIps: async () => {}, syncApps: async () => [], sendWebhook: async () => {},
  });
  let job: Promise<unknown> | undefined;
  try {
    f.store.setSecret("cookie", "only-a-test-cookie");
    const slow = delayedBodyRequest("settings", f.token, f.csrf);
    await new Promise<void>((resolve) => setImmediate(resolve));
    job = f.engine.loginCheck();
    slow.finish({ checkIntervalMinutes: 17 });
    const response = await slow.pending;
    assert.equal(response.status, 409);
    assert.equal(f.store.settings().checkIntervalMinutes, defaultSettings.checkIntervalMinutes);
  } finally { release(); await job; f.close(); }
});

const importedCookie = "wwrtx.sid=api-fixture-import-sid; wwrtx.ltype=1; wwrtx.refid=api-fixture-import-ref";
function importDependencies(check: (cookie: string) => Promise<{ valid: boolean }>): NonNullable<ConstructorParameters<typeof Engine>[1]> {
  return { checkLogin: check, detectPublicIPv4: async () => "8.8.8.8", saveTrustedIps: async () => {}, syncApps: async () => [], sendWebhook: async () => {} };
}
function oldCredentialState(store: Store) {
  return { encrypted: store.get("secret:cookie"), state: store.get("login-state"), generation: store.get("credential-generation") };
}

test("Cookie import API returns success only after verification and never echoes credentials", async () => {
  let received = "";
  const f = routeFixture(importDependencies(async (cookie) => { received = cookie; return { valid: true }; }));
  try {
    f.store.set("credential-generation", "20");
    const response = await routeRequest("credentials", "POST", f.token, f.csrf, { cookie: importedCookie });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(received, importedCookie);
    assert.equal(f.store.secret("cookie"), importedCookie);
    assert.ok(!f.store.get("secret:cookie")!.includes("api-fixture-import-sid"));
    assert.equal(f.store.loginState().valid, true);
    assert.equal(f.store.get("credential-generation"), "21");
    const status = await routeRequest("status", "GET", f.token);
    assert.ok(!(await status.text()).includes("api-fixture-import-sid"));
  } finally { f.close(); }
});

test("Cookie import API preserves the prior validated login when new credentials are rejected", async () => {
  const f = routeFixture(importDependencies(async () => ({ valid: false })));
  try {
    f.store.setSecret("cookie", "previous-verified-cookie");
    f.store.setLoginState(true);
    f.store.set("credential-generation", "9");
    const before = oldCredentialState(f.store);
    const response = await routeRequest("credentials", "POST", f.token, f.csrf, { cookie: importedCookie });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.code, "COOKIE_REJECTED");
    assert.ok(!JSON.stringify(body).includes("api-fixture-import-sid"));
    assert.deepEqual(oldCredentialState(f.store), before);
  } finally { f.close(); }
});

test("Cookie import API sanitizes upstream failures without replacing saved credentials", async () => {
  const f = routeFixture(importDependencies(async () => { throw new Error(importedCookie + " private upstream reply"); }));
  try {
    f.store.setSecret("cookie", "previous-cookie");
    f.store.setLoginState(true);
    const before = oldCredentialState(f.store);
    const response = await routeRequest("credentials", "POST", f.token, f.csrf, { cookie: importedCookie });
    assert.equal(response.status, 502);
    const body = await response.text();
    assert.ok(body.includes("COOKIE_CHECK_FAILED"));
    assert.ok(!body.includes("api-fixture-import-sid"));
    assert.ok(!body.includes("private upstream reply"));
    assert.deepEqual(oldCredentialState(f.store), before);
  } finally { f.close(); }
});

test("revoking the session during imported-Cookie validation prevents the API commit", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const f = routeFixture(importDependencies(async () => { await gate; return { valid: true }; }));
  let pending: Promise<Response> | undefined;
  try {
    f.store.setSecret("cookie", "previous-cookie");
    f.store.setLoginState(true);
    const before = oldCredentialState(f.store);
    pending = routeRequest("credentials", "POST", f.token, f.csrf, { cookie: importedCookie });
    await new Promise<void>((resolve) => setImmediate(resolve));
    f.store.revoke(f.token);
    release();
    const response = await pending;
    assert.equal(response.status, 401);
    assert.deepEqual(oldCredentialState(f.store), before);
    assert.ok(!(await response.text()).includes("api-fixture-import-sid"));
  } finally { release(); await pending; f.close(); }
});
