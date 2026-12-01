import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WecomClient, WecomError, validateCookie } from '../src/lib/wecom';

const COOKIE = 'wwrtx.sid=private-session; wwrtx.ltype=1; wwrtx.refid=private-ref';
const APP_ID = '5629500000000123';
const json = (data: unknown, headers?: HeadersInit) => new Response(JSON.stringify(data), { headers });
type Call = { url: URL; init: RequestInit };
function fakeFetch(handler: (call: Call, index: number) => Response | Promise<Response>, calls: Call[] = []): typeof fetch {
  return (async (url, init) => {
    const call = { url: new URL(String(url)), init: init ?? {} };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as typeof fetch;
}
function qrFetch(extra: (call: Call) => Response | Promise<Response> = () => json({ data: { status: 'QRCODE_SCAN_NEVER' } }), calls: Call[] = []): typeof fetch {
  return fakeFetch((call) => {
    if (call.url.pathname.endsWith('/get_key')) return json({ data: { qrcode_key: 'test-key' } });
    if (call.url.pathname.endsWith('/qrcode')) return new Response(Buffer.from([137, 80, 78, 71]), { headers: { 'Content-Type': 'image/png' } });
    return extra(call);
  }, calls);
}
function protectedApplicationResponse() {
  return { data: {
    default_app: [{ business_id: 7, app_name: 'Synthetic built-in' }], custom_app: [],
    openapi_app: [{ corp_id: 'synthetic-corporation', app_id: 'opaque-app-id', app_open_id: 5629500000000999, name: 'Synthetic application' }], testUser: false,
  } };
}

test('Cookie normalized without revealing its contents, duplicate and injected credentials rejected', () => {
  assert.equal(validateCookie(` ${COOKIE}; `), COOKIE);
  for (const invalid of ['', 'foo=bar', `${COOKIE};wwrtx.sid=other`, `${COOKIE}\r\nX-Evil: value`, 'wwrtx.sid=; wwrtx.ltype=1; wwrtx.refid=a', 'x='.repeat(20_000)]) {
    assert.throws(() => validateCookie(invalid), (error: unknown) => {
      assert.ok(error instanceof WecomError);
      assert.equal(error.message.includes('private-session'), false);
      return true;
    });
  }
});

test('login needs explicit success, HTTP 200 alone is insufficient', async () => {
  assert.deepEqual(await new WecomClient({ fetchImpl: fakeFetch(() => json({ result: { errCode: 0 }, data: {} })) }).checkLogin(COOKIE), { valid: true });
  assert.deepEqual(await new WecomClient({ fetchImpl: fakeFetch(() => json({ errCode: -3 })) }).checkLogin(COOKIE), { valid: false });
  await assert.rejects(new WecomClient({ fetchImpl: fakeFetch(() => json({ data: {} })) }).checkLogin(COOKIE), /响应无法确认/);
  await assert.rejects(new WecomClient({ fetchImpl: fakeFetch(() => new Response('<html>登录页</html>')) }).checkLogin(COOKIE), /响应无法确认/);
});

test('login accepts the authenticated data-only application envelope seen from the protected POST endpoint', async () => {
  const calls: Call[] = [];
  const client = new WecomClient({ fetchImpl: fakeFetch(() => json(protectedApplicationResponse()), calls) });
  assert.deepEqual(await client.checkLogin(COOKIE), { valid: true });
  assert.deepEqual(calls.map((call) => call.init.method), ['POST']);
});

test('application-list shape does not override contradictory failures or authorize trusted-IP writes', async () => {
  for (const negative of [{ result: { errCode: -3 } }, { errCode: 0, base_resp: { ret: -3 } }]) {
    const client = new WecomClient({ fetchImpl: fakeFetch(() => json({ ...protectedApplicationResponse(), ...negative })) });
    assert.deepEqual(await client.checkLogin(COOKIE), { valid: false });
    await assert.rejects(client.syncApps(COOKIE), /未确认应用列表/);
  }
  const writer = new WecomClient({ fetchImpl: fakeFetch(() => json(protectedApplicationResponse())) });
  await assert.rejects(writer.saveTrustedIps(COOKIE, APP_ID, ['8.8.8.8']), /未确认可信 IP/);
});

test('authenticated data-only application lists sync opaque public IDs using administrative app_open_id', async () => {
  const client = new WecomClient({ fetchImpl: fakeFetch(() => json(protectedApplicationResponse())) });
  assert.deepEqual(await client.syncApps(COOKIE), [{ id: '5629500000000999', name: 'Synthetic application' }]);
});

test('login accepts explicit GET success after a rejected POST without changing the endpoint or credentials', async () => {
  const calls: Call[] = [];
  const client = new WecomClient({ fetchImpl: fakeFetch((call) => call.init.method === 'POST'
    ? json({ errCode: -3 }) : json({ result: { errCode: 0 }, data: [] }), calls) });
  assert.deepEqual(await client.checkLogin(COOKIE), { valid: true });
  assert.deepEqual(calls.map((call) => call.init.method), ['POST', 'GET']);
  for (const call of calls) {
    assert.equal(call.url.origin, 'https://work.weixin.qq.com');
    assert.equal(call.url.pathname, '/wework_admin/getCorpApplication');
    assert.equal(call.url.searchParams.get('f'), 'json');
    assert.equal(call.init.redirect, 'manual');
    assert.equal(new Headers(call.init.headers).get('Cookie'), COOKIE);
    assert.equal(call.init.body, undefined);
  }
});

test('login tries GET when the read-only endpoint does not support POST', async () => {
  const calls: Call[] = [];
  const client = new WecomClient({ fetchImpl: fakeFetch((call) => call.init.method === 'POST'
    ? new Response('Method Not Allowed', { status: 405 }) : json({ errcode: '0' }), calls) });
  assert.deepEqual(await client.checkLogin(COOKIE), { valid: true });
  assert.deepEqual(calls.map((call) => call.init.method), ['POST', 'GET']);
});

test('explicit POST success does not perform an unnecessary second login request', async () => {
  const calls: Call[] = [];
  const client = new WecomClient({ fetchImpl: fakeFetch(() => json({ errCode: 0 }), calls) });
  assert.deepEqual(await client.checkLogin(COOKIE), { valid: true });
  assert.equal(calls.length, 1);
});

test('both methods must explicitly reject before login is reported invalid', async () => {
  const calls: Call[] = [];
  const client = new WecomClient({ fetchImpl: fakeFetch((call) => call.init.method === 'POST'
    ? json({ result: { errCode: -3 } }) : json({ success: false }), calls) });
  assert.deepEqual(await client.checkLogin(COOKIE), { valid: false });
  assert.equal(calls.length, 2);
});

test('mixed rejection and uncertain login responses remain retryable and never expose upstream details', async () => {
  for (const firstUncertain of [false, true]) {
    for (const kind of ['network', 'unknown', 'html', 'http']) {
      const calls: Call[] = [];
      const client = new WecomClient({ fetchImpl: fakeFetch((_call, index) => {
        if ((index === 0) !== firstUncertain) return json({ errCode: -3 });
        if (kind === 'network') throw new Error('upstream secret: ' + COOKIE);
        if (kind === 'unknown') return json({ data: { private: COOKIE } });
        if (kind === 'html') return new Response('<html>' + COOKIE + '</html>');
        return new Response(COOKIE, { status: 403 });
      }, calls) });
      await assert.rejects(client.checkLogin(COOKIE), (error: unknown) => error instanceof WecomError
        && !error.message.includes('private-session') && error.code !== 'LOGIN_EXPIRED');
      assert.equal(calls.length, 2);
    }
  }
});

test('unknown response shapes, HTML and permission failures cannot become successful login', async () => {
  for (const kind of ['unknown', 'html', 'permission']) {
    const calls: Call[] = [];
    const client = new WecomClient({ fetchImpl: fakeFetch(() => {
      if (kind === 'unknown') return json({ data: [] });
      if (kind === 'html') return new Response('<html>administration shell</html>');
      return new Response('Forbidden', { status: 403 });
    }, calls) });
    await assert.rejects(client.checkLogin(COOKIE), WecomError);
    assert.equal(calls.length, 2);
  }
});

test('login redirect never follows or leaks Cookie to a second host', async () => {
  const calls: Call[] = [];
  const client = new WecomClient({ fetchImpl: fakeFetch(() => new Response(null, { status: 302, headers: { Location: 'https://evil.invalid/steal' } }), calls) });
  assert.deepEqual(await client.checkLogin(COOKIE), { valid: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].url.origin, 'https://work.weixin.qq.com');
});

test('GET fallback redirects are rejected without following credential-bearing locations', async () => {
  const calls: Call[] = [];
  const client = new WecomClient({ fetchImpl: fakeFetch((call) => call.init.method === 'POST'
    ? new Response(null, { status: 405 })
    : new Response(null, { status: 302, headers: { Location: 'https://evil.invalid/steal?credential=' + COOKIE } }), calls) });
  assert.deepEqual(await client.checkLogin(COOKIE), { valid: false });
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.url.origin === 'https://work.weixin.qq.com' && call.init.redirect === 'manual'));
});

