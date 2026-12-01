import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectPublicIPv4, isPublicIPv4, PUBLIC_IP_SOURCES } from '../src/lib/public-ip';
import { isAppError } from '../src/lib/errors';

test('public IPv4 excludes internal, multicast, reserved, documentation and noncanonical values', () => {
  for (const value of ['0.1.2.3', '10.0.0.1', '127.0.0.1', '100.64.1.2', '100.127.255.254',
    '169.254.1.1', '172.16.0.1', '172.31.255.254', '192.168.1.1', '192.0.0.1', '192.0.2.1',
    '192.88.99.1', '198.18.1.1', '198.19.255.255', '198.51.100.1', '203.0.113.1', '224.0.0.1',
    '255.255.255.255', '01.1.1.1', '1.2.3.999', '1.2.3.4\n', '::ffff:1.2.3.4', '1.2.3', '']) assert.equal(isPublicIPv4(value), false, value);
  for (const value of ['1.1.1.1', '8.8.8.8', '9.9.9.9', '172.32.0.1', '100.128.0.1']) assert.equal(isPublicIPv4(value), true, value);
});

function mockAnswers(answers: Array<string | Error | Response>, seen?: Array<{ url: string; init?: RequestInit }>): typeof fetch {
  let index = 0;
  return (async (url, init) => {
    seen?.push({ url: String(url), init });
    assert.ok(index < answers.length, 'Each source must have an explicit test outcome');
    const answer = answers[index++];
    if (answer instanceof Error) throw answer;
    return answer instanceof Response ? answer : new Response(answer);
  }) as typeof fetch;
}
function networkError(code: string, secret = 'upstream-private-detail'): Error {
  return new Error(secret, { cause: Object.assign(new Error(secret), { code }) });
}
function unconfirmed(error: unknown): error is Error & { code: string; status: number } {
  assert.ok(isAppError(error));assert.equal(error.status, 502);assert.equal(error.code, 'PUBLIC_IP_UNCONFIRMED');assert.match(error.message, /至少两个/);return true;
}
const offline = () => new Error('not reachable');

test('all three fixed mainland HTTPS sources are called and their mixed response formats agree', async () => {
  const seen: Array<{ url: string; init?: RequestInit }> = [];
  assert.equal(await detectPublicIPv4(mockAnswers(['Current IP Address: 8.8.8.8\n', '当前 IP：8.8.8.8  来自于：中国 测试', '8.8.8.8'], seen)), '8.8.8.8');
  assert.deepEqual(seen.map(value => value.url), ['https://ddns.oray.com/checkip', 'https://myip.ipip.net', 'https://4.itdog.cn/']);
  assert.deepEqual(seen.map(value => value.url), [...PUBLIC_IP_SOURCES]);
  for (const call of seen) {
    assert.equal(call.init?.method, 'GET');assert.equal(call.init?.redirect, 'error');assert.equal(call.init?.cache, 'no-store');assert.ok(call.init?.signal instanceof AbortSignal);
    const headers = new Headers(call.init?.headers);
    assert.equal(headers.get('accept'), 'text/plain');assert.equal(headers.has('cookie'), false);assert.equal(headers.has('authorization'), false);assert.equal(call.init?.credentials, undefined);
  }
});

test('all fixed sources may return plain IPv4 text with surrounding whitespace', async () => {
  assert.equal(await detectPublicIPv4(mockAnswers(['8.8.8.8\n', ' 8.8.8.8 ', '8.8.8.8\r\n'])), '8.8.8.8');
});

test('any agreeing pair survives one unavailable source or one dissenting valid response', async () => {
  for (let index = 0; index < PUBLIC_IP_SOURCES.length; index++) {
    for (const dissent of [offline(), '1.1.1.1']) {
      const answers: Array<string | Error> = ['8.8.8.8', '8.8.8.8', '8.8.8.8'];answers[index] = dissent;
      assert.equal(await detectPublicIPv4(mockAnswers(answers)), '8.8.8.8');
    }
  }
});

test('any single successful source is insufficient and its IP is never exposed in a failure', async () => {
  for (const answers of [['8.8.8.8', offline(), offline()], [offline(), '8.8.8.8', offline()], [offline(), offline(), '8.8.8.8']]) await assert.rejects(detectPublicIPv4(mockAnswers(answers)), error => {
    assert.ok(unconfirmed(error));assert.ok(!error.message.includes('8.8.8.8'));assert.match(error.message, /(?:ddns\.oray\.com|myip\.ipip\.net|4\.itdog\.cn)=network/);return true;
  });
});

