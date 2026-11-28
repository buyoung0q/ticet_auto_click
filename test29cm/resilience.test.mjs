import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client, TICKET, AUTH, COMMERCE} from '../ticket29cm/http.mjs';
import {capturedClient} from '../ticket29cm/session.mjs';
import {inspect, makePlan, prepare, preflight} from '../ticket29cm/flow.mjs';
import {fixture} from './fixture.mjs';

const publicData = JSON.parse(await readFile(new URL('./blackcombat-public-fixture.json', import.meta.url)));
const seatPath = '/api/preempt/seat/info';
const holdPath = '/api/preempt/unit';
const journal = async () => {};
function blackcombat() {
  const f = fixture(), p = structuredClone(publicData);
  p.product.serverTime = '2026-11-02 18:00:01'; // Simulated opening, never a live write.
  for (const [path, value] of [
    ['/api/public/product/ticket/item/code', 1322], ['/api/public/product/ticket/info', p.product],
    ['/api/public/product/ticket/turn/seat/info', {zoneSelectionUseYn: 'Y'}],
    ['/api/public/product/ticket/turn/detail/seat/info', [p.turn]],
    ['/api/order/unit/zones/remains', {productMasterCode: 1322, turnSequence: 12626, zonePlaceId: 529, zoneRemains: p.zones}],
    ['/api/order/assigns/prices', p.prices], ['/api/public/product/ticket/use/fee/info', p.fees],
    ['/api/order/unit/assigns/grades', p.grades], ['/api/order/unit/places/langs', p.langs],
  ]) f.routes.set(path, value);
  f.responses.set(seatPath, url => Response.json({resultCode: '200', data: {...p.seatMap, placeId: Number(url.searchParams.get('placeId'))}}));
  f.config = {itemId: 4347803, turnSequence: 12626, maxTotalKrw: 400000,
    selection: {quantity: 2, gradeCodes: ['005'], zoneIds: [530, 531], arrangement: 'same-row-consecutive'},
    runtimeOptions: {maxZones: 2, holdAttempts: 3}};
  return f;
}

test('actual public BlackCombat schema supports child-zone payload and mobile checkout in simulation', async () => {
  const f = blackcombat();
  const r = await prepare(new Client(f), f.config, {journal});
  assert.equal(r.stage, 'CHECKOUT_DATA_READY');
  assert.equal(r.totalKrw, 400000);
  assert.ok(r.payload.every(x => x.placeId === 530 && x.productMasterCode === 1322 && x.turnSequence === 12626));
  assert.equal(r.storage.ticketReqData.zonePlaceId, 529);
  assert.equal(r.storage.ticketReqData.placeName, 'F216');
  assert.equal(r.storage.ticketReqData.ticketReceiveCode, '1');
  assert.equal(r.paymentExecuted, false);
  assert.ok(f.calls.filter(x => x.url.pathname === seatPath).every(x => x.url.searchParams.get('placeId') !== '529'));
});

test('zone fallback follows whitelist and preserves zone scope even with duplicate seat IDs', async () => {
  const f = blackcombat();
  const original = f.responses.get(seatPath);
  f.responses.set(seatPath, (url, opts) => Number(url.searchParams.get('placeId')) === 530
    ? Response.json({resultCode: '200', data: {...publicData.seatMap, seatAssignUnits: []}}) : original(url, opts));
  const s = await inspect(new Client(f), f.config);
  assert.equal(s.placeId, 531);
  assert.ok(makePlan(s, f.config).payload.every(x => x.placeId === 531));
  const exact = {...f.config, selection: undefined, seatIds: ['seat-20', 'seat-19']};
  await assert.rejects(inspect(new Client(f), exact), /ZONE_REQUIRED_FOR_EXACT_SEATS/);
  await assert.rejects(inspect(new Client(f), {...f.config, selection: {...f.config.selection, zoneIds: [9999]}}), /UNKNOWN_ZONE_SELECTION/);
});