test('network failure never propagates upstream secrets in exception text', async () => {
  const client = new WecomClient({ fetchImpl: fakeFetch(() => { throw new Error(COOKIE); }) });
  await assert.rejects(client.checkLogin(COOKIE), (error: unknown) => error instanceof Error && !error.message.includes('private-session'));
});

test('application synchronization uses explicit IDs and deduplicates without confusing AgentId or generic user id', async () => {
  const client = new WecomClient({ fetchImpl: fakeFetch(() => json({ result: { errCode: 0 }, data: [
    { app_id: APP_ID, app_name: 'OfficeLab' }, { appId: APP_ID, name: 'OfficeLab' },
    { agentid: 1000004, name: 'Agent id is not admin app id' }, { id: APP_ID, name: 'User entry' },
    { app_id: '5629500000000124', app_name: '外部联系人' }, { app_id: 9999999999999999, app_name: 'Rounded number' },
  ] })) });
  assert.deepEqual(await client.syncApps(COOKIE), [{ id: APP_ID, name: 'OfficeLab' }]);
});

test('JSONP can wrap JSON but no script is evaluated', async () => {
  const client = new WecomClient({ fetchImpl: fakeFetch(() => new Response('callback({"result":{"errCode":0},"data":[]});')) });
  assert.deepEqual(await client.syncApps(COOKIE), []);
  const malicious = new WecomClient({ fetchImpl: fakeFetch(() => new Response('callback({});globalThis.__pwned = true;')) });
  await assert.rejects(malicious.syncApps(COOKIE), /未确认应用列表/);
  assert.equal((globalThis as Record<string, unknown>).__pwned, undefined);
});

