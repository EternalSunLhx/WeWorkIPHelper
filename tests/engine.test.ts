import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Engine } from '../src/lib/engine';
import { Store } from '../src/lib/store';
import { AppError, isAppError } from '../src/lib/errors';
import { WecomError } from '../src/lib/wecom';

const APP_A = '5629500000000123';
const APP_B = '5629500000000124';
const COOKIE = 'test-cookie-which-is-never-sent';
type Calls = { ip: number; login: number; sync: number; saves: Array<{ cookie: string; id: string; ips: string[] }>; notices: string[] };
type Dependencies = NonNullable<ConstructorParameters<typeof Engine>[1]>;

function fixture(t: TestContext, overrides: Partial<Dependencies> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wework-engine-test-'));
  const store = new Store(dir);
  store.finishSetup('not-a-real-password-hash');
  store.setSettings({ ...store.settings(), allowManagedIpReplace: true, botEnabled: false, webhookEnabled: false });
  store.addApp(APP_A, 'Alpha', true);
  store.setSecret('cookie', COOKIE);
  const calls: Calls = { ip: 0, login: 0, sync: 0, saves: [], notices: [] };
  const deps: Dependencies = {
    detectPublicIPv4: async () => { calls.ip++; return '8.8.8.8'; },
    checkLogin: async (cookie) => { assert.equal(cookie, COOKIE); calls.login++; return { valid: true }; },
    syncApps: async (cookie) => { assert.equal(cookie, COOKIE); calls.sync++; return []; },
    saveTrustedIps: async (cookie, id, ips) => { calls.saves.push({ cookie, id, ips: [...ips] }); },
    sendWebhook: async (_url, message) => { calls.notices.push(message); },
    ...overrides,
  };
  const engine = new Engine(store, deps);
  t.after(() => {
    engine.stop();
    store.close();
    // The target is a freshly created test directory inside the OS temporary root.
    const absolute = resolve(dir);
    assert.ok(absolute.startsWith(resolve(tmpdir()) + (process.platform === 'win32' ? '\\' : '/')));
    assert.ok(absolute.includes('wework-engine-test-'));
    rmSync(absolute, { recursive: true, force: true });
  });
  return { store, calls, engine };
}

function errorCode(code: string) {
  return (error: unknown): boolean => error instanceof AppError && error.code === code;
}

test('explicit full-list takeover confirmation is required even for a forced update, before any network call', async (t) => {
  const { store, calls, engine } = fixture(t);
  store.setSettings({ ...store.settings(), allowManagedIpReplace: false });
  await assert.rejects(engine.run(), errorCode('MANAGED_IP_CONFIRMATION'));
  await assert.rejects(engine.run(true), errorCode('MANAGED_IP_CONFIRMATION'));
  assert.deepEqual(calls, { ip: 0, login: 0, sync: 0, saves: [], notices: [] });
  assert.equal(store.apps()[0].updatedAt, null);
  engine.assertIdle();
});

test('no enabled application or missing Cookie prevents IP lookup and writes', async (t) => {
  const { store, calls, engine } = fixture(t);
  store.changeApp(APP_A, 'Alpha', false);
  await assert.rejects(engine.run(), errorCode('NO_APPS'));
  store.changeApp(APP_A, 'Alpha', true);
  store.setSecret('cookie', '');
  await assert.rejects(engine.run(), errorCode('NO_CREDENTIAL'));
  assert.equal(calls.ip, 0);
  assert.equal(calls.login, 0);
  assert.equal(calls.saves.length, 0);
});

test('unchanged canonical allowlist causes no remote login or IP write', async (t) => {
  const { store, calls, engine } = fixture(t);
  store.setSettings({ ...store.settings(), pinnedIps: ['1.1.1.1'] });
  store.recordAppIps(APP_A, ['8.8.8.8', '1.1.1.1']);
  const previous = store.apps()[0].updatedAt;
  const result = await engine.run();
  assert.match(result.message, /未变化/);
  assert.equal(calls.ip, 1);
  assert.equal(calls.login, 0);
  assert.equal(calls.saves.length, 0);
  assert.equal(store.apps()[0].updatedAt, previous);
});

