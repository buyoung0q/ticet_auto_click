import {readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {responseDiagnostic} from './diagnostics.mjs';

export const TICKET = 'https://ticket.29cm.co.kr';
export const QUEUE = 'https://api.one.musinsa.com';
export const COMMERCE = 'https://commerce-api.29cm.co.kr';
export const AUTH = 'https://user-auth-api.29cm.co.kr';
export class FlowError extends Error {
  constructor(code, detail = '') { super(detail ? `${code}: ${detail}` : code); this.code = code; }
}
export function requireThat(value, code) { if (!value) throw new FlowError(code); }

// Parse copied Bash cURL as data. No shell or subprocess is ever invoked.
export function words(text) {
  const result = []; let word = '', quote = '', started = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") { if (ch === "'") quote = ''; else word += ch; started = true; continue; }
    if (ch === '\\' && text[i + 1] === '\r' && text[i + 2] === '\n') { i += 2; continue; }
    if (ch === '\\' && text[i + 1] === '\n') { i++; continue; }
    if (ch === '\\') { requireThat(i + 1 < text.length, 'CURL_ESCAPE'); word += text[++i]; started = true; continue; }
    if (quote === '"') { if (ch === '"') quote = ''; else word += ch; started = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; started = true; continue; }
    if (/\s/.test(ch)) { if (started) result.push(word); word = ''; started = false; continue; }
    requireThat(!';|&<>`'.includes(ch), 'CURL_SHELL_OPERATOR');
    word += ch; started = true;
  }
  requireThat(!quote, 'CURL_UNCLOSED_QUOTE');
  if (started) result.push(word);
  return result;
}
export function parseCurl(text, expectedOrigin = TICKET) {
  const argv = words(text.replace(/^\uFEFF/, '').trim());
  requireThat(['curl', 'curl.exe'].includes(argv.shift()), 'CURL_COMMAND');
  let url, method = 'GET'; const headers = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (['--compressed', '--globoff'].includes(flag)) continue;
    if (['--url', '-H', '--header', '-b', '--cookie', '-X', '--request', '--data-raw'].includes(flag)) {
      const value = argv[++i]; requireThat(value !== undefined, 'CURL_MISSING_VALUE');
      if (flag === '--url') url = value;
      else if (flag === '-H' || flag === '--header') {
        const pos = value.indexOf(':'); requireThat(pos > 0, 'CURL_HEADER');
        const key = value.slice(0, pos).trim().toLowerCase();
        requireThat(!/[\r\n]/.test(value), 'CURL_HEADER_NEWLINE');
        headers[key] = value.slice(pos + 1).trim();
      } else if (flag === '-b' || flag === '--cookie') {
        requireThat(value.includes('=') && !/[\r\n]/.test(value), 'COOKIE_MUST_BE_INLINE'); headers.cookie = value;
      } else if (flag === '-X' || flag === '--request') method = value.toUpperCase();
      else method = 'POST'; // Body is never replayed; only extract origin-scoped credentials.
    } else if (flag.startsWith('https://') && !url) url = flag;
    else throw new FlowError('CURL_UNSUPPORTED_FLAG');
  }
  let parsed; try { parsed = new URL(url); } catch { throw new FlowError('CURL_URL'); }
  requireThat(parsed.origin === expectedOrigin && !parsed.username && !parsed.password, 'CURL_WRONG_ORIGIN');
  const kept = {};
  for (const key of ['authorization', 'cookie', 'accept-language', 'user-agent']) if (headers[key]) kept[key] = headers[key];
  return {origin: parsed.origin, path: parsed.pathname, method, headers: kept};
}
export async function loadCurl(path, origin = TICKET) { return parseCurl(await readFile(path, 'utf8'), origin); }

// The captured first-party APIService applies the same access-token Bearer header
// to useCommerce(). Forward that one header to this fixed 29CM origin only.
// Raw Cookie lacks Domain/Path metadata, so never copy it across origins.
export function commerceSession(ticketSession) {
  requireThat(ticketSession.origin === TICKET && /^Bearer \S+$/i.test(ticketSession.headers.authorization ?? ''), 'COMMERCE_BEARER_REQUIRED');
  return {origin: COMMERCE, headers: {authorization: ticketSession.headers.authorization}};
}