test('unavailable remote allowlist read never pretends unknown means an empty list', async () => {
  let called = false;
  const client = new WecomClient({ fetchImpl: fakeFetch(() => { called = true; return json({}); }) });
  await assert.rejects(client.readTrustedIps(COOKIE, APP_ID), /完整 IP 列表/);
  assert.equal(called, false);
});

test('IP update sends explicit repeated form values and only accepts positive acknowledgment', async () => {
  const calls: Call[] = [];
  const ips = ['8.8.8.8', '1.1.1.1'];
  const client = new WecomClient({ fetchImpl: fakeFetch(() => json({ errCode: 0, data: { ipList: ips } }), calls) });
  await client.saveTrustedIps(COOKIE, APP_ID, ips);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, '/wework_admin/apps/saveIpConfig');
  const body = new URLSearchParams(String(calls[0].init.body));
  assert.equal(body.get('app_id'), APP_ID);
  assert.deepEqual(body.getAll('ipList[]'), ips);
  assert.equal(new Headers(calls[0].init.headers).get('Cookie'), COOKIE);
  for (const payload of [{ data: {} }, { success: true, errCode: -3 }, { errCode: 0, data: { reject_subadmin_ids: ['1'] } }]) {
    await assert.rejects(new WecomClient({ fetchImpl: fakeFetch(() => json(payload)) }).saveTrustedIps(COOKIE, APP_ID, ips), /未确认可信 IP/);
  }
});

