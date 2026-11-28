import {createHash} from 'node:crypto';

// Describe structure without persisting member details, tokens or arbitrary text.
export function shape(value, depth = 0) {
  if (value === null) return 'null';
  if (depth > 6) return typeof value;
  if (Array.isArray(value)) return {type: 'array', count: value.length, sample: value.slice(0, 2).map(x => shape(x, depth + 1))};
  if (typeof value !== 'object') return typeof value;
  return Object.fromEntries(Object.keys(value).sort().slice(0, 120).map(k => [k, /token|cookie|authorization|password|member|user|email|phone|name|address/i.test(k) ? '[private field]' : shape(value[k], depth + 1)]));
}
export function responseDiagnostic(value) {
  const schema = shape(value);
  return {schema, schemaHash: createHash('sha256').update(JSON.stringify(schema)).digest('hex').slice(0, 16)};
}
export function recoveryFor(code) {
  if (code.startsWith('AUTH_REFRESH') || ['HTTP_401', 'AUTHENTICATED_MEMBER_REQUIRED', 'COMMERCE_BEARER_REQUIRED'].includes(code)) return {category: 'authentication', next: 'Refresh the login capture, then rerun preflight. Do not repeat a pending POST.'};
  if (code === 'HTTP_403') return {category: 'access', next: 'Check the normal login/queue flow; do not bypass the rejection.'};
  if (code === 'HTTP_429') return {category: 'rate-limit', next: 'Respect Retry-After; bounded GET retries only.'};
  if (['SALE_WINDOW_CLOSED', 'SEAT_MAP_NOT_AVAILABLE'].includes(code)) return {category: 'opening', next: 'Refresh metadata within the configured opening wait budget.'};
  if (['SEAT_UNAVAILABLE', 'NO_SEATS_MATCH_PREFERENCES_AND_BUDGET', 'NO_ZONE_MATCHES_SELECTION', 'HOLD_REJECTED'].includes(code)) return {category: 'inventory', next: 'Re-select only within configured grades, zones, quantity and budget; no retry if any hold may exist.'};
  if (/WRITE_OUTCOME_UNKNOWN|HOLD_COUNT_MISMATCH|HOLD_TIMESTAMP|ORDER_ID_SCHEMA/.test(code)) return {category: 'ambiguous-write', next: 'Preserve the journal. Inspect server state before any further mutation.'};
  if (/SCHEMA|MISMATCH|UNSUPPORTED|ENVELOPE|PUBLIC_GRADE|ZONE_SELECTION/.test(code)) return {category: 'contract', next: 'Use response shape and stage diagnostics to update the adapter; never guess a new write endpoint.'};
  return {category: 'stopped', next: 'Inspect the recorded stage and response shape before continuing.'};
}
