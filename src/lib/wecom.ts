import { randomBytes } from 'node:crypto';
import { CookieJar } from 'tough-cookie';
import { isPublicIPv4 } from './public-ip';
import { hasAuthenticatedApplicationList, hasApplicationResponseFailure } from './application-response';

const ORIGIN = 'https://work.weixin.qq.com';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/129.0.0.0 Safari/537.36';
const QR_TTL = 5 * 60_000;
const MAX_QR = 10;
const APP_ID = /^\d{8,20}$/;
type JsonObject = Record<string, unknown>;
type QrStatus = 'waiting' | 'scanned' | 'success' | 'expired' | 'cancelled' | 'need_verify';
export type QrResult = { status: QrStatus; cookie?: string };
export class WecomError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'WecomError'; Object.defineProperty(this,Symbol.for('wework-ip-helper.wecom-error.v1'),{value:true}); }
}
export function isWecomError(value:unknown):value is WecomError{return value instanceof Error&&Reflect.get(value,Symbol.for('wework-ip-helper.wecom-error.v1'))===true&&typeof Reflect.get(value,'code')==='string'}

function object(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}
function fail(code = 'UNEXPECTED_RESPONSE', message = '企业微信响应无法确认，请稍后重试或重新登录'): never {
  throw new WecomError(code, message);
}