test('the observed save-specific empty rejection acknowledgment succeeds without status codes or an echoed IP list', async () => {
  const diagnostics: unknown[] = [];
  const client = new WecomClient({ diagnostic: (entry) => diagnostics.push(entry), fetchImpl: fakeFetch(() => json({ data: { reject_subadmin_ids: [] } })) });
  await client.saveTrustedIps(COOKIE, APP_ID, ['8.8.8.8']);
  assert.equal(diagnostics.length, 0);
  const login = new WecomClient({ diagnostic: (entry) => diagnostics.push(entry), fetchImpl: fakeFetch(() => json({ data: { reject_subadmin_ids: [] } })) });
  await assert.rejects(login.checkLogin(COOKIE), WecomError);
  await assert.rejects(login.syncApps(COOKIE), /未确认应用列表/);
  assert.deepEqual(diagnostics, []);
});

test('unknown save acknowledgments still reject and diagnostics reveal only fixed field outcomes', async () => {
  const diagnostics: unknown[] = [];
  const privateValue = 'synthetic-private-cookie-value';
  const client = new WecomClient({ diagnostic: (entry) => diagnostics.push(entry), fetchImpl: fakeFetch(() => json({
    [privateValue]: privateValue, result: { message: privateValue },
    data: { ipList: ['8.8.8.8'], cookie: privateValue, app_id: APP_ID },
  })) });
  await assert.rejects(client.saveTrustedIps(COOKIE, APP_ID, ['8.8.8.8']), (error: unknown) => error instanceof WecomError && error.code === 'REMOTE_REJECTED');
  const absent = { errCode: 'absent', errcode: 'absent', ret: 'absent', retCode: 'absent', retcode: 'absent', success: 'absent' };
  assert.deepEqual(diagnostics, [{ event: 'wecom.ip_update_ack_unconfirmed', root: absent, result: absent, data: absent, reject_subadmin_ids: 'absent', ipList: 'array' }]);
  const serialized = JSON.stringify(diagnostics);
  for (const value of [privateValue, '8.8.8.8', APP_ID, 'private-session']) assert.ok(!serialized.includes(value));
});

test('save acknowledgments preserve legacy positive codes but never override contradictory or malformed failure envelopes', async () => {
  for (const payload of [{ errCode: 0 }, { errcode: '0' }, { ret: 0 }, { result: { errCode: 0 } }, { success: true }, { data: { reject_subadmin_ids: [] } }]) {
    await new WecomClient({ fetchImpl: fakeFetch(() => json(payload)) }).saveTrustedIps(COOKIE, APP_ID, ['8.8.8.8']);
  }
  const accepted = { data: { reject_subadmin_ids: [] } };
  for (const payload of [
    {}, { data: {} }, { arbitrary: 'object' }, { reject_subadmin_ids: [] }, { data: null }, { data: [] },
    { data: { reject_subadmin_ids: ['synthetic-rejected'] } }, { data: { reject_subadmin_ids: null } },
    { data: { reject_subadmin_ids: {} } }, { data: { reject_subadmin_ids: false } },
    { ...accepted, success: false }, { data: { reject_subadmin_ids: [], success: false } },
    { ...accepted, errCode: -3 }, { ...accepted, errCode: null }, { ...accepted, result: { errCode: -3 } },
    { data: { reject_subadmin_ids: [], result: { errcode: -3 } } },
    { ...accepted, errCode: 0, base_resp: { ret: -1 } }, { ...accepted, result: null },
    { errCode: 0, data: { success: false } }, { success: true, result: { errcode: -3 } },
    { errCode: 0, data: { reject_subadmin_ids: ['synthetic-rejected'] } },
  ]) {
    const diagnostics: unknown[] = [];
    const client = new WecomClient({ diagnostic: (entry) => diagnostics.push(entry), fetchImpl: fakeFetch(() => json(payload)) });
    await assert.rejects(client.saveTrustedIps(COOKIE, APP_ID, ['8.8.8.8']), (error: unknown) => error instanceof WecomError && error.code === 'REMOTE_REJECTED');
    assert.equal(diagnostics.length, 1);
  }
});