test('unrecognized zone-mode schema stops before queue or reservation', async () => {
  const f = blackcombat(); f.routes.set('/api/public/product/ticket/turn/seat/info', {newMode: 'Y'});
  await assert.rejects(prepare(new Client(f), f.config, {journal}), /ZONE_SELECTION_SCHEMA/);
  assert.ok(f.calls.every(c => c.method === 'GET'));
});

test('known zero-held conflict permits bounded reselection with different seats', async () => {
  const f = blackcombat(); let holds = 0; const events = [], attempts = [];
  f.responses.set(holdPath, (url, opts) => {
    const seats = JSON.parse(opts.body).map(s => s.seatUnitId); attempts.push(seats);
    return Response.json({resultCode: '200', data: ++holds === 1
      ? {seatPreemptUnitResult: false, seatPreemptUnitCount: 0, preemptFailSeatUnitIds: seats}
      : {seatPreemptUnitResult: true, seatPreemptUnitCount: 2, processEndTime: new Date().toISOString()}});
  });
  const r = await prepare(new Client(f), f.config, {journal: async x => events.push(x.stage), sleep: async () => {}});
  assert.equal(r.holdAttempt, 2); assert.equal(holds, 2);
  assert.ok(attempts[1].every(s => !attempts[0].includes(s)));
  assert.ok(events.includes('CONFLICT_NO_SEATS_HELD'));
});

test('partial, unknown, malformed and timed-out holds never retry even when three attempts configured', async () => {
  for (const outcome of [null, {seatPreemptUnitResult: false, seatPreemptUnitCount: 1, preemptFailSeatUnitIds: ['seat-20']},
    {seatPreemptUnitResult: false, seatPreemptUnitCount: 0, preemptFailSeatUnitIds: ['foreign-seat']}, 'timeout']) {
    const f = blackcombat(); const events = [];
    f.responses.set(holdPath, () => { if (outcome === 'timeout') throw Error('connection reset'); return Response.json({resultCode: '200', data: outcome}); });
    await assert.rejects(prepare(new Client(f), f.config, {journal: async x => events.push(structuredClone(x)), sleep: async () => {}}));
    assert.equal(f.calls.filter(c => c.url.pathname === holdPath).length, 1);
    assert.equal(events.at(-1).stage, 'STOPPED_REVIEW_REQUIRED');
    assert.equal(events.at(-1).reconciliation.ownershipVerified, false);
    assert.ok(!f.calls.some(c => c.url.pathname === '/api/orders/process/id'));
  }
});

test('opening wait rechecks server time before joining queue and has bounded budget', async () => {
  const f = fixture(); const p = f.routes.get('/api/public/product/ticket/info');
  p.serverTime = '2026-11-02 17:59:59'; p.productOnlineSaleStartDateTime = '2026-11-02 18:00:00';
  const sleeps = []; let now = 0;
  await prepare(new Client(f), {...f.config, runtimeOptions: {openWaitMs: 2000}}, {journal, clock: () => now,
    sleep: async ms => { assert.ok(f.calls.every(c => c.method === 'GET')); sleeps.push(ms); now += ms; p.serverTime = '2026-11-02 18:00:00'; }});
  assert.deepEqual(sleeps, [1000]);
});

test('GET transient retry respects Retry-After and stops on long backoff; POST never retries', async () => {
  for (const [method, retryAfter, expectedCalls] of [['GET', '3', 3], ['GET', '60', 1], ['POST', '3', 1]]) {
    let calls = 0; const waits = [];
    const c = new Client({fetchImpl: async () => { calls++; return new Response(null, {status: 429, headers: {'retry-after': retryAfter}}); }, sleep: async ms => waits.push(ms)});
    await assert.rejects(c.request(TICKET, method === 'GET' ? seatPath : holdPath, {method}), /HTTP_429/);
    assert.equal(calls, expectedCalls); assert.ok(waits.every(ms => ms >= 3000));
  }
});

