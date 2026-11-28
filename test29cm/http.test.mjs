import test from 'node:test';
import assert from 'node:assert/strict';
import {parseCurl, words, Client, TICKET, QUEUE, COMMERCE, commerceSession} from '../ticket29cm/http.mjs';
import {fixture} from './fixture.mjs';

test('cURL parsing preserves quoted credentials but never interprets commands', () => {
  const s = parseCurl(`curl --url '${TICKET}/api/member/me' -H 'Authorization: Bearer fixture' -b 'literal=$(never_execute); a=b'`);
  assert.equal(s.headers.cookie, 'literal=$(never_execute); a=b');
  assert.equal(s.headers.authorization, 'Bearer fixture');
  assert.deepEqual(words("curl \\\n 'a'"), ['curl', 'a']);
  assert.throws(() => parseCurl(`curl '${TICKET}' ; echo oops`), /CURL_SHELL_OPERATOR/);
});
test('reject wrong hosts, unsupported commands, header injection and unclosed quotes', () => {
  for (const text of ["curl 'https://example.com'", `curl '${TICKET}' --output file`, `curl '${TICKET}' -H 'X: a\nb'`, `curl '${TICKET}`]) assert.throws(() => parseCurl(text));
});
test('commerce credentials contain only the known first-party Bearer header', () => {
  const c = commerceSession({origin: TICKET, headers: {cookie: 'private=value', authorization: 'Bearer fixture'}});
  assert.equal(c.origin, COMMERCE); assert.deepEqual(c.headers, {authorization: 'Bearer fixture'});
});
test('deny payment, cancellation, arbitrary URLs and mutated read endpoints before fetch', async () => {
  let count = 0; const client = new Client({fetchImpl: async () => { count++; }});
  for (const [origin, path, method] of [
    [TICKET, '/api/payment/musinsa/session', 'POST'], [TICKET, '/api/orders/process', 'POST'],
    [TICKET, '/api/preempt/release/unit', 'POST'], [TICKET, '/api/member/me', 'POST'],
    [TICKET, 'https://example.com/api/member/me', 'GET'],
  ]) await assert.rejects(client.request(origin, path, {method}), /ENDPOINT_NOT_ALLOWED/);
  assert.equal(count, 0);
});
test('HTTP success with business rejection is still failure; malformed envelope fails', async () => {
  for (const body of [{resultCode: '422', data: null}, {}]) {
    const c = new Client({fetchImpl: async () => Response.json(body)});
    await assert.rejects(c.ticket('/api/preempt/seat/info'), /BUSINESS_/);
  }
});
test('redirect refused without following credentials', async () => {
  const f = fixture(); let count = 0;
  const c = new Client({sessions: f.sessions, fetchImpl: async (u, opts) => { count++; assert.equal(opts.redirect, 'manual'); return new Response(null, {status: 302, headers: {location: 'https://example.com'}}); }});
  await assert.rejects(c.ticket('/api/member/me'), /REDIRECT_REFUSED/); assert.equal(count, 1);
});
test('queue receives no account headers and logs omit query tokens', async () => {
  const f = fixture(); const logs = []; const c = new Client({...f, log: x => logs.push(x)});
  await c.request(QUEUE, '/api2/munoqueue/api/queue/eventKey_4244274/position', {query: {queueToken: 'very-private-value'}});
  assert.equal(f.calls[0].headers.cookie, undefined); assert.equal(f.calls[0].headers.authorization, undefined);
  assert.ok(!JSON.stringify(logs).includes('very-private-value'));
});
test('ambiguous writes are never automatically retried or logged with response bodies', async () => {
  let count = 0; const c = new Client({fetchImpl: async () => { count++; throw Error('private-cookie'); }});
  await assert.rejects(c.request(TICKET, '/api/preempt/unit', {method: 'POST', body: []}), e => e.code === 'WRITE_OUTCOME_UNKNOWN' && !e.message.includes('private-cookie'));
  assert.equal(count, 1);
});