test('successful updates merge retained IPs, deduplicate and only touch enabled applications', async (t) => {
  const { store, calls, engine } = fixture(t);
  store.addApp(APP_B, 'Beta', false);
  store.setSettings({ ...store.settings(), pinnedIps: ['8.8.8.8', '1.1.1.1', '1.1.1.1'] });
  await engine.run();
  assert.deepEqual(calls.saves, [{ cookie: COOKIE, id: APP_A, ips: ['1.1.1.1', '8.8.8.8'] }]);
  const first = store.apps().find((app) => app.id === APP_A)!;
  const disabled = store.apps().find((app) => app.id === APP_B)!;
  assert.deepEqual(first.trustedIps, ['1.1.1.1', '8.8.8.8']);
  assert.ok(first.updatedAt);
  assert.deepEqual(disabled.trustedIps, []);
  assert.equal(disabled.updatedAt, null);
  assert.equal(store.loginState().valid, true);
});

test('forced update reapplies an unchanged list only after explicit confirmation and valid login', async (t) => {
  const { store, calls, engine } = fixture(t);
  store.recordAppIps(APP_A, ['8.8.8.8']);
  await engine.run(true);
  assert.equal(calls.login, 1);
  assert.deepEqual(calls.saves.map(({ id, ips }) => ({ id, ips })), [{ id: APP_A, ips: ['8.8.8.8'] }]);
});

test('partial remote failure records success only for the acknowledged application', async (t) => {
  const attempted: string[] = [];
  const { store, engine } = fixture(t, {
    saveTrustedIps: async (_cookie, id) => {
      attempted.push(id);
      if (id === APP_B) throw new Error('private upstream response Cookie=do-not-log');
    },
  });
  store.addApp(APP_B, 'Beta', true);
  store.recordAppIps(APP_B, ['1.1.1.1']);
  const previousFailureTimestamp = store.apps().find((app) => app.id === APP_B)!.updatedAt;
  await assert.rejects(engine.run(), (error: unknown) => {
    assert.ok(isAppError(error));assert.equal(error.code, 'PARTIAL_UPDATE');assert.match(error.message, /更新成功 1 个应用，失败 1 个/);
    assert.ok(error.message.includes(APP_B+'=UNCONFIRMED'));assert.ok(!error.message.includes('do-not-log'));return true;
  });
  assert.deepEqual(attempted, [APP_A, APP_B]);
  assert.deepEqual(store.apps().find((app) => app.id === APP_A)!.trustedIps, ['8.8.8.8']);
  assert.deepEqual(store.apps().find((app) => app.id === APP_B)!.trustedIps, ['1.1.1.1']);
  assert.equal(store.apps().find((app) => app.id === APP_B)!.updatedAt, previousFailureTimestamp);
  assert.ok(store.logs().some((entry) => entry.event === 'ip.updated' && entry.message.includes(APP_A)));
  assert.ok(store.logs().some((entry) => entry.event === 'ip.update_failed' && entry.message.includes(APP_B) && entry.message.includes('UNCONFIRMED')));
  assert.equal(JSON.stringify(store.logs()).includes('do-not-log'), false);
  engine.assertIdle();
});