test('DNS and TLS failures return branded safe source diagnostics without raw exception details', async () => {
  await assert.rejects(detectPublicIPv4(mockAnswers([networkError('ENOTFOUND'), networkError('CERT_HAS_EXPIRED'), networkError('EAI_AGAIN')])), error => {
    assert.ok(unconfirmed(error));assert.match(error.message, /ddns\.oray\.com=DNS/);assert.match(error.message, /myip\.ipip\.net=TLS/);assert.match(error.message, /4\.itdog\.cn=DNS/);
    for (const secret of ['upstream-private-detail', 'CERT_HAS_EXPIRED', 'ENOTFOUND']) assert.ok(!error.message.includes(secret));return true;
  });
});

test('three different valid public addresses fail closed without reporting any address', async () => {
  await assert.rejects(detectPublicIPv4(mockAnswers(['Current IP Address: 1.1.1.1', '当前 IP：8.8.8.8  来自于：测试', '9.9.9.9'])), error => {
    assert.ok(unconfirmed(error));assert.ok(!error.message.includes('1.1.1.1'));assert.ok(!error.message.includes('8.8.8.8'));assert.ok(!error.message.includes('9.9.9.9'));assert.match(error.message, /有效结果不一致/);return true;
  });
});

test('descriptive prefixes are anchored, provider-specific, and never extracted from HTML', async () => {
  for (const answers of [
    ['<p>Current IP Address: 8.8.8.8</p>', '正文 当前 IP：8.8.8.8  来自于：中国', offline()],
    ['Current IP Address: 8.8.8.8 trailing', '当前 IP：8.8.8.8 unrecognized suffix', offline()],
    ['当前 IP：8.8.8.8  来自于：中国', 'Current IP Address: 8.8.8.8', offline()],
    [offline(), '8.8.8.8', 'Current IP Address: 8.8.8.8'],
  ]) await assert.rejects(detectPublicIPv4(mockAnswers(answers)), unconfirmed);
});

test('descriptive formats reject private, malformed, noncanonical or IPv6 addresses', async () => {
  for (const ip of ['192.168.0.1', '8.8.8.999', '01.1.1.1', '2001:4860:4860::8888']) await assert.rejects(detectPublicIPv4(mockAnswers([`Current IP Address: ${ip}`, `当前 IP：${ip}  来自于：测试`, ip])), unconfirmed);
});

test('declared and streamed response sizes are limited before they can form votes', async () => {
  const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('8.8.8.8'));controller.enqueue(new Uint8Array(1024).fill(32));controller.close(); } });
  await assert.rejects(detectPublicIPv4(mockAnswers([new Response('8.8.8.8', { headers: { 'Content-Length': '4096' } }), new Response(stream), '8.8.8.8'])), error => {
    assert.ok(unconfirmed(error));assert.match(error.message, /ddns\.oray\.com=oversize/);assert.match(error.message, /myip\.ipip\.net=oversize/);return true;
  });
});

test('HTTP errors and redirects do not vote and their response streams are cancelled', async () => {
  let cancelled = 0;
  const rejected = (status: number) => new Response(new ReadableStream({ cancel() { cancelled++; } }), { status });
  await assert.rejects(detectPublicIPv4(mockAnswers([rejected(302), rejected(503), '8.8.8.8'])), error => {
    assert.ok(unconfirmed(error));assert.match(error.message, /ddns\.oray\.com=HTTP/);assert.match(error.message, /myip\.ipip\.net=HTTP/);return true;
  });
  assert.equal(cancelled, 2);
});

test('timeout and abort failures are categorized without leaking their messages', async () => {
  const aborted = Object.assign(new Error('private abort URL'), { name: 'AbortError' });
  await assert.rejects(detectPublicIPv4(mockAnswers([networkError('ETIMEDOUT'), aborted, offline()])), error => {
    assert.ok(unconfirmed(error));assert.match(error.message, /ddns\.oray\.com=timeout/);assert.match(error.message, /myip\.ipip\.net=timeout/);
    assert.ok(!error.message.includes('private abort'));assert.ok(!error.message.includes('upstream-private-detail'));return true;
  });
});

test('unknown network metadata and invalid source bodies never enter diagnostic text', async () => {
  const malicious = Object.assign(new Error('secret-cookie=do-not-print'), { code: 'arbitrary-credential-value' });
  await assert.rejects(detectPublicIPv4(mockAnswers([malicious, '<html>private upstream body 9.9.9.9</html>', '8.8.8.8'])), error => {
    assert.ok(unconfirmed(error));assert.match(error.message, /ddns\.oray\.com=network/);assert.match(error.message, /myip\.ipip\.net=invalid/);
    for (const secret of ['secret-cookie', 'arbitrary-credential-value', 'private upstream body', '9.9.9.9']) assert.ok(!error.message.includes(secret));return true;
  });
});