/** Strict syntax/size checks. Header injection and duplicate ambiguous names fail closed. */
export function validateCookie(input: string): string {
  if (typeof input !== 'string' || input.length > 16_384 || /[\r\n\x00-\x1f\x7f]/.test(input)) {
    return fail('INVALID_COOKIE', 'Cookie 格式不正确');
  }
  const pairs = new Map<string, string>();
  for (const part of input.split(';')) {
    if (!part.trim()) continue;
    const match = /^\s*([!#$%&'*+.^_`|~0-9A-Za-z-]+)=([\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*)\s*$/.exec(part);
    if (!match || pairs.has(match[1])) return fail('INVALID_COOKIE', 'Cookie 格式不正确');
    pairs.set(match[1], match[2]);
  }
  if (['wwrtx.sid', 'wwrtx.ltype', 'wwrtx.refid'].some((key) => !pairs.get(key))) {
    return fail('INVALID_COOKIE', 'Cookie 缺少必要的企业微信管理凭证');
  }
  return [...pairs].map(([name, value]) => `${name}=${value}`).join('; ');
}

function parseJson(text: string): JsonObject {
  const source = text.trim();
  // JSONP is parsed as JSON only, never evaluated as JavaScript.
  const wrapped = /^[A-Za-z_$][\w.$]*\s*\(([\s\S]*)\)\s*;?$/.exec(source);
  try {
    const value: unknown = JSON.parse(wrapped ? wrapped[1] : source);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
    return value as JsonObject;
  } catch { return fail(); }
}

function explicitOutcome(payload: JsonObject): 'success' | 'failure' | 'unknown' {
  const result = object(payload.result);
  const codes = [payload.errCode, payload.errcode, payload.ret, result.errCode, result.errcode]
    .filter((value) => value !== undefined && value !== null);
  if (codes.some((value) => value !== 0 && value !== '0')) return 'failure';
  const rejected = object(payload.data).reject_subadmin_ids;
  if (rejected !== undefined && (!Array.isArray(rejected) || rejected.length > 0)) return 'failure';
  if (payload.success === false) return 'failure';
  return codes.length > 0 || payload.success === true ? 'success' : 'unknown';
}
function explicitSuccess(payload: JsonObject): boolean { return explicitOutcome(payload) === 'success'; }

async function readBytes(response: Response, limit = 1_048_576): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (declared > limit) { await response.body?.cancel(); return fail('RESPONSE_TOO_LARGE', '企业微信响应过大'); }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) return fail('RESPONSE_TOO_LARGE', '企业微信响应过大');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

interface QrSession {
  owner: string;
  key: string;
  jar: CookieJar;
  expiresAt: number;
  busy: boolean;
}
type CodeOutcome = 'absent' | 'zero' | 'nonzero' | 'invalid';
type FlagOutcome = 'absent' | 'true' | 'false' | 'invalid';
type EnvelopeDiagnostic = { errCode: CodeOutcome; errcode: CodeOutcome; ret: CodeOutcome; retCode: CodeOutcome; retcode: CodeOutcome; success: FlagOutcome };
export type WecomDiagnostic =
  | { event: 'wecom.ip_update_ack_unconfirmed'; root: EnvelopeDiagnostic; result: EnvelopeDiagnostic; data: EnvelopeDiagnostic; reject_subadmin_ids: 'absent' | 'empty' | 'nonempty' | 'invalid'; ipList: 'absent' | 'array' | 'invalid' }
  | { event: 'wecom.ip_update_http_failure'; status: number };
export interface WecomClientOptions { fetchImpl?: typeof fetch; now?: () => number; diagnostic?: (entry: WecomDiagnostic) => void }

function codeOutcome(envelope: JsonObject, key: string): CodeOutcome {
  if (!Object.prototype.hasOwnProperty.call(envelope, key)) return 'absent';
  const value = envelope[key];
  if (value === 0 || value === '0') return 'zero';
  if (typeof value === 'number' && Number.isSafeInteger(value) || typeof value === 'string' && /^-?[1-9]\d{0,9}$/.test(value)) return 'nonzero';
  return 'invalid';
}
function envelopeDiagnostic(envelope: JsonObject): EnvelopeDiagnostic {
  return {
    errCode: codeOutcome(envelope, 'errCode'), errcode: codeOutcome(envelope, 'errcode'), ret: codeOutcome(envelope, 'ret'),
    retCode: codeOutcome(envelope, 'retCode'), retcode: codeOutcome(envelope, 'retcode'),
    success: !Object.prototype.hasOwnProperty.call(envelope, 'success') ? 'absent' : envelope.success === true ? 'true' : envelope.success === false ? 'false' : 'invalid',
  };
}
function unconfirmedSaveDiagnostic(payload: JsonObject): WecomDiagnostic {
  const data = object(payload.data), rejected = data.reject_subadmin_ids;
  return {
    event: 'wecom.ip_update_ack_unconfirmed', root: envelopeDiagnostic(payload), result: envelopeDiagnostic(object(payload.result)), data: envelopeDiagnostic(data),
    reject_subadmin_ids: !Object.prototype.hasOwnProperty.call(data, 'reject_subadmin_ids') ? 'absent' : !Array.isArray(rejected) ? 'invalid' : rejected.length === 0 ? 'empty' : 'nonempty',
    ipList: !Object.prototype.hasOwnProperty.call(data, 'ipList') ? 'absent' : Array.isArray(data.ipList) ? 'array' : 'invalid',
  };
}

/** Stateful QR sessions must live in a single persistent Node process, not a serverless deployment. */
export class WecomClient {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly diagnostic: (entry: WecomDiagnostic) => void;
  private readonly qr = new Map<string, QrSession>();
  private readonly creatingOwners = new Set<string>();
  private creating = 0;
  constructor(options: WecomClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.diagnostic = options.diagnostic ?? ((entry) => console.warn(JSON.stringify(entry)));
  }
  private report(entry: WecomDiagnostic): void { try { this.diagnostic(entry); } catch { /* Diagnostics cannot change an update's result. */ } }

  private allowedUrl(value: string | URL, base: string | URL = ORIGIN): URL {
    let url: URL;
    try { url = new URL(value, base); } catch { return fail(); }
    if (url.origin !== ORIGIN || url.username || url.password || url.hash) {
      return fail('UNSAFE_REDIRECT', '企业微信登录跳转地址不在允许范围，请改用手动 Cookie 登录');
    }
    return url;
  }

  private async request(path: string | URL, init: RequestInit = {}, jar?: CookieJar): Promise<Response> {
    const url = this.allowedUrl(path);
    const headers = new Headers(init.headers);
    headers.set('User-Agent', USER_AGENT);
    headers.set('Referer', `${ORIGIN}/wework_admin/frame`);
    headers.set('Accept', 'application/json, text/plain, */*');
    if (jar) {
      const cookie = await jar.getCookieString(url.href);
      if (cookie) headers.set('Cookie', cookie);
    }
    let response: Response;
    try {
      response = await this.fetchImpl(url.href, {
        ...init, headers, redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(12_000),
      });
    } catch { return fail('NETWORK', '企业微信网络请求失败，请检查网络后重试'); }
    if (jar) {
      for (const cookie of response.headers.getSetCookie()) {
        try { await jar.setCookie(cookie, url.href, { ignoreError: true }); } catch { /* Invalid server cookie ignored. */ }
      }
    }
    if (!response.ok && url.pathname === '/wework_admin/apps/saveIpConfig') {
      this.report({ event: 'wecom.ip_update_http_failure', status: response.status });
    }
    if (!response.ok && !(response.status >= 300 && response.status <= 399)) {
      await response.body?.cancel();
      return fail('REMOTE_HTTP', `企业微信请求失败（HTTP ${response.status}）`);
    }
    return response;
  }

  private async adminJson(cookie: string, path: string, init: RequestInit = {}): Promise<JsonObject> {
    const headers = new Headers(init.headers);
    headers.set('Cookie', validateCookie(cookie));
    headers.set('X-Requested-With', 'XMLHttpRequest');
    headers.set('Origin', ORIGIN);
    const url = new URL(path, ORIGIN);
    url.searchParams.set('lang', 'zh_CN');
    url.searchParams.set('f', 'json');
    url.searchParams.set('ajax', '1');
    const response = await this.request(url, { ...init, headers });
    if (response.status >= 300) { await response.body?.cancel(); return fail('LOGIN_EXPIRED', '企业微信登录态已失效，请重新登录'); }
    return parseJson((await readBytes(response)).toString('utf8'));
  }

  async checkLogin(cookie: string): Promise<{ valid: boolean }> {
    validateCookie(cookie);
    let rejected = 0;
    let uncertain: WecomError | undefined;
    // The read-only application endpoint has been served with either method.
    // Method compatibility never weakens the requirement for explicit success.
    for (const method of ['POST', 'GET']) {
      try {
        const payload = await this.adminJson(cookie, '/wework_admin/getCorpApplication', { method });
        const outcome = hasApplicationResponseFailure(payload) ? 'failure' : explicitOutcome(payload);
        if (outcome === 'success') return { valid: true };
        if (hasAuthenticatedApplicationList(payload)) return { valid: true };
        if (outcome === 'failure') rejected += 1;
        else uncertain ??= new WecomError('UNEXPECTED_RESPONSE', '企业微信响应无法确认，请稍后重试或重新登录');
      } catch (error) {
        // A redirect cannot be followed with administrator credentials or be
        // overridden by trying a second method after a login-expiry response.
        if (isWecomError(error) && error.code === 'LOGIN_EXPIRED') return { valid: false };
        uncertain ??= isWecomError(error) ? error : new WecomError('UNEXPECTED_RESPONSE', '企业微信响应无法确认，请稍后重试或重新登录');
      }
    }
    if (rejected === 2) return { valid: false };
    throw uncertain ?? new WecomError('UNEXPECTED_RESPONSE', '企业微信响应无法确认，请稍后重试或重新登录');
  }

  async syncApps(cookie: string): Promise<Array<{ id: string; name: string }>> {
    let payload: JsonObject | undefined;
    // Two methods are observed in the original client; both use the same fixed endpoint.
    for (const method of ['POST', 'GET']) {
      try {
        const candidate = await this.adminJson(cookie, '/wework_admin/getCorpApplication', { method });
        if (!hasApplicationResponseFailure(candidate) && (explicitSuccess(candidate) || hasAuthenticatedApplicationList(candidate))) { payload = candidate; break; }
      } catch (error) {
        if (error instanceof WecomError && error.code === 'INVALID_COOKIE') throw error;
      }
    }
    if (!payload) return fail('REMOTE_REJECTED', '企业微信未确认应用列表请求，请检查登录态');
    const apps = new Map<string, { id: string; name: string }>();
    let nodes = 0;
    const visit = (node: unknown, depth: number): void => {
      if (++nodes > 10_000 || depth > 16) return fail();
      if (Array.isArray(node)) { for (const value of node) visit(value, depth + 1); return; }
      const item = object(node);
      if (!Object.keys(item).length) return;
      // Unsafe integer IDs must not silently become a different application.
      // An opaque public app_id must not hide its numeric administrative app_open_id.
      const id = [item.app_id, item.appId, item.app_open_id, item.open_app_id, item.appid]
        .map((value) => typeof value === 'string' ? value : typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : '')
        .find((value) => APP_ID.test(value)) ?? '';
      const rawName = item.app_name ?? item.appName ?? item.name ?? item.title;
      const name = typeof rawName === 'string' ? rawName.trim() : '';
      if (APP_ID.test(id) && name && name.length <= 200 && !/[\x00-\x1f\x7f]/.test(name)
        && !['外部联系人', '通讯录同步'].some((excluded) => name.includes(excluded))) apps.set(id, { id, name });
      for (const value of Object.values(item)) if (value && typeof value === 'object') visit(value, depth + 1);
    };
    visit(payload, 0);
    return [...apps.values()];
  }

  async readTrustedIps(_cookie: string, _appId: string): Promise<string[]> {
    // No trustworthy read endpoint exists in the examined upstream implementation.
    // Never pretend an unknown remote list is empty: that would erase existing IPs.
    return fail('READ_UNSUPPORTED', '无法可靠读取企微现有可信 IP；首次更新前请手动核对并保存需要保留的完整 IP 列表');
  }

  async saveTrustedIps(cookie: string, appId: string, ips: string[]): Promise<void> {
    if (!APP_ID.test(appId) || !Array.isArray(ips) || ips.length === 0 || ips.length > 120
      || ips.some((ip) => !isPublicIPv4(ip)) || new Set(ips).size !== ips.length) {
      return fail('INVALID_INPUT', '应用 ID 或可信公网 IPv4 列表格式不正确');
    }
    const form = new URLSearchParams({ app_id: appId });
    for (const ip of ips) form.append('ipList[]', ip);
    const payload = await this.adminJson(cookie, '/wework_admin/apps/saveIpConfig', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString(),
    });
    const data = object(payload.data);
    // This endpoint acknowledges an accepted write with an empty administrator
    // rejection list even when no status code is included. This shape has been
    // observed on saveIpConfig; it is not a general login/API success rule.
    const acceptedWithoutCode = Object.prototype.hasOwnProperty.call(payload, 'data')
      && Object.prototype.hasOwnProperty.call(data, 'reject_subadmin_ids')
      && Array.isArray(data.reject_subadmin_ids) && data.reject_subadmin_ids.length === 0;
    if (hasApplicationResponseFailure(payload) || (!explicitSuccess(payload) && !acceptedWithoutCode)) {
      this.report(unconfirmedSaveDiagnostic(payload));
      return fail('REMOTE_REJECTED', '企业微信未确认可信 IP 更新；未标记为成功');
    }
    const confirmed = data.ipList;
    if (confirmed !== undefined && (!Array.isArray(confirmed)
      || confirmed.length !== ips.length || new Set(confirmed).size !== ips.length
      || confirmed.some((ip) => typeof ip !== 'string' || !ips.includes(ip)))) {
      return fail('REMOTE_MISMATCH', '企业微信返回的可信 IP 列表与请求不一致，请到管理后台核对');
    }
  }

  private cleanupQr(): void {
    for (const [id, session] of this.qr) if (session.expiresAt <= this.now()) this.qr.delete(id);
  }
  async createQr(owner: string): Promise<{ id: string; imageData: string; expiresAt: number }> {
    if (!owner || owner.length > 256) return fail('INVALID_OWNER', '请重新登录管理页面');
    this.cleanupQr();
    if (this.qr.size + this.creating >= MAX_QR) return fail('QR_LIMIT', '二维码请求过多，请等待旧二维码过期');
    if (this.creatingOwners.has(owner) || [...this.qr.values()].some((session) => session.owner === owner)) {
      return fail('QR_EXISTS', '请先取消当前二维码，再申请新的二维码');
    }
    this.creating++;
    this.creatingOwners.add(owner);
    try {
      const jar = new CookieJar();
      const url = new URL('/wework_admin/wwqrlogin/mng/get_key', ORIGIN);
      url.searchParams.set('r', String(this.now()));
      url.searchParams.set('login_type', 'login_admin');
      const response = await this.request(url, {}, jar);
      if (!response.ok) { await response.body?.cancel(); return fail(); }
      const payload = parseJson((await readBytes(response)).toString('utf8'));
      const key = object(payload.data).qrcode_key;
      if (typeof key !== 'string' || !/^[A-Za-z0-9_.-]{1,512}$/.test(key)) return fail();
      const imageUrl = new URL('/wework_admin/wwqrlogin/mng/qrcode', ORIGIN);
      imageUrl.searchParams.set('qrcode_key', key);
      imageUrl.searchParams.set('login_type', 'login_admin');
      const image = await this.request(imageUrl, {}, jar);
      const mime = image.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      if (!image.ok || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mime ?? '')) {
        await image.body?.cancel(); return fail('QR_IMAGE', '企业微信二维码图片加载失败，请重试');
      }
      const imageBytes = await readBytes(image, 524_288);
      if (!imageBytes.length) return fail('QR_IMAGE', '企业微信二维码图片为空，请重试');
      const id = randomBytes(32).toString('base64url');
      const expiresAt = this.now() + QR_TTL;
      this.qr.set(id, { owner, key, jar, expiresAt, busy: false });
      return { id, imageData: `data:${mime};base64,${imageBytes.toString('base64')}`, expiresAt };
    } finally { this.creating--; this.creatingOwners.delete(owner); }
  }

  async pollQr(owner: string, id: string): Promise<QrResult> {
    const session = this.qr.get(id);
    // Identical not-found/foreign-owner result avoids leaking another admin's session.
    if (!session || session.owner !== owner) return { status: 'expired' };
    if (session.expiresAt <= this.now()) { this.qr.delete(id); return { status: 'expired' }; }
    if (session.busy) return { status: 'waiting' };
    session.busy = true;
    try {
      const url = new URL('/wework_admin/wwqrlogin/check', ORIGIN);
      url.searchParams.set('r', String(this.now()));
      url.searchParams.set('qrcode_key', session.key);
      url.searchParams.set('status', '');
      const response = await this.request(url, {}, session.jar);
      if (!response.ok) { await response.body?.cancel(); return fail(); }
      const payload = parseJson((await readBytes(response)).toString('utf8'));
      const data = object(payload.data);
      if (this.qr.get(id) !== session || session.expiresAt <= this.now()) return { status: 'expired' };
      if (data.status === 'QRCODE_SCAN_NEVER') return { status: 'waiting' };
      if (data.status === 'QRCODE_SCAN_ING') return { status: 'scanned' };
      if (data.status === 'QRCODE_SCAN_FAIL') { this.qr.delete(id); return { status: 'cancelled' }; }
      if (data.status !== 'QRCODE_SCAN_SUCC') { this.qr.delete(id); return { status: 'expired' }; }
      if (typeof data.auth_code !== 'string' || data.auth_code.length > 2048 || /[\x00-\x1f\x7f]/.test(data.auth_code)) return fail();
      const loginUrl = new URL('/wework_admin/loginpage_wx', ORIGIN);
      loginUrl.searchParams.set('wwqrlogin', '1');
      loginUrl.searchParams.set('auth_source', 'SOURCE_FROM_WEWORK');
      loginUrl.searchParams.set('code', data.auth_code);
      loginUrl.searchParams.set('qrcode_key', session.key);
      let next = loginUrl;
      let finished = false;
      for (let hop = 0; hop < 5; hop++) {
        if (this.qr.get(id) !== session || session.expiresAt <= this.now()) return { status: 'expired' };
        const login = await this.request(next, {}, session.jar);
        const location = login.headers.get('location');
        await login.body?.cancel();
        if (!location) {
          if (!login.ok || hop === 0) return fail('LOGIN_FLOW', '企业微信登录流程未完成，请重试或手动粘贴 Cookie');
          finished = true; break;
        }
        const redirect = this.allowedUrl(location, next);
        if (redirect.searchParams.has('tl_key') || redirect.pathname.includes('mobile_confirm')) {
          this.qr.delete(id); return { status: 'need_verify' };
        }
        // Never turn server redirects into a cookie-bearing arbitrary URL request.
        next = redirect;
        if (hop === 0) next.searchParams.set('redirect_uri', `${ORIGIN}/wework_admin/frame`);
      }
      if (!finished) return fail('LOGIN_FLOW', '企业微信登录跳转次数过多，请手动粘贴 Cookie');
      const cookie = validateCookie(await session.jar.getCookieString(`${ORIGIN}/wework_admin/frame`));
      const checked = await this.checkLogin(cookie);
      if (!checked.valid) return fail('LOGIN_EXPIRED', '二维码返回的企业微信登录态未通过验证');
      if (this.qr.get(id) !== session || session.expiresAt <= this.now()) return { status: 'expired' };
      this.qr.delete(id);
      return { status: 'success', cookie };
    } finally { session.busy = false; }
  }
  cancelQr(owner: string, id: string): void {
    if (this.qr.get(id)?.owner === owner) this.qr.delete(id);
  }
}

// A single worker is enforced by deployment; global persistence also avoids HMR resets.
const globalClient = globalThis as typeof globalThis & { __weworkClient?: WecomClient };
const client = globalClient.__weworkClient ??= new WecomClient();
export const checkLogin = (cookie: string) => client.checkLogin(cookie);
export const syncApps = (cookie: string) => client.syncApps(cookie);
export const readTrustedIps = (cookie: string, appId: string) => client.readTrustedIps(cookie, appId);
export const saveTrustedIps = (cookie: string, appId: string, ips: string[]) => client.saveTrustedIps(cookie, appId, ips);
export const createQr = (owner: string) => client.createQr(owner);
export const pollQr = (owner: string, id: string) => client.pollQr(owner, id);
export const cancelQr = (owner: string, id: string) => client.cancelQr(owner, id);