test('unconfirmed write diagnostics classify status fields without echoing error codes, rejected IDs or messages', async () => {
  const diagnostics: unknown[] = [];
  const client = new WecomClient({ diagnostic: (entry) => diagnostics.push(entry), fetchImpl: fakeFetch(() => json({
    errCode: -3, errcode: '60020', ret: 'synthetic-private-detail', retCode: 0, retcode: null, success: false,
    result: { errCode: '0', errcode: 1.5, ret: '-3', retCode: 'synthetic-private-detail', retcode: 0, success: 'false' },
    data: { errCode: '0', errcode: 0, ret: 1, retCode: [], retcode: '00', success: true, reject_subadmin_ids: ['synthetic-private-id'], ipList: 'synthetic-private-detail' },
  })) });
  await assert.rejects(client.saveTrustedIps(COOKIE, APP_ID, ['8.8.8.8']), /未确认可信 IP/);
  assert.deepEqual(diagnostics, [{
    event: 'wecom.ip_update_ack_unconfirmed',
    root: { errCode: 'nonzero', errcode: 'nonzero', ret: 'invalid', retCode: 'zero', retcode: 'invalid', success: 'false' },
    result: { errCode: 'zero', errcode: 'invalid', ret: 'nonzero', retCode: 'invalid', retcode: 'zero', success: 'invalid' },
    data: { errCode: 'zero', errcode: 'zero', ret: 'nonzero', retCode: 'invalid', retcode: 'invalid', success: 'true' },
    reject_subadmin_ids: 'nonempty', ipList: 'invalid',
  }]);
});

test('save HTTP diagnostics contain only integer status and never follow redirects or dump a body', async () => {
  for (const status of [302, 403, 404, 502]) {
    const diagnostics: unknown[] = [];
    const calls: Call[] = [];
    const client = new WecomClient({ diagnostic: (entry) => diagnostics.push(entry), fetchImpl: fakeFetch(() => new Response('synthetic-private-body', { status, headers: { Location: 'https://attacker.invalid/?secret=synthetic-private' } }), calls) });
    await assert.rejects(client.saveTrustedIps(COOKIE, APP_ID, ['8.8.8.8']), (error: unknown) => error instanceof WecomError && error.code === (status === 302 ? 'LOGIN_EXPIRED' : 'REMOTE_HTTP'));
    assert.deepEqual(diagnostics, [{ event: 'wecom.ip_update_http_failure', status }]);
    assert.equal(calls.length, 1);assert.equal(calls[0].url.origin, 'https://work.weixin.qq.com');
  }
});

test('diagnostic failures do not affect write rejection and other endpoints never emit IP-update diagnostics', async () => {
  const throwing = new WecomClient({ diagnostic: () => { throw new Error('synthetic diagnostic failure'); }, fetchImpl: fakeFetch(() => json({ data: { reject_subadmin_ids: null } })) });
  await assert.rejects(throwing.saveTrustedIps(COOKIE, APP_ID, ['8.8.8.8']), (error: unknown) => error instanceof WecomError && error.code === 'REMOTE_REJECTED');
  const diagnostics: unknown[] = [];
  const other = new WecomClient({ diagnostic: (entry) => diagnostics.push(entry), fetchImpl: fakeFetch(() => new Response('synthetic private detail', { status: 404 })) });
  await assert.rejects(other.checkLogin(COOKIE), WecomError);
  assert.deepEqual(diagnostics, []);
});

test('invalid application ids or nonpublic IPs rejected before any outgoing request', async () => {
  let called = false;
  const client = new WecomClient({ fetchImpl: fakeFetch(() => { called = true; return json({ errCode: 0 }); }) });
  for (const [id, ips] of [['1000004', ['8.8.8.8']], [APP_ID, []], [APP_ID, ['127.0.0.1']], [APP_ID, ['8.8.8.8', '8.8.8.8']]] as Array<[string, string[]]>) {
    await assert.rejects(client.saveTrustedIps(COOKIE, id, ips), /格式不正确/);
  }
  assert.equal(called, false);
});

