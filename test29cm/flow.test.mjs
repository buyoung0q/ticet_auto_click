import test from 'node:test';
import assert from 'node:assert/strict';
import {Client} from '../ticket29cm/http.mjs';
import {inspect, makePlan, summary, prepare, enterQueue} from '../ticket29cm/flow.mjs';
import {fixture} from './fixture.mjs';
const holdPath = '/api/preempt/unit';
const idPath = '/api/orders/process/id';
const did = (f, path) => f.calls.some(x => x.url.pathname === path);
const journal = async () => {};

test('read-only inspection: nullable grade flags and non-priced invitation seats', async () => {
  const f = fixture(); const s = await inspect(new Client(f), f.config);
  const r = summary(s); assert.equal(r.candidateCount, 2); assert.equal(r.seatRecords, 3);
  assert.ok(f.calls.every(x => x.method === 'GET'));
  assert.ok(!JSON.stringify(r).includes('memberSequence'));
  const plan = makePlan(s, f.config); assert.equal(plan.totalKrw, 154000); assert.equal(plan.payload[0].preemptMemberSequence, 42);
});
test('missing seat map is an honest read-only report, and cannot produce a plan', async () => {
  const f = fixture(); f.routes.set('/api/preempt/seat/info', null);
  const s = await inspect(new Client(f), f.config);
  assert.equal(summary(s).seatMapAvailable, false);
  assert.throws(() => makePlan(s, f.config), /SEAT_MAP_NOT_AVAILABLE/);
});
test('a priced internal grade is still excluded when absent from public sale inventory', async () => {
  const f = fixture();
  f.routes.get('/api/order/assigns/prices').push({seatGradeCode: '002', priceTypeCode: 'N', productSalePrice: 1});
  const s = await inspect(new Client(f), f.config);
  assert.equal(summary(s).candidateCount, 2);
  assert.throws(() => makePlan(s, {...f.config, seatIds: ['fixture-seat-3']}), /SEAT_UNAVAILABLE/);
});
test('foreign seat-map scope and unauthenticated members are rejected', async () => {
  const f = fixture(); f.routes.get('/api/preempt/seat/info').placeId = 999;
  await assert.rejects(inspect(new Client(f), f.config), /SEAT_MAP_SCOPE_MISMATCH/);
  const g = fixture(); g.routes.set('/api/member/me', []);
  await assert.rejects(inspect(new Client(g), g.config), /AUTHENTICATED_MEMBER_REQUIRED/);
});
test('reject duplicate, unknown, sold and invitation seats, bad budget and unsupported fees', async () => {
  const f = fixture(); const s = await inspect(new Client(f), f.config);
  for (const override of [{seatIds: []}, {seatIds: ['fixture-seat-1', 'fixture-seat-1']}, {seatIds: ['absent']}, {seatIds: ['fixture-seat-3']}, {maxTotalKrw: 100}]) {
    assert.throws(() => makePlan(s, {...f.config, ...override}));
  }
  s.seatMap.seatAssignUnits[0].seatSaleStatusCode = '1'; assert.throws(() => makePlan(s, f.config), /SEAT_UNAVAILABLE/);
  s.seatMap.seatAssignUnits[0].seatSaleStatusCode = '0';
  s.fees = [{fixedRateYn: 'Y', useFee: 0.1}]; assert.throws(() => makePlan(s, f.config), /UNSUPPORTED_FEE_SCHEMA/);
});
test('quantity and fixed per-ticket fee affect maximum spend before mutation', async () => {
  const f = fixture(); const s = await inspect(new Client(f), f.config);
  s.fees = [{fixedRateYn: 'N', useFee: 1000, applyTypeCode: '1'}];
  assert.throws(() => makePlan(s, f.config), /MAX_TOTAL_EXCEEDED/);
  assert.equal(makePlan(s, {...f.config, maxTotalKrw: 156000}).totalKrw, 156000);
  s.capacity.userPreemptQuantity = 1; assert.throws(() => makePlan(s, f.config), /MEMBER_QUANTITY_LIMIT/);
});
test('preference selection finds consecutive seats and obeys grade, gap and budget constraints', async () => {
  const f = fixture(); const s = await inspect(new Client(f), f.config);
  const config = {...f.config, seatIds: [], selection: {quantity: 2, gradeCodes: ['001'], arrangement: 'same-row-consecutive'}};
  assert.deepEqual(makePlan(s, config).seats.map(x => x.seatUnitId), f.config.seatIds);
  assert.throws(() => makePlan(s, {...config, maxTotalKrw: 153999}), /NO_SEATS_MATCH/);
  s.seatMap.seatAssignUnits[1].num = '5';
  assert.throws(() => makePlan(s, config), /NO_SEATS_MATCH/);
  assert.equal(makePlan(s, {...config, selection: {...config.selection, arrangement: 'any'}}).seats.length, 2);
});
test('closed sale window stops before queue, even when saleStatusCode says available', async () => {
  const f = fixture(); f.routes.get('/api/public/product/ticket/info').productOnlineSaleStartDateTime = '2098-01-01 00:00:00';
  await assert.rejects(prepare(new Client(f), f.config, {journal}), /SALE_WINDOW_CLOSED/);
  assert.ok(f.calls.every(x => x.method === 'GET'));
});
test('normal queue waits the server interval, then completes and verifies token', async () => {
  const f = fixture(); const prefix = '/api2/munoqueue/api/queue/eventKey_4244274'; let ms = Date.now(); let polls = 0;
  f.responses.set(`${prefix}/enter`, Response.json({status: 'WAITING', queueToken: 'fixture-queue', pollingIntervalMs: 2500}));
  f.responses.set(`${prefix}/position`, () => { polls++; return Response.json({status: 'ADMITTED', queueToken: 'fixture-queue', canEnter: true}); });
  const sleeps = [];
  const token = await enterQueue(new Client(f), 'eventKey_4244274', {clock: () => ms, sleep: async time => { sleeps.push(time); ms += time; }});
  assert.deepEqual(sleeps, [2500]); assert.equal(polls, 1); assert.equal(token.activeToken, 'fixture-active-token');
  assert.ok(did(f, `${prefix}/complete`));
});
test('waiting queue cannot trigger hold; expiry or verification failure stops', async () => {
  const f = fixture(); f.responses.set('/api2/munoqueue/api/queue/eventKey_4244274/enter', Response.json({status: 'WAITING', queueToken: 'q', pollingIntervalMs: 3000}));
  await assert.rejects(prepare(new Client(f), f.config, {journal, queueOptions: {maxWaitMs: 1000}}), /QUEUE_TIMEOUT/); assert.ok(!did(f, holdPath));
  const g = fixture(); g.responses.set('/api2/munoqueue/api/queue/verify', Response.json({valid: false}));
  await assert.rejects(prepare(new Client(g), g.config, {journal}), /QUEUE_NOT_VERIFIED/); assert.ok(!did(g, holdPath));
  const h = fixture(); h.responses.set('/api2/munoqueue/api/queue/eventKey_4244274/enter', Response.json({...h.active(), expiresAt: '2000-01-01T00:00:00Z'}));
  await assert.rejects(prepare(new Client(h), h.config, {journal}), /QUEUE_TOKEN_EXPIRED/); assert.ok(!did(h, holdPath));
});
test('prepare persists hold outcome and produces checkout data with no payment execution', async () => {
  const f = fixture(); const events = [];
  const result = await prepare(new Client(f), f.config, {journal: async x => events.push(structuredClone(x))});
  assert.equal(result.stage, 'CHECKOUT_DATA_READY'); assert.equal(result.paymentExecuted, false);
  assert.equal(result.storage.orderReqData.ticketInformation[0].ticket.length, 2);
  assert.equal(result.storage.orderReqData.orderId, 'fixture-process-id'); assert.equal(result.pricing.totalKrw, 154000);
  assert.equal(result.paymentMethodCount, 1);
  assert.deepEqual(events.map(x => x.stage), ['HOLD_PENDING', 'HELD', 'PROCESS_ID_PENDING', 'CHECKOUT_DATA_READY']);
  const writes = f.calls.filter(x => x.method === 'POST').map(x => x.url.pathname);
  assert.deepEqual(writes, ['/api2/munoqueue/api/queue/eventKey_4244274/enter', '/api/v2/ticket/payment-methods', holdPath, idPath]);
});
test('changed seat availability after queue blocks hold', async () => {
  const f = fixture(); let reads = 0;
  f.responses.set('/api/preempt/seat/info', () => {
    const data = structuredClone(f.routes.get('/api/preempt/seat/info'));
    if (++reads > 1) data.seatAssignUnits[0].seatPreemptStatusCode = '1';
    return Response.json({resultCode: '200', data});
  });
  await assert.rejects(prepare(new Client(f), f.config, {journal}), /SEAT_UNAVAILABLE/); assert.ok(!did(f, holdPath));
});
test('HTTP 200 but hold false, partial hold or timeout never advance to process ID', async () => {
  for (const failure of ['false', 'partial', 'timeout']) {
    const f = fixture(); const events = [];
    if (failure === 'false') f.routes.get(holdPath).seatPreemptUnitResult = false;
    if (failure === 'partial') f.routes.get(holdPath).seatPreemptUnitCount = 1;
    if (failure === 'timeout') f.responses.set(holdPath, async () => { throw Error('timeout'); });
    await assert.rejects(prepare(new Client(f), f.config, {journal: async x => events.push(structuredClone(x))}));
    assert.ok(!did(f, idPath)); assert.equal(f.calls.filter(x => x.url.pathname === holdPath).length, 1);
    assert.equal(events.at(-1).stage, 'STOPPED_REVIEW_REQUIRED');
  }
});
test('failed process creation preserves held seats for manual reconciliation', async () => {
  const f = fixture(); const events = [];
  f.responses.set(idPath, new Response(null, {status: 500}));
  await assert.rejects(prepare(new Client(f), f.config, {journal: async x => events.push(structuredClone(x))}), /HTTP_500/);
  assert.equal(events.at(-1).failedAtStage, 'PROCESS_ID_PENDING');
  assert.equal(events.at(-1).hold.seatPreemptUnitCount, 2);
});
test('journal failure prevents hold; payment-method auth failure prevents hold', async () => {
  const f = fixture(); await assert.rejects(prepare(new Client(f), f.config, {journal: async () => { throw Error('disk unavailable'); }}));
  assert.ok(!did(f, holdPath));
  const g = fixture(); g.responses.set('/api/v2/ticket/payment-methods', new Response(null, {status: 401}));
  await assert.rejects(prepare(new Client(g), g.config, {journal}), /HTTP_401/); assert.ok(!did(g, holdPath));
});
