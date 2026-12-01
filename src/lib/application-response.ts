/** The protected getCorpApplication response, observed separately from its anonymous error envelope. */
type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function own(value: RecordValue, key: string): boolean { return Object.prototype.hasOwnProperty.call(value, key); }
function text(value: unknown, limit = 2048): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value);
}
function integer(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0; }

function noFailure(envelope: RecordValue): boolean {
  for (const key of ['errCode', 'errcode', 'ret', 'retCode', 'retcode']) {
    if (own(envelope, key) && envelope[key] !== 0 && envelope[key] !== '0') return false;
  }
  if (own(envelope, 'success') && envelope.success !== true) return false;
  if (own(envelope, 'reject_subadmin_ids') && (!Array.isArray(envelope.reject_subadmin_ids) || envelope.reject_subadmin_ids.length > 0)) return false;
  return true;
}
function validEntry(value: unknown, kind: 'default' | 'custom' | 'openapi'): boolean {
  if (!record(value) || Object.keys(value).length > 128) return false;
  if (kind === 'default') {
    if (!integer(value.business_id) || !text(value.app_name)) return false;
  } else {
    // Application identifiers are opaque: app_id can be a string, while the
    // administrator's app_open_id can be numeric. Neither is an AgentID rule.
    if (!text(value.name ?? value.app_name)) return false;
    const identifiers = ['app_id', 'app_open_id', 'business_id'].filter((key) => own(value, key));
    if (!identifiers.length || identifiers.some((key) => !text(value[key], 256) && !integer(value[key]))) return false;
    if (kind === 'openapi' && (!text(value.corp_id, 256) || !text(value.app_id, 256) || !integer(value.app_open_id))) return false;
  }
  // Descriptive metadata can be absent or null across applications. It is not
  // authentication evidence; only bound its size, without imposing first-row types.
  if (Object.values(value).some((item) => typeof item === 'string' && item.length > 65_536 || Array.isArray(item) && item.length > 10_000)) return false;
  return true;
}

/** Only inspect response envelopes, not per-application records or arbitrary descendants. */
export function hasApplicationResponseFailure(payload: unknown): boolean {
  if (!record(payload)) return false;
  const envelopes = [payload];
  if (record(payload.data)) envelopes.push(payload.data);
  for (const envelope of envelopes) {
    if (!noFailure(envelope)) return true;
    for (const key of ['result', 'base_resp', 'baseResponse']) {
      if (own(envelope, key) && (!record(envelope[key]) || !noFailure(envelope[key]))) return true;
    }
  }
  return false;
}

/** This is a login/application-list acknowledgment, never an IP-update acknowledgment. */
export function hasAuthenticatedApplicationList(payload: unknown): boolean {
  if (!record(payload) || !own(payload, 'data') || !record(payload.data)) return false;
  const data = payload.data;
  // Reject contradictory failure signals before considering a data-only reply.
  if (hasApplicationResponseFailure(payload)) return false;
  if (!own(data, 'testUser') || typeof data.testUser !== 'boolean') return false;
  let count = 0;
  for (const [key, kind] of [['default_app', 'default'], ['custom_app', 'custom'], ['openapi_app', 'openapi']] as const) {
    if (!own(data, key) || !Array.isArray(data[key]) || data[key].length > 5000) return false;
    count += data[key].length;
    if (count > 10_000 || !data[key].every((item) => validEntry(item, kind))) return false;
  }
  // Empty lists are valid for a protected account with no accessible apps; the
  // complete envelope, not a non-empty public catalogue or HTTP 200, is the proof.
  return true;
}