test('branded known update failures expose only allowlisted reasons and preserve credentials and app state', async t => {
  const reasons = ['INVALID_INPUT', 'INVALID_COOKIE', 'NETWORK', 'REMOTE_HTTP', 'LOGIN_EXPIRED', 'UNEXPECTED_RESPONSE', 'RESPONSE_TOO_LARGE', 'REMOTE_REJECTED', 'REMOTE_MISMATCH'];
  for (const reason of reasons) {
    const secret = 'private upstream Cookie=do-not-log-'+reason;
    const remote = new WecomError(reason, secret);
    // As with separately bundled Next modules, recognition relies on the brand.
    if (reason === 'REMOTE_HTTP') Object.setPrototypeOf(remote, Error.prototype);
    const {store, calls, engine} = fixture(t, {saveTrustedIps: async () => {throw remote;}});
    store.recordAppIps(APP_A, ['1.1.1.1']);store.set('credential-generation', '7');
    store.setSettings({...store.settings(), webhookEnabled: true});store.setSecret('webhookUrl', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=synthetic-test-only');
    const before = {app: store.apps()[0], cookie: store.get('secret:cookie'), generation: store.get('credential-generation')};
    await assert.rejects(engine.run(), (error: unknown) => {
      assert.ok(isAppError(error));assert.equal(error.status, 502);assert.equal(error.code, 'PARTIAL_UPDATE');assert.ok(error.message.includes(APP_A+'='+reason));assert.ok(!error.message.includes(secret));return true;
    });
    const failures = store.logs().filter(entry => entry.event === 'ip.update_failed');
    assert.equal(failures.length, 1);assert.ok(failures[0].message.includes('（'+reason+'）'));
    assert.deepEqual(store.apps()[0], before.app);assert.equal(store.get('secret:cookie'), before.cookie);assert.equal(store.get('credential-generation'), before.generation);
    assert.equal(store.loginState().valid, true);assert.equal(calls.notices.length, 1);assert.ok(calls.notices[0].includes(APP_A+'='+reason));
    assert.ok(!JSON.stringify({logs: store.logs(), notices: calls.notices}).includes(secret));engine.assertIdle();
  }
});

test('unbranded known codes and branded arbitrary codes become UNCONFIRMED without leaking raw error data', async t => {
  const secret = 'private-update-cookie-and-response';
  const arbitrary = 'ARBITRARY_CREDENTIAL_VALUE';
  const errors = [Object.assign(new Error(secret), {code: 'NETWORK'}), new WecomError(arbitrary, secret), new Error(secret)];
  for (const thrown of errors) {
    const {store, engine} = fixture(t, {saveTrustedIps: async () => {throw thrown;}});
    await assert.rejects(engine.run(), (error: unknown) => {
      assert.ok(isAppError(error));assert.equal(error.code, 'PARTIAL_UPDATE');assert.ok(error.message.includes(APP_A+'=UNCONFIRMED'));
      assert.ok(!error.message.includes(secret));assert.ok(!error.message.includes(arbitrary));return true;
    });
    const logs = store.logs().filter(entry => entry.event === 'ip.update_failed');assert.equal(logs.length, 1);assert.ok(logs[0].message.includes('UNCONFIRMED'));
    assert.ok(!JSON.stringify(store.logs()).includes(secret));assert.ok(!JSON.stringify(store.logs()).includes(arbitrary));assert.deepEqual(store.apps()[0].trustedIps, []);assert.equal(store.apps()[0].updatedAt, null);
    assert.equal(store.secret('cookie'), COOKIE);engine.assertIdle();
  }
});

test('unexpected IP detection failure is sanitized and preserves prior state without login, writes or notices', async (t) => {
  const sensitive = 'private-provider-detail-and-cookie';
  const { store, calls, engine } = fixture(t, {
    detectPublicIPv4: async () => { throw new Error(sensitive + ' https://upstream.invalid/?secret=synthetic'); },
  });
  store.set('public-ip', '1.1.1.1');
  store.set('last-run', '2025-01-01T00:00:00.000Z');
  store.recordAppIps(APP_A, ['1.1.1.1']);
  store.setSettings({ ...store.settings(), webhookEnabled: true });
  store.setSecret('webhookUrl', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=synthetic-test-only');
  const before = { apps: store.apps(), login: store.loginState(), cookie: store.get('secret:cookie') };
  await assert.rejects(engine.run(), (error: unknown) => {
    assert.ok(isAppError(error));assert.equal(error.status, 502);assert.equal(error.code, 'PUBLIC_IP_UNCONFIRMED');
    assert.ok(!error.message.includes(sensitive));assert.ok(!error.message.includes('upstream.invalid'));
    return true;
  });
  assert.equal(calls.login, 0);
  assert.equal(calls.saves.length, 0);
  assert.deepEqual(calls.notices, []);
  assert.equal(store.get('public-ip'), '1.1.1.1');
  assert.equal(store.get('last-run'), '2025-01-01T00:00:00.000Z');
  assert.deepEqual(store.apps(), before.apps);
  assert.deepEqual(store.loginState(), before.login);
  assert.equal(store.get('secret:cookie'), before.cookie);
  assert.equal(store.get('last-notice'), null);
  const failures = store.logs().filter((entry) => entry.event === 'ip.detection_failed');
  assert.equal(failures.length, 1);
  assert.ok(!JSON.stringify(failures).includes(sensitive));assert.ok(!JSON.stringify(failures).includes('upstream.invalid'));
  engine.assertIdle();
});

test('branded consensus diagnostics survive module-prototype differences without becoming a generic operation failure', async (t) => {
  const failure = new AppError(502, 'PUBLIC_IP_UNCONFIRMED', '公网 IPv4 检测未确认；4.itdog.cn=network');
  Object.setPrototypeOf(failure, Error.prototype);
  assert.equal(failure instanceof AppError, false);assert.equal(isAppError(failure), true);
  const { store, calls, engine } = fixture(t, { detectPublicIPv4: async () => { throw failure; } });
  await assert.rejects(engine.run(true), (error: unknown) => error === failure);
  assert.equal(calls.login, 0);assert.deepEqual(calls.saves, []);assert.deepEqual(calls.notices, []);
  assert.equal(store.get('public-ip'), null);assert.equal(store.get('last-run'), null);
  assert.ok(store.logs().some((entry) => entry.event === 'ip.detection_failed'));
  engine.assertIdle();
});

test('unbranded or unrelated detector errors cannot supply a public error message', async (t) => {
  for (const thrown of [Object.assign(new Error('synthetic-private-detail'), { code: 'PUBLIC_IP_UNCONFIRMED', status: 502 }), new AppError(502, 'OTHER_PROVIDER_ERROR', 'synthetic-private-detail')]) {
    const { store, engine } = fixture(t, { detectPublicIPv4: async () => { throw thrown; } });
    await assert.rejects(engine.run(), (error: unknown) => isAppError(error) && error.code === 'PUBLIC_IP_UNCONFIRMED' && !error.message.includes('synthetic-private-detail'));
    assert.ok(!JSON.stringify(store.logs()).includes('synthetic-private-detail'));
    engine.assertIdle();
  }
});

test('expired Cookie prevents all remote allowlist writes and marks login invalid', async (t) => {
  const { store, calls, engine } = fixture(t, { checkLogin: async () => ({ valid: false }) });
  store.setLoginState(true);
  await assert.rejects(engine.run(), errorCode('LOGIN_EXPIRED'));
  assert.equal(calls.saves.length, 0);
  assert.deepEqual(store.apps()[0].trustedIps, []);
  assert.equal(store.apps()[0].updatedAt, null);
  assert.equal(store.loginState().valid, false);
  assert.equal(store.get('last-run'), null);
});

test('unknown login/network failure is not mistaken for a valid login', async (t) => {
  const { calls, engine } = fixture(t, { checkLogin: async () => { throw new Error('network unavailable'); } });
  await assert.rejects(engine.run(), /network unavailable/);
  assert.equal(calls.saves.length, 0);
  engine.assertIdle();
});

test('single-run mutex rejects simultaneous run, sync, login checks and guarded configuration mutation', async (t) => {
  let release!: (ip: string) => void;
  const blocked = new Promise<string>((resolve) => { release = resolve; });
  const { calls, engine } = fixture(t, { detectPublicIPv4: async () => blocked });
  const first = engine.run();
  assert.throws(() => engine.assertIdle(), errorCode('JOB_RUNNING'));
  await assert.rejects(engine.run(), errorCode('JOB_RUNNING'));
  await assert.rejects(engine.sync(), errorCode('JOB_RUNNING'));
  await assert.rejects(engine.loginCheck(), errorCode('JOB_RUNNING'));
  release('8.8.8.8');
  await first;
  assert.equal(calls.saves.length, 1);
  engine.assertIdle();
});

test('application synchronization imports valid IDs disabled and preserves existing enabled entries', async (t) => {
  const { store, engine } = fixture(t, { syncApps: async () => [
    { id: APP_A, name: 'Different remote name' },
    { id: APP_B, name: 'Beta' },
    { id: APP_B, name: 'Duplicate Beta' },
    { id: '1000004', name: 'AgentId must not be used' },
  ] });
  const result = await engine.sync();
  assert.equal(result.count, 1);
  assert.equal(store.apps().length, 2);
  assert.equal(store.apps().find((app) => app.id === APP_A)!.enabled, true);
  assert.equal(store.apps().find((app) => app.id === APP_A)!.name, 'Alpha');
  assert.equal(store.apps().find((app) => app.id === APP_B)!.enabled, false);
});

test('scheduler defaults never update IPs without opt-in and an uninitialized installation performs no work', async (t) => {
  const { store, calls, engine } = fixture(t);
  store.setSettings({ ...store.settings(), autoUpdate: false });
  await engine.tick();
  assert.equal(calls.ip, 0);
  assert.equal(calls.saves.length, 0);
  assert.equal(calls.login, 1);
  store.db.prepare('DELETE FROM kv WHERE key=?').run('password');
  const before = { ...calls };
  await engine.tick();
  assert.deepEqual(calls, before);
});

test('empty stored Cookie marks login unavailable without calling the remote service', async (t) => {
  const { store, calls, engine } = fixture(t);
  store.setSecret('cookie', '');
  assert.deepEqual(await engine.loginCheck(), { valid: false });
  assert.equal(calls.login, 0);
  assert.equal(store.loginState().valid, false);
  assert.equal(engine.summary().includes(COOKIE), false);
});

const IMPORT_COOKIE = 'wwrtx.sid=fixture-import-sid; wwrtx.ltype=1; wwrtx.refid=fixture-import-ref';
function credentialSnapshot(store: Store) {
  return { ciphertext: store.get('secret:cookie'), state: store.get('login-state'), generation: store.get('credential-generation') };
}

test('Cookie import validates remotely before atomically saving the encrypted credential and valid state', async (t) => {
  let checked = '';
  let guardCalls = 0;
  const { store, calls, engine } = fixture(t, { checkLogin: async (cookie) => { checked = cookie; return { valid: true }; } });
  store.set('credential-generation', '4');
  const before = store.get('secret:cookie');
  const result = await engine.importCookie(IMPORT_COOKIE, () => { guardCalls++; });
  assert.deepEqual(result, { valid: true });
  assert.equal(checked, IMPORT_COOKIE);
  assert.equal(store.secret('cookie'), IMPORT_COOKIE);
  assert.notEqual(store.get('secret:cookie'), before);
  assert.ok(!store.get('secret:cookie')!.includes('fixture-import-sid'));
  assert.equal(store.loginState().valid, true);
  assert.equal(store.get('credential-generation'), '5');
  assert.ok(guardCalls >= 2);
  assert.equal(calls.saves.length, 0);
  assert.equal(calls.notices.length, 0);
  assert.ok(store.logs().every((log) => !log.message.includes('fixture-import-sid')));
});

test('Cookie import rejects malformed input before any remote call and preserves prior credentials', async (t) => {
  let checked = false;
  const { store, engine } = fixture(t, { checkLogin: async () => { checked = true; return { valid: true }; } });
  store.setLoginState(true);
  store.set('credential-generation', '5');
  const before = credentialSnapshot(store);
  await assert.rejects(engine.importCookie('wwrtx.sid=incomplete', () => {}));
  assert.equal(checked, false);
  assert.deepEqual(credentialSnapshot(store), before);
  engine.assertIdle();
});

test('rejected imported Cookie cannot invalidate or replace an existing verified credential', async (t) => {
  const { store, engine } = fixture(t, { checkLogin: async () => ({ valid: false }) });
  store.setLoginState(true);
  store.set('credential-generation', '8');
  const before = credentialSnapshot(store);
  await assert.rejects(engine.importCookie(IMPORT_COOKIE, () => {}), errorCode('COOKIE_REJECTED'));
  assert.deepEqual(credentialSnapshot(store), before);
  assert.equal(store.secret('cookie'), COOKIE);
  engine.assertIdle();
});

test('Cookie import network failures preserve credentials and expose only a sanitized error', async (t) => {
  const { store, engine } = fixture(t, { checkLogin: async () => { throw new Error('private raw cookie=' + IMPORT_COOKIE + ' https://upstream.invalid/?secret=raw'); } });
  store.setLoginState(true);
  store.set('credential-generation', '12');
  const before = credentialSnapshot(store);
  await assert.rejects(engine.importCookie(IMPORT_COOKIE, () => {}), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 502);
    assert.equal(error.code, 'COOKIE_CHECK_FAILED');
    assert.ok(!error.message.includes('fixture-import-sid'));
    assert.ok(!error.message.includes('upstream.invalid'));
    return true;
  });
  assert.deepEqual(credentialSnapshot(store), before);
  engine.assertIdle();
});