test('mismatched acknowledged allowlist is reported as failure', async () => {
  const client = new WecomClient({ fetchImpl: fakeFetch(() => json({ errCode: 0, data: { ipList: ['9.9.9.9'] } })) });
  await assert.rejects(client.saveTrustedIps(COOKIE, APP_ID, ['8.8.8.8']), /不一致/);
});

test('an echoed allowlist must contain each requested IP exactly once for both acknowledgment styles', async () => {
  const ips = ['8.8.8.8', '1.1.1.1'];
  for (const confirmation of [null, '8.8.8.8', ['8.8.8.8'], ['8.8.8.8', '8.8.8.8'], ['8.8.8.8', '9.9.9.9'], ['8.8.8.8', 1]]) {
    for (const explicit of [false, true]) {
      const payload = { ...(explicit ? { errCode: 0 } : {}), data: { reject_subadmin_ids: [], ipList: confirmation } };
      await assert.rejects(new WecomClient({ fetchImpl: fakeFetch(() => json(payload)) }).saveTrustedIps(COOKIE, APP_ID, ips), (error: unknown) => error instanceof WecomError && error.code === 'REMOTE_MISMATCH');
    }
  }
  await new WecomClient({ fetchImpl: fakeFetch(() => json({ data: { reject_subadmin_ids: [], ipList: [...ips].reverse() } })) }).saveTrustedIps(COOKIE, APP_ID, ips);
});

test('response size bound applies while reading chunked upstream data', async () => {
  const client = new WecomClient({ fetchImpl: fakeFetch(() => new Response('x'.repeat(1_048_577))) });
  await assert.rejects(client.checkLogin(COOKIE), /响应过大/);
});