const reads = new Set([
  '/api/member/me', '/api/public/product/ticket/item/code', '/api/public/product/ticket/info',
  '/api/public/product/ticket/turn/info', '/api/public/product/ticket/turn/detail/seat/info',
  '/api/preempt/seat/info', '/api/preempt/order/quantity/check', '/api/order/assigns/prices',
  '/api/order/unit/assigns/grades', '/api/order/unit/places/langs',
  '/api/public/product/ticket/use/fee/info', '/api/public/product/ticket/validation',
  '/api/public/product/ticket/turn/seat/info', '/api/order/unit/zones', '/api/order/unit/zones/remains',
]);
const writes = new Set(['/api/preempt/unit', '/api/orders/process/id']);
export function permitted(url, method) {
  if (url.origin === TICKET) return method === 'GET' ? reads.has(url.pathname) : method === 'POST' && writes.has(url.pathname);
  if (url.origin === COMMERCE) return method === 'POST' && url.pathname === '/api/v2/ticket/payment-methods';
  if (url.origin !== QUEUE) return false;
  return method === 'GET'
    ? /^\/api2\/munoqueue\/api\/queue\/(eventKey_\d+\/position|verify)$/.test(url.pathname)
    : method === 'POST' && /^\/api2\/munoqueue\/api\/queue\/eventKey_\d+\/(enter|complete)$/.test(url.pathname);
}
export function decodeJson(bytes) {
  let text;
  try { text = new TextDecoder('utf-8', {fatal: true}).decode(bytes); }
  catch { text = new TextDecoder('euc-kr', {fatal: true}).decode(bytes); }
  try { return JSON.parse(text); } catch { throw new FlowError('RESPONSE_NOT_JSON'); }
}
export class Client {
  constructor({sessions = [], fetchImpl = fetch, timeoutMs = 15000, log = () => {}, readRetries = 2, sleep = delay, authCookies, onSessionChange = async () => {}} = {}) {
    this.sessions = new Map(sessions.map(s => [s.origin, {...s.headers}]));
    this.fetchImpl = fetchImpl; this.timeoutMs = timeoutMs; this.log = log;
    requireThat(Number.isInteger(readRetries) && readRetries >= 0 && readRetries <= 2, 'READ_RETRY_LIMIT');
    this.readRetries = readRetries; this.sleep = sleep;
    this.onSessionChange = onSessionChange;
    const parsedCookies = Object.fromEntries((this.sessions.get(TICKET)?.cookie ?? '').split(/;\s*/).filter(x => x.includes('=')).map(x => [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)]));
    this.authCookies = Object.fromEntries(['refresh_token', 'access_token', 'x-device-id', '_user_segment'].filter(k => (authCookies ?? parsedCookies)[k]).map(k => [k, (authCookies ?? parsedCookies)[k]]));
  }
  canRefresh() { return !!this.authCookies.refresh_token && !!this.authCookies['x-device-id']; }
  sessionSnapshot() { return {sessions: [...this.sessions].map(([origin, headers]) => ({origin, headers})), authCookies: this.authCookies}; }
  async refreshAccess() {
    requireThat(this.canRefresh(), 'AUTH_REFRESH_CAPTURE_REQUIRED');
    if (this.refreshPending) return this.refreshPending;
    this.refreshPending = (async () => {
      const path = '/api/v1/auth/refresh'; let status, responseShape;
      try {
        // Mirrors first-party JwtTokenManager. Fixed host, only authentication cookies.
        const r = await this.fetchImpl(`${AUTH}${path}`, {method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs),
          headers: {cookie: Object.entries(this.authCookies).map(([k, v]) => `${k}=${v}`).join('; '),
            'x-device-id': this.authCookies['x-device-id'], origin: TICKET, referer: `${TICKET}/`, accept: 'application/json'}});
        status = r.status;
        requireThat(r.ok, `AUTH_REFRESH_HTTP_${r.status}`);
        const value = decodeJson(await r.arrayBuffer()); responseShape = responseDiagnostic(value);
        requireThat(value.result === 'SUCCESS' && typeof value.data?.accessToken === 'string' && value.data.accessToken.length > 0, 'AUTH_REFRESH_SCHEMA');
        this.authCookies.access_token = value.data.accessToken;
        // Rotated refresh cookies stay within the same first-party authentication flow.
        for (const line of r.headers.getSetCookie?.() ?? []) {
          const pair = line.split(';')[0]; const i = pair.indexOf('='); const key = pair.slice(0, i);
          if (['refresh_token', 'x-device-id', '_user_segment'].includes(key)) this.authCookies[key] = pair.slice(i + 1);
        }
        for (const origin of [TICKET, COMMERCE]) {
          const headers = this.sessions.get(origin); if (!headers) continue;
          const updated = {...headers, authorization: `Bearer ${value.data.accessToken}`};
          if (origin === TICKET) updated.cookie = (headers.cookie ?? '').split(/;\s*/).filter(x => x && !x.startsWith('access_token=')).concat(`access_token=${value.data.accessToken}`).join('; ');
          this.sessions.set(origin, updated);
        }
        await this.onSessionChange(this.sessionSnapshot());
      } catch (error) { if (error instanceof FlowError) throw error; throw new FlowError('AUTH_REFRESH_FAILED'); }
      finally { this.log({stage: 'AUTH_REFRESH', method: 'POST', origin: AUTH, path, httpStatus: status ?? null, response: responseShape}); }
    })();
    try { return await this.refreshPending; } finally { this.refreshPending = undefined; }
  }
  setQueueCookie(event, token) {
    requireThat(/^eventKey_\d+$/.test(event), 'QUEUE_EVENT');
    const headers = this.sessions.get(TICKET) ?? {};
    const name = `mq_token_${event}`;
    const cookies = (headers.cookie ?? '').split(/;\s*/).filter(c => c && c.split('=')[0] !== name);
    cookies.push(`${name}=${encodeURIComponent(JSON.stringify(token))}`);
    this.sessions.set(TICKET, {...headers, cookie: cookies.join('; ')});
  }
  async request(origin, path, options = {}) {
    const method = options.method ?? 'GET';
    let authRetried = false;
    let attemptedAuthorization = this.sessions.get(origin)?.authorization;
    for (let attempt = 0; ; attempt++) {
      try { return await this.requestOnce(origin, path, options); }
      catch (error) {
        const canReplayRead = method === 'GET' || origin === COMMERCE && path === '/api/v2/ticket/payment-methods';
        if (error.code === 'HTTP_401' && canReplayRead && !authRetried && [TICKET, COMMERCE].includes(origin) && this.canRefresh()) {
          authRetried = true;
          if (attemptedAuthorization === this.sessions.get(origin)?.authorization) await this.refreshAccess();
          attemptedAuthorization = this.sessions.get(origin)?.authorization;
          continue;
        }
        const transient = ['READ_NETWORK_FAILED', 'HTTP_408', 'HTTP_429', 'HTTP_502', 'HTTP_503', 'HTTP_504'].includes(error.code);
        if (method !== 'GET' || !transient || attempt >= this.readRetries) throw error;
        const waitMs = Math.max(1000 * 2 ** attempt, error.retryAfterMs ?? 0);
        // A long server backoff is a stop, never permission to retry early.
        if (waitMs > 30000) throw error;
        this.log({stage: 'READ_RETRY', method, origin, path, attempt: attempt + 1, waitMs, errorCode: error.code});
        await this.sleep(waitMs);
      }
    }
  }
  async requestOnce(origin, path, {method = 'GET', query = {}, body, bearer} = {}) {
    const url = new URL(path, origin);
    requireThat(url.origin === origin && permitted(url, method), 'ENDPOINT_NOT_ALLOWED');
    url.search = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined)).toString();
    // Queue tokens never reuse 29CM account cookies. Redirects never forward credentials.
    const headers = {accept: 'application/json', ...(origin === QUEUE ? {} : this.sessions.get(origin))};
    if (method === 'POST') headers['content-type'] = 'application/json';
    if (bearer) { requireThat(origin === QUEUE && url.pathname.endsWith('/verify'), 'BEARER_SCOPE'); headers.authorization = `Bearer ${bearer}`; }
    const start = performance.now(); let status, diagnostic, errorCode;
    try {
      const response = await this.fetchImpl(url, {method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs)});
      status = response.status;
      requireThat(status < 300 || status >= 400, 'REDIRECT_REFUSED');
      const bytes = await response.arrayBuffer();
      let json;
      try { json = decodeJson(bytes); diagnostic = responseDiagnostic(json); }
      catch (e) { if (response.ok) throw e; diagnostic = {nonJsonResponse: true, bytes: bytes.byteLength}; }
      if (!response.ok) {
        const error = new FlowError(`HTTP_${status}`);
        const retryAfter = response.headers.get('retry-after');
        if (retryAfter) error.retryAfterMs = /^\d+(?:\.\d+)?$/.test(retryAfter) ? Number(retryAfter) * 1000 : Math.max(0, Date.parse(retryAfter) - Date.now());
        throw error;
      }
      requireThat(json && typeof json === 'object' && !Array.isArray(json), 'RESPONSE_SCHEMA');
      if (origin === TICKET) requireThat(url.pathname === '/api/member/me' ? json.result === 'SUCCESS' : json.resultCode !== undefined, 'BUSINESS_ENVELOPE_MISSING');
      if (origin === COMMERCE) requireThat(json.result !== undefined, 'BUSINESS_ENVELOPE_MISSING');
      if (json.resultCode !== undefined) {
        if (String(json.resultCode) !== '200') throw new FlowError(`BUSINESS_${String(json.resultCode).replace(/[^\w-]/g, '').slice(0, 20)}`);
      } else if (json.result !== undefined && json.result !== 'SUCCESS') throw new FlowError('BUSINESS_FAILED');
      return json;
    } catch (error) {
      errorCode = error instanceof FlowError ? error.code : method === 'POST' ? 'WRITE_OUTCOME_UNKNOWN' : 'READ_NETWORK_FAILED';
      if (error instanceof FlowError) throw error;
      // No automatic retries: a timed-out POST can still have succeeded server-side.
      throw new FlowError(method === 'POST' ? 'WRITE_OUTCOME_UNKNOWN' : 'READ_NETWORK_FAILED');
    } finally { this.log({method, origin, path: url.pathname, httpStatus: status ?? null, elapsedMs: Math.round(performance.now() - start), errorCode, response: diagnostic}); }
  }
  async ticket(path, query = {}) { return (await this.request(TICKET, path, {query})).data; }
}
