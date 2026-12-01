import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasAuthenticatedApplicationList } from '../src/lib/application-response';

function response() {
  return { data: {
    default_app: [{ business_id: 7, app_name: 'Synthetic built-in', create_time: 1, open_state: 1, user_list: [], ever_opened: true }],
    custom_app: [],
    openapi_app: [{ corp_id: 'synthetic-corporation', app_id: 'opaque-app-identifier', app_open_id: 5629500000000999, name: 'Synthetic application', imgid: 'synthetic-image' }],
    testUser: false,
  } };
}

test('the observed protected data-only response is positive without inventing an error code', () => {
  assert.equal(hasAuthenticatedApplicationList(response()), true);
  assert.equal(hasAuthenticatedApplicationList({ data: { default_app: [], custom_app: [], openapi_app: [], testUser: true } }), true);
  const nullableMetadata = response();
  Object.assign(nullableMetadata.data.default_app[0], { create_time: null, ever_opened: null, user_list: null });
  assert.equal(hasAuthenticatedApplicationList(nullableMetadata), true);
});

test('anonymous, HTML, partial and generic successful replies are not the protected application envelope', () => {
  for (const payload of [null, [], '<html>administration</html>', { result: { errCode: -3 } }, { success: true }, { data: {} },
    { data: { default_app: [], custom_app: [], openapi_app: [] } }, { data: { default_app: [], testUser: false } }]) {
    assert.equal(hasAuthenticatedApplicationList(payload), false);
  }
});

test('contradictory failure codes, failed success flags and rejected lists override the data shape', () => {
  for (const patch of [
    { errCode: -3 }, { errcode: '1' }, { ret: 9 }, { success: false },
    { result: { errCode: -3 } }, { base_resp: { ret: -1 } }, { baseResponse: { errcode: 3 } },
    { errCode: 0, result: { errCode: 9 } }, { reject_subadmin_ids: ['synthetic-rejected'] },
  ]) assert.equal(hasAuthenticatedApplicationList({ ...response(), ...patch }), false);
  for (const patch of [{ errCode: -3 }, { success: false }, { result: { errcode: -3 } }, { reject_subadmin_ids: ['synthetic-rejected'] }, { reject_subadmin_ids: null }]) {
    const value = response();Object.assign(value.data, patch);
    assert.equal(hasAuthenticatedApplicationList(value), false);
  }
  assert.equal(hasAuthenticatedApplicationList({ ...response(), errCode: 0, result: { errcode: '0' } }), true);
});

test('envelope and stable application identity types are checked without guessing public app-id syntax', () => {
  for (const patch of [{ testUser: 'false' }, { default_app: {} }, { custom_app: null }, { openapi_app: '[]' },
    { default_app: [null] }, { default_app: [{ business_id: '7', app_name: 'Synthetic' }] },
    { default_app: [{ business_id: 7, app_name: '' }] }, { custom_app: [{ unknown: true }] },
    { openapi_app: [{ corp_id: 'synthetic', app_id: 'opaque', app_open_id: Number.MAX_SAFE_INTEGER + 1, name: 'Synthetic' }] }]) {
    const value = response();Object.assign(value.data, patch);
    assert.equal(hasAuthenticatedApplicationList(value), false);
  }
  const custom = response();
  Object.assign(custom.data, { custom_app: [{ app_id: 'opaque-custom-id', app_name: 'Synthetic custom' }] });
  assert.equal(hasAuthenticatedApplicationList(custom), true);
});

test('untrusted arrays, labels, inherited fields and metadata have bounded shape', () => {
  const tooMany = response();tooMany.data.default_app = Array.from({ length: 5001 }, () => ({ business_id: 7, app_name: 'Synthetic', create_time: 1, open_state: 1, user_list: [], ever_opened: true }));
  assert.equal(hasAuthenticatedApplicationList(tooMany), false);
  const longName = response();longName.data.openapi_app[0].name = 'x'.repeat(2049);
  assert.equal(hasAuthenticatedApplicationList(longName), false);
  const hugeMetadata = response();hugeMetadata.data.openapi_app[0].imgid = 'x'.repeat(65_537);
  assert.equal(hasAuthenticatedApplicationList(hugeMetadata), false);
  assert.equal(hasAuthenticatedApplicationList(Object.create(response())), false);
});