test('Cookie import cannot commit after the initiating administrator session is revoked', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let authorized = true;
  const { store, engine } = fixture(t, { checkLogin: async () => { await gate; return { valid: true }; } });
  store.setLoginState(true);
  const before = credentialSnapshot(store);
  const pending = engine.importCookie(IMPORT_COOKIE, () => { if (!authorized) throw new AppError(401, 'UNAUTHENTICATED', '登录已失效'); });
  authorized = false;
  release();
  await assert.rejects(pending, errorCode('UNAUTHENTICATED'));
  assert.deepEqual(credentialSnapshot(store), before);
  engine.assertIdle();
});

test('Cookie import holds the existing job mutex until validation and commit finish', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { engine } = fixture(t, { checkLogin: async () => { await gate; return { valid: true }; } });
  const pending = engine.importCookie(IMPORT_COOKIE, () => {});
  assert.throws(() => engine.assertIdle(), errorCode('JOB_RUNNING'));
  await assert.rejects(engine.loginCheck(), errorCode('JOB_RUNNING'));
  await assert.rejects(engine.sync(), errorCode('JOB_RUNNING'));
  await assert.rejects(engine.run(), errorCode('JOB_RUNNING'));
  await assert.rejects(engine.importCookie(IMPORT_COOKIE, () => {}), errorCode('JOB_RUNNING'));
  release();
  await pending;
  engine.assertIdle();
});

test('an imported Cookie cannot overwrite a newer credential generation after awaiting validation', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { store, engine } = fixture(t, { checkLogin: async () => { await gate; return { valid: true }; } });
  store.set('credential-generation', '3');
  const pending = engine.importCookie(IMPORT_COOKIE, () => {});
  store.setSecret('cookie', 'newer-credential-from-another-authorized-path');
  store.setLoginState(true);
  store.set('credential-generation', '4');
  const newer = credentialSnapshot(store);
  release();
  await assert.rejects(pending, errorCode('CREDENTIAL_CHANGED'));
  assert.deepEqual(credentialSnapshot(store), newer);
  assert.equal(store.secret('cookie'), 'newer-credential-from-another-authorized-path');
  engine.assertIdle();
});