test('parallel expired reads share one normal refresh; secrets are not logged or forwarded to other hosts', async () => {
  const logs = []; let refreshes = 0, persisted;
  const c = new Client({sessions: [{origin: TICKET, headers: {authorization: 'Bearer old', cookie: 'refresh_token=refresh-secret; x-device-id=device-secret; analytics=not-auth'}},
    {origin: COMMERCE, headers: {authorization: 'Bearer old'}}], log: x => logs.push(x), onSessionChange: async x => { persisted = structuredClone(x); },
    fetchImpl: async (input, opts) => {
      const u = new URL(input);
      if (u.origin === AUTH) {
        refreshes++; assert.equal(u.pathname, '/api/v1/auth/refresh'); assert.ok(!opts.headers.cookie.includes('analytics'));
        await new Promise(resolve => setImmediate(resolve));
        return Response.json({result: 'SUCCESS', data: {accessToken: 'new-secret'}}, {headers: {'set-cookie': 'refresh_token=rotated-secret; Path=/'}});
      }
      if (opts.headers.authorization === 'Bearer old') return new Response(null, {status: 401});
      return Response.json({result: 'SUCCESS', data: [{id: 42}]});
    }});
  await Promise.all([c.ticket('/api/member/me'), c.ticket('/api/member/me')]);
  assert.equal(refreshes, 1); assert.equal(persisted.authCookies.refresh_token, 'rotated-secret');
  assert.equal(c.sessions.get(COMMERCE).authorization, 'Bearer new-secret');
  assert.ok(!JSON.stringify(logs).includes('-secret'));
});

test('401 reservation is not replayed or refreshed automatically', async () => {
  let calls = 0;
  const c = new Client({authCookies: {refresh_token: 'x', 'x-device-id': 'y'}, fetchImpl: async () => { calls++; return new Response(null, {status: 401}); }});
  await assert.rejects(c.request(TICKET, holdPath, {method: 'POST'}), /HTTP_401/);
  assert.equal(calls, 1);
});

test('refreshed credentials survive client restart in private cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ticket-session-test-')); const file = join(dir, 'capture.txt');
  try {
    await writeFile(file, `curl '${TICKET}/api/member/me' -H 'Authorization: Bearer old' -b 'refresh_token=r; x-device-id=d'`);
    let refreshes = 0;
    const fetchImpl = async (input, opts) => {
      if (new URL(input).origin === AUTH) { refreshes++; return Response.json({result: 'SUCCESS', data: {accessToken: 'fresh'}}); }
      return opts.headers.authorization === 'Bearer fresh' ? Response.json({result: 'SUCCESS', data: [{id: 42}]}) : new Response(null, {status: 401});
    };
    await (await capturedClient({curlFile: file, runtime: dir, fetchImpl})).ticket('/api/member/me');
    const second = await capturedClient({curlFile: file, runtime: dir, fetchImpl, includeCommerce: true});
    await second.ticket('/api/member/me'); assert.equal(refreshes, 1);
    assert.equal(second.sessions.get(COMMERCE).authorization, 'Bearer fresh');
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test('preflight reports zone/mobile mode and unopened sale without booking writes', async () => {
  const f = blackcombat(); f.routes.get('/api/public/product/ticket/info').serverTime = '2026-11-02 01:35:00';
  const r = await preflight(new Client(f), f.config);
  assert.equal(r.bookingMode, 'ZONE_THEN_DESIGNATED_SEAT'); assert.equal(r.deliveryMode, 'MOBILE');
  assert.equal(r.selection.valid, true); assert.equal(r.saleWindowOpen, false);
  assert.equal(r.bookingWritesPerformed, false); assert.equal(r.browserHandoffVerified, false);
  assert.ok(f.calls.every(c => c.method === 'GET'));
});
