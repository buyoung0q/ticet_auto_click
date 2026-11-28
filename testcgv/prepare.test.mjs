import test from 'node:test';
import assert from 'node:assert/strict';
import {planBooking, prepareBooking} from '../ticketcgv/prepare.mjs';

const config = {movieTitle: '듄-파트 3', theaterName: '용산아이파크몰', format: 'IMAX', dates: [], startBefore: '18:00', quantity: 2, rows: ['G', 'H', 'I'], seatMin: 19, seatMax: 26, maxTotalKrw: 60000};
const show = id => ({id, movieTitle: '듄-파트 3', theaterName: '용산아이파크몰', format: 'IMAX LASER 2D', date: '2099-12-16', startTime: '13:10', availableSeats: 5});
const seats = [{id: 'G19', label: 'G19', available: true}, {id: 'G20', label: 'G20', available: true}];
function fixture(overrides = {}) {
  const calls = [], journals = [];
  const adapter = {
    scan: async () => { calls.push('scan'); return {showtimes: [show('1')], complete: true}; },
    inspectSeats: async () => { calls.push('inspect'); return seats; },
    selectSeats: async () => { calls.push('select'); return {selectedLabels: ['G19', 'G20'], totalKrw: 52000, paymentButtonVisible: true}; },
    ...overrides
  };
  const journal = async receipt => { calls.push(`journal:${receipt.stage}`); journals.push(structuredClone(receipt)); };
  return {adapter, calls, journals, journal};
}

test('plan scans candidates until exact seats are found, never selecting seats', async () => {
  const f = fixture();
  f.adapter.scan = async () => ({complete: true, showtimes: [show('1'), show('2')]});
  f.adapter.inspectSeats = async showtime => { f.calls.push(showtime.id); return showtime.id === '1' ? [] : seats; };
  const result = await planBooking(f.adapter, config);
  assert.equal(result.stage, 'PLAN_READY');
  assert.equal(result.showtime.id, '2');
  assert.equal(result.estimatedTotalKrw, null);
  assert.deepEqual(f.calls, ['1', '2']);
});

test('prepare validates budget and prior receipt before any adapter call', async () => {
  const f = fixture();
  await assert.rejects(prepareBooking(f.adapter, {...config, maxTotalKrw: null}, f), {code: 'PREPARE_BUDGET_REQUIRED'});
  for (const stage of ['SELECTION_PENDING', 'SEATS_SELECTED_PAYMENT_PENDING', 'STOPPED_REVIEW_REQUIRED', 'STARTING']) {
    await assert.rejects(prepareBooking(f.adapter, config, {...f, existingReceipt: {stage}}), {code: 'PREVIOUS_SELECTION_REVIEW_REQUIRED'});
  }
  assert.deepEqual(f.calls, []);
});

test('selection has a durable pre-click journal and stops before payment', async () => {
  const f = fixture();
  const result = await prepareBooking(f.adapter, config, {...f, existingReceipt: {stage: 'STOPPED_BEFORE_SELECTION'}});
  assert.equal(result.stage, 'SEATS_SELECTED_PAYMENT_PENDING');
  assert.equal(result.paymentExecuted, false);
  assert.equal(result.serverHoldVerified, false);
  assert.deepEqual(f.calls, ['scan', 'inspect', 'journal:SELECTION_PENDING', 'select', 'journal:SEATS_SELECTED_PAYMENT_PENDING']);
});

test('no match and incomplete scan stop before selection with a restartable journal', async () => {
  for (const [result, code] of [[{complete: false, showtimes: [show('1')]}, 'SCAN_INCOMPLETE'], [{complete: true, showtimes: []}, 'NO_MATCHING_SEATS']]) {
    const f = fixture({scan: async () => result});
    await assert.rejects(prepareBooking(f.adapter, config, f), {code});
    assert.equal(f.journals.at(-1).stage, 'STOPPED_BEFORE_SELECTION');
    assert.ok(!f.calls.includes('select'));
  }
});

test('journal failure blocks seat clicks', async () => {
  const f = fixture();
  await assert.rejects(prepareBooking(f.adapter, config, {...f, journal: async () => { throw Error('disk full'); }}), {code: 'JOURNAL_FAILED_BEFORE_SELECTION'});
  assert.ok(!f.calls.includes('select'));
});

test('wrong labels, excessive/unknown total, or missing payment UI stop for review without retry', async () => {
  const good = {selectedLabels: ['G19', 'G20'], totalKrw: 52000, paymentButtonVisible: true};
  for (const [patch, code] of [
    [{selectedLabels: ['G19', 'G21']}, 'SELECTED_LABELS_MISMATCH'],
    [{selectedLabels: ['G19', 'G19']}, 'SELECTED_LABELS_MISMATCH'],
    [{totalKrw: null}, 'SELECTED_TOTAL_UNKNOWN'],
    [{totalKrw: 60001}, 'SELECTED_TOTAL_EXCEEDS_BUDGET'],
    [{paymentButtonVisible: false}, 'PAYMENT_PENDING_UI_NOT_VERIFIED']
  ]) {
    const f = fixture();
    f.adapter.selectSeats = async () => { f.calls.push('select'); return {...good, ...patch}; };
    await assert.rejects(prepareBooking(f.adapter, config, f), {code});
    assert.equal(f.calls.filter(call => call === 'select').length, 1);
    assert.equal(f.journals.at(-1).stage, 'STOPPED_REVIEW_REQUIRED');
    assert.equal(f.journals.at(-1).paymentExecuted, false);
  }
});

test('uncertain seat-click timeout is journaled and private exception text is suppressed', async () => {
  const f = fixture();
  f.adapter.selectSeats = async () => { f.calls.push('select'); throw Error('https://secret.example/token'); };
  await assert.rejects(prepareBooking(f.adapter, config, f), {message: 'ADAPTER_OR_LOCAL_ERROR'});
  assert.equal(f.calls.filter(call => call === 'select').length, 1);
  assert.equal(f.journals.at(-1).stage, 'STOPPED_REVIEW_REQUIRED');
  assert.ok(!JSON.stringify(f.journals).includes('secret.example'));
});

test('a final journal failure never causes a second selection', async () => {
  const f = fixture();
  const journal = async receipt => {
    if (receipt.stage === 'SEATS_SELECTED_PAYMENT_PENDING') throw Error('disk failure');
    await f.journal(receipt);
  };
  await assert.rejects(prepareBooking(f.adapter, config, {...f, journal}), {code: 'ADAPTER_OR_LOCAL_ERROR'});
  assert.equal(f.calls.filter(call => call === 'select').length, 1);
  assert.equal(f.journals.at(-1).stage, 'STOPPED_REVIEW_REQUIRED');
});
