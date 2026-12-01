import { isIP } from 'node:net';
import { AppError } from './errors';

/** Fixed mainland-China HTTPS sources only. At least two must agree; no caller URL or credentials. */
export const PUBLIC_IP_SOURCES = [
  'https://ddns.oray.com/checkip',
  'https://myip.ipip.net',
  'https://4.itdog.cn/',
] as const;

/** IPv4 addresses acceptable for a public Internet egress allow-list. */
export function isPublicIPv4(value: string): boolean {
  if (isIP(value) !== 4) return false;
  const [a, b, c] = value.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // Carrier-grade NAT.
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

type FailureCategory = 'DNS' | 'TLS' | 'timeout' | 'HTTP' | 'invalid' | 'oversize' | 'network';
class SourceFailure extends Error {
  constructor(readonly category: FailureCategory) { super(category); }
}
const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'ENODATA']);
const TLS_CODES = new Set(['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_REVOKED', 'CERT_SIGNATURE_FAILURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED', 'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR']);
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ABORT_ERR']);
function failureCategory(error: unknown): FailureCategory {
  if (error instanceof SourceFailure) return error.category;
  // Inspect only bounded standard error metadata, never its message or URL.
  let value = error;
  for (let depth = 0; depth < 4 && value && typeof value === 'object'; depth++) {
    try {
      const code = Reflect.get(value, 'code'), name = Reflect.get(value, 'name');
      if (typeof code === 'string') {
        if (DNS_CODES.has(code)) return 'DNS';
        if (TLS_CODES.has(code)) return 'TLS';
        if (TIMEOUT_CODES.has(code)) return 'timeout';
      }
      if (name === 'TimeoutError' || name === 'AbortError') return 'timeout';
      value = Reflect.get(value, 'cause');
    } catch { return 'network'; }
  }
  return 'network';
}

function sourceIPv4(source: string, text: string): string {
  const host = new URL(source).hostname;
  // Descriptive formats belong only to their fixed sources, never arbitrary
  // HTML/error text or an untrusted IP substring elsewhere in a response.
  if (host === 'ddns.oray.com') {
    const oray = /^Current IP Address:\s*(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
    if (oray) return oray[1];
  }
  if (host === 'myip.ipip.net') {
    const ipip = /^当前 IP：[ \t]*(\d{1,3}(?:\.\d{1,3}){3})(?:[ \t]+来自于：[^\r\n]*)?$/.exec(text);
    if (ipip) return ipip[1];
  }
  return text;
}

async function readSmallText(response: Response): Promise<string> {
  if (Number(response.headers.get('content-length')) > 1024) {
    await response.body?.cancel().catch(() => undefined);
    throw new SourceFailure('oversize');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1024) throw new SourceFailure('oversize');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

/** At least two independent sources must agree on a unique result before changing IPs. */
export async function detectPublicIPv4(fetchImpl: typeof fetch = fetch): Promise<string> {
  const results = await Promise.allSettled(PUBLIC_IP_SOURCES.map(async (url) => {
    const response = await fetchImpl(url, {
      method: 'GET', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(8_000),
      headers: { Accept: 'text/plain' },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new SourceFailure('HTTP');
    }
    const ip = sourceIPv4(url, await readSmallText(response));
    if (!isPublicIPv4(ip)) throw new SourceFailure('invalid');
    return ip;
  }));
  const votes = new Map<string, number>();
  for (const result of results) {
    if (result.status === 'fulfilled') {
      votes.set(result.value, (votes.get(result.value) ?? 0) + 1);
    }
  }
  const confirmed = [...votes].filter(([, count]) => count >= 2);
  if (confirmed.length === 1) return confirmed[0][0];
  const diagnostics = results.flatMap((result, index) => result.status === 'rejected'
    ? [`${new URL(PUBLIC_IP_SOURCES[index]).hostname}=${failureCategory(result.reason)}`] : []);
  const detail = diagnostics.length ? `；检测源：${diagnostics.join('，')}` : '；检测源返回的有效结果不一致';
  throw new AppError(502, 'PUBLIC_IP_UNCONFIRMED', `至少两个 HTTPS 检测源需返回唯一一致的公网 IPv4；本次不更新可信 IP${detail}`);
}