test('QR image is proxied locally, id is unguessable and another owner cannot inspect/cancel it', async () => {
  const calls: Call[] = [];
  const client = new WecomClient({ fetchImpl: qrFetch(undefined, calls) });
  const qr = await client.createQr('owner');
  assert.match(qr.id, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(qr.imageData.startsWith('data:image/png;base64,'));
  assert.deepEqual(await client.pollQr('other', qr.id), { status: 'expired' });
  client.cancelQr('other', qr.id);
  assert.deepEqual(await client.pollQr('owner', qr.id), { status: 'waiting' });
  assert.equal(calls.length, 3);
  client.cancelQr('owner', qr.id);
  assert.deepEqual(await client.pollQr('owner', qr.id), { status: 'expired' });
});

test('QR requires raster image content, no external image fallback or SVG execution', async () => {
  const client = new WecomClient({ fetchImpl: fakeFetch((call) => call.url.pathname.endsWith('/get_key')
    ? json({ data: { qrcode_key: 'test-key' } })
    : new Response('<svg onload="alert(1)"/>', { headers: { 'content-type': 'image/svg+xml' } })) });
  await assert.rejects(client.createQr('owner'), /二维码图片加载失败/);
});

test('QR sessions expire after five minutes and are bounded without evicting other owners', async () => {
  let now = 10_000;
  const client = new WecomClient({ fetchImpl: qrFetch(), now: () => now });
  const first = await client.createQr('owner0');
  for (let i = 1; i < 10; i++) await client.createQr(`owner${i}`);
  await assert.rejects(client.createQr('overflow'), /请求过多/);
  assert.deepEqual(await client.pollQr('owner0', first.id), { status: 'waiting' });
  now += 300_000;
  assert.deepEqual(await client.pollQr('owner0', first.id), { status: 'expired' });
  assert.ok((await client.createQr('owner10')).id);
});

test('concurrent requests from one owner cannot create extra QR sessions', async () => {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const client = new WecomClient({ fetchImpl: qrFetch(async (call) => {
    await waiting; return json({ data: { status: 'QRCODE_SCAN_NEVER' } });
  }) });
  // Block get_key, before the first session can be entered into the map.
  const blocked = new WecomClient({ fetchImpl: fakeFetch(async (call) => {
    await waiting;
    return call.url.pathname.endsWith('/get_key') ? json({ data: { qrcode_key: 'test-key' } })
      : new Response('PNG', { headers: { 'content-type': 'image/png' } });
  }) });
  const initial = blocked.createQr('owner');
  await assert.rejects(blocked.createQr('owner'), /取消当前二维码/);
  release();
  await initial;
  assert.ok(await client.createQr('other'));
});

test('successful QR exchange is checked server-side before returning an internal Cookie', async () => {
  const calls: Call[] = [];
  const headers = new Headers({ location: '/wework_admin/frame' });
  for (const cookie of COOKIE.split('; ')) headers.append('set-cookie', `${cookie}; Path=/; Secure; HttpOnly`);
  const client = new WecomClient({ fetchImpl: qrFetch((call) => {
    if (call.url.pathname.endsWith('/check')) return json({ data: { status: 'QRCODE_SCAN_SUCC', auth_code: 'one-use-code' } });
    if (call.url.pathname.endsWith('/loginpage_wx')) return new Response(null, { status: 302, headers });
    if (call.url.pathname.endsWith('/frame')) return new Response('admin page');
    if (call.url.pathname.endsWith('/getCorpApplication')) return json({ result: { errCode: 0 }, data: [] });
    throw new Error('Unexpected URL');
  }, calls) });
  const qr = await client.createQr('owner');
  const result = await client.pollQr('owner', qr.id);
  assert.equal(result.status, 'success');
  assert.equal(result.cookie, COOKIE);
  assert.deepEqual(await client.pollQr('owner', qr.id), { status: 'expired' });
  for (const call of calls) assert.equal(call.url.origin, 'https://work.weixin.qq.com');
});

test('QR login rejects external credential-bearing redirects before any external request', async () => {
  const calls: Call[] = [];
  const client = new WecomClient({ fetchImpl: qrFetch((call) => {
    if (call.url.pathname.endsWith('/check')) return json({ data: { status: 'QRCODE_SCAN_SUCC', auth_code: 'secret-auth-code' } });
    return new Response(null, { status: 302, headers: { Location: 'https://attacker.invalid/steal?code=secret-auth-code' } });
  }, calls) });
  const qr = await client.createQr('owner');
  await assert.rejects(client.pollQr('owner', qr.id), (error: unknown) => error instanceof Error && !error.message.includes('secret-auth-code'));
  assert.ok(calls.every((call) => call.url.origin === 'https://work.weixin.qq.com'));
});

test('mobile verification is surfaced rather than weakening login checks', async () => {
  const client = new WecomClient({ fetchImpl: qrFetch((call) => call.url.pathname.endsWith('/check')
    ? json({ data: { status: 'QRCODE_SCAN_SUCC', auth_code: 'code' } })
    : new Response(null, { status: 302, headers: { Location: '/wework_admin/mobile_confirm?tl_key=x' } })) });
  const qr = await client.createQr('owner');
  assert.deepEqual(await client.pollQr('owner', qr.id), { status: 'need_verify' });
});

test('malformed upstream redirect does not appear in thrown error text', async () => {
  const client = new WecomClient({ fetchImpl: qrFetch((call) => call.url.pathname.endsWith('/check')
    ? json({ data: { status: 'QRCODE_SCAN_SUCC', auth_code: 'code' } })
    : new Response(null, { status: 302, headers: { Location: 'https://[private-auth-code' } })) });
  const qr = await client.createQr('owner');
  await assert.rejects(client.pollQr('owner', qr.id), (error: unknown) => error instanceof WecomError && !error.message.includes('private-auth-code'));
});

test('cancel during an upstream poll prevents a later success from being accepted', async () => {
  let release!: (value: Response) => void;
  const pending = new Promise<Response>((resolve) => { release = resolve; });
  const client = new WecomClient({ fetchImpl: qrFetch(() => pending) });
  const qr = await client.createQr('owner');
  const polling = client.pollQr('owner', qr.id);
  client.cancelQr('owner', qr.id);
  release(json({ data: { status: 'QRCODE_SCAN_SUCC', auth_code: 'code' } }));
  assert.deepEqual(await polling, { status: 'expired' });
});
