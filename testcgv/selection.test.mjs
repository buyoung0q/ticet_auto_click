import test from 'node:test';
import assert from 'node:assert/strict';
import {validateBookingConfig, eligibleShowtimes, chooseAdjacentSeats} from '../ticketcgv/selection.mjs';

const config = {movieTitle: '듄-파트 3', theaterName: '용산아이파크몰', format: 'IMAX', dates: [], startBefore: '18:00', quantity: 2, rows: ['G', 'H', 'I'], seatMin: 19, seatMax: 26, maxTotalKrw: null};
const show = (id, overrides = {}) => ({id, movieId: '30001790', movieTitle: '듄-파트 3', theaterName: '용산아이파크몰', format: 'IMAX LASER 2D', date: '2026-12-16', startTime: '13:10', availableSeats: 2, ...overrides});
const seat = (label, overrides = {}) => ({id: label, label, available: true, ...overrides});
const now = '2026-11-28T00:00:00Z';

test('prepare requires an explicit positive integer budget and validates every restriction', () => {
  assert.equal(validateBookingConfig(config).maxTotalKrw, null);
  assert.throws(() => validateBookingConfig(config, {forPrepare: true}), {code: 'PREPARE_BUDGET_REQUIRED'});
  assert.equal(validateBookingConfig({...config, maxTotalKrw: 60000}, {forPrepare: true}).maxTotalKrw, 60000);
  for (const patch of [{dates: ['2026-02-30']}, {startBefore: '24:00'}, {quantity: 0}, {rows: ['G', 'G']}, {seatMin: 26}, {maxTotalKrw: -1}, {movieTitle: ''}]) {
    assert.throws(() => validateBookingConfig({...config, ...patch}));
  }
});

test('showtime matching never substitutes movie, venue, or presentation format', () => {
  const candidates = [show('yes'), show('wrong-movie', {movieTitle: '듄-파트 2'}), show('wrong-site', {theaterName: '왕십리'}), show('wrong-format', {format: '4DX'}), show('marketing-name', {format: 'NOT IMAX'}), show('unknown-count', {availableSeats: null}), show('sold-out', {availableSeats: 0})];
  assert.deepEqual(eligibleShowtimes(candidates, config, {now}).map(item => item.id), ['yes']);
  assert.deepEqual(eligibleShowtimes([show('id-mismatch')], {...config, movieId: 'another'}, {now}), []);
});

test('18:00 is exclusive and extended cinema hours are not treated as morning', () => {
  const candidates = [show('late', {startTime: '18:00'}), show('last', {startTime: '17:59'}), show('overnight', {startTime: '25:30'}), show('bad-time', {startTime: '17:60'}), show('early', {startTime: '07:00'})];
  assert.deepEqual(eligibleShowtimes(candidates, config, {now}).map(item => item.id), ['early', 'last']);
});

test('Korean date/time rejects already-started shows and honors explicit dates', () => {
  const candidates = [show('past', {date: '2026-11-28', startTime: '08:59'}), show('now', {date: '2026-11-28', startTime: '09:00'}), show('future', {date: '2026-11-28', startTime: '09:01'}), show('next-day', {date: '2026-11-29', startTime: '07:00'})];
  assert.deepEqual(eligibleShowtimes(candidates, config, {now}).map(item => item.id), ['future', 'next-day']);
  assert.deepEqual(eligibleShowtimes(candidates, {...config, dates: ['2026-11-29']}, {now}).map(item => item.id), ['next-day']);
});

test('selection returns exactly two consecutive seats, respecting row priority and bounds', () => {
  const seats = [seat('G18'), seat('G19'), seat('G21'), seat('G25'), seat('G26'), seat('G27'), seat('H19'), seat('H20')];
  assert.deepEqual(chooseAdjacentSeats(seats, config).map(item => item.label), ['G25', 'G26']);
  assert.deepEqual(chooseAdjacentSeats([seat('G26'), seat('G27'), seat('H19'), seat('H20')], config).map(item => item.label), ['H19', 'H20']);
  assert.deepEqual(chooseAdjacentSeats([seat('G19'), seat('H20'), seat('I21')], config), []);
});

test('unknown, occupied, duplicate, and physically separated seats are never selected', () => {
  for (const seats of [
    [seat('G19', {available: undefined}), seat('G20')],
    [seat('G19', {available: false}), seat('G20')],
    [seat('G19'), seat('G19'), seat('G20')],
    [seat('G19', {aisleAfter: true}), seat('G20')],
    [seat('G19'), seat('G20', {aisleBefore: true})],
    [seat('G19', {block: 'left'}), seat('G20', {block: 'right'})],
    [seat('G19', {id: 'same'}), seat('G20', {id: 'same'})]
  ]) assert.deepEqual(chooseAdjacentSeats(seats, config), []);
});

test('known prices obey budget; prepare rejects unknown prices without inventing a cost', () => {
  const policy = {...config, maxTotalKrw: 50000};
  assert.equal(chooseAdjacentSeats([seat('G19'), seat('G20')], policy).length, 2);
  assert.deepEqual(chooseAdjacentSeats([seat('G19'), seat('G20')], policy, {requirePrices: true}), []);
  assert.deepEqual(chooseAdjacentSeats([seat('G19', {priceKrw: 26000}), seat('G20', {priceKrw: 26000})], policy), []);
  assert.equal(chooseAdjacentSeats([seat('G19', {priceKrw: 25000}), seat('G20', {priceKrw: 25000})], policy, {requirePrices: true}).length, 2);
});
