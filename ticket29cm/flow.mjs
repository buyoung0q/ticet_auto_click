import {TICKET, QUEUE, COMMERCE, requireThat, FlowError} from './http.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {recoveryFor} from './diagnostics.mjs';

const BASE = '/api/public/product/ticket';
const QUEUE_BASE = '/api2/munoqueue/api/queue';
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));
export function positive(value) { return Number.isSafeInteger(Number(value)) && Number(value) > 0; }
export function koreanTime(value) {
  if (typeof value !== 'string') return NaN;
  const normalized = value.replace(' ', 'T');
  return Date.parse(/[zZ]$|[+-]\d\d:\d\d$/.test(normalized) ? normalized : `${normalized}+09:00`);
}
export async function inspect(client, config) {
  const {itemId, turnSequence} = config;
  requireThat(positive(itemId) && positive(turnSequence), 'ITEM_AND_ROUND_REQUIRED');
  const productMasterCode = Number(await client.ticket(`${BASE}/item/code`, {itemId}));
  requireThat(positive(productMasterCode), 'PRODUCT_CODE_SCHEMA');
  const q = {productMasterCode};
  const [product, turns, member, overview] = await Promise.all([
    client.ticket(`${BASE}/info`, q), client.ticket(`${BASE}/turn/detail/seat/info`, q), client.ticket('/api/member/me'),
    client.ticket(`${BASE}/turn/seat/info`, q),
  ]);
  requireThat(Number(product?.productMasterCode) === productMasterCode, 'PRODUCT_MISMATCH');
  requireThat(Array.isArray(turns), 'ROUND_SCHEMA');
  const turn = turns.find(t => Number(t.turnSequence) === Number(turnSequence));
  requireThat(turn && Number(turn.productMasterCode) === productMasterCode && positive(turn.placeId), 'ROUND_MISMATCH');
  requireThat(Array.isArray(member) && member.length === 1 && positive(member[0].id), 'AUTHENTICATED_MEMBER_REQUIRED');
  const memberSequence = member[0].id;
  requireThat(overview && ['Y', 'N'].includes(overview.zoneSelectionUseYn), 'ZONE_SELECTION_SCHEMA');
  const zoneMode = overview.zoneSelectionUseYn === 'Y';
  const zonePlaceId = zoneMode ? Number(turn.placeId) : undefined;
  let zones = [], zoneCandidates;
  if (zoneMode) {
    const remains = await client.ticket('/api/order/unit/zones/remains', {productMasterCode, zonePlaceId, turnSequence});
    requireThat(remains && Number(remains.productMasterCode) === productMasterCode && Number(remains.zonePlaceId) === zonePlaceId && Number(remains.turnSequence) === Number(turnSequence), 'ZONE_SCOPE_MISMATCH');
    requireThat(Array.isArray(remains.zoneRemains), 'ZONE_REMAINS_SCHEMA');
    zones = remains.zoneRemains;
    requireThat(zones.every(z => positive(z.placeId) && Array.isArray(z.grades)) && new Set(zones.map(z => Number(z.placeId))).size === zones.length, 'ZONE_REMAINS_SCHEMA');
    requireThat(!config.seatIds?.length || positive(config.placeId), 'ZONE_REQUIRED_FOR_EXACT_SEATS');
    const preferred = config.placeId ? [Number(config.placeId)] : config.selection?.zoneIds;
    if (preferred) requireThat(Array.isArray(preferred) && preferred.length > 0 && preferred.every(id => positive(id) && zones.some(z => Number(z.placeId) === Number(id))), 'UNKNOWN_ZONE_SELECTION');
    const gradeCodes = config.selection?.gradeCodes ?? [];
    const quantity = Number(config.selection?.quantity ?? config.seatIds?.length ?? 1);
    zoneCandidates = zones.filter(z => (!preferred || preferred.map(Number).includes(Number(z.placeId)))
      && Number(z.remainCount) >= quantity && (!gradeCodes.length || z.grades.some(g => gradeCodes.includes(g.seatGradeCode) && Number(g.remainCount) >= quantity)));
    const gradeRank = z => gradeCodes.length ? Math.min(...z.grades.filter(g => gradeCodes.includes(g.seatGradeCode) && Number(g.remainCount) >= quantity).map(g => gradeCodes.indexOf(g.seatGradeCode))) : 0;
    zoneCandidates.sort((a, b) => gradeRank(a) - gradeRank(b) || (preferred ? preferred.map(Number).indexOf(Number(a.placeId)) - preferred.map(Number).indexOf(Number(b.placeId)) : 0));
    requireThat(zoneCandidates.length > 0, 'NO_ZONE_MATCHES_SELECTION');
  } else {
    requireThat(!config.placeId || Number(config.placeId) === Number(turn.placeId), 'PLACE_SELECTION_MISMATCH');
    zoneCandidates = [{placeId: Number(turn.placeId), name: product.placeName}];
  }
  const pricesQuery = {productMasterCode, turnSequence};
  const [prices, fees, grades, capacity] = await Promise.all([
    client.ticket('/api/order/assigns/prices', pricesQuery),
    client.ticket(`${BASE}/use/fee/info`, q),
    client.ticket('/api/order/unit/assigns/grades', q),
    client.ticket('/api/preempt/order/quantity/check', {...pricesQuery, memberSequence}),
  ]);
  requireThat(Array.isArray(prices) && Array.isArray(fees) && Array.isArray(grades), 'DETAIL_SCHEMA');
  requireThat(Array.isArray(turn.quantityList), 'PUBLIC_GRADE_LIST_REQUIRED');
  // Internal/reserved grades may have price records. Only publicly offered grades
  // with reported inventory may become selection candidates.
  const availableGrades = grades.filter(g => turn.quantityList.some(q => q.seatGradeCode === g.seatGradeCode && q.turnClassificationRemainingProductQuantity > 0));
  const maxZones = config.runtimeOptions?.maxZones ?? 3;
  requireThat(Number.isInteger(maxZones) && maxZones >= 1 && maxZones <= 10, 'ZONE_SCAN_LIMIT');
  let snapshot;
  for (const zone of zoneCandidates.slice(0, maxZones)) {
    const scope = {productMasterCode, turnSequence: Number(turnSequence), placeId: Number(zone.placeId)};
    const rawSeatMap = await client.ticket('/api/preempt/seat/info', scope);
    const seatMapAvailable = rawSeatMap !== null;
    const seatMap = rawSeatMap === null ? {...scope, seatAssignUnits: []} : rawSeatMap;
    requireThat(seatMap && Object.entries(scope).every(([k, v]) => Number(seatMap[k]) === v), 'SEAT_MAP_SCOPE_MISMATCH');
    requireThat(Array.isArray(seatMap.seatAssignUnits), 'DETAIL_SCHEMA');
    if (config._excludedSeatKeys?.length) seatMap.seatAssignUnits = seatMap.seatAssignUnits.filter(s => !config._excludedSeatKeys.includes(`${scope.placeId}:${s.seatUnitId}`));
    snapshot = {capturedAt: new Date().toISOString(), itemId: Number(itemId), ...scope, zonePlaceId, zoneName: zoneMode ? zone.name : undefined,
      zones, product, turn, memberSequence, seatMapAvailable, seatMap, prices, fees, grades: availableGrades, capacity, langs: []};
    if (zoneMode && config.selection && positive(config.maxTotalKrw)) {
      try { makePlan(snapshot, config, {enforceWindow: false}); }
      catch (error) {
        if (['SEAT_MAP_NOT_AVAILABLE', 'NO_SEATS_MATCH_PREFERENCES_AND_BUDGET', 'SEAT_UNAVAILABLE'].includes(error.code)) continue;
        throw error;
      }
    }
    break;
  }
  snapshot.langs = await client.ticket('/api/order/unit/places/langs', {placeId: snapshot.placeId});
  requireThat(Array.isArray(snapshot.langs), 'DETAIL_SCHEMA');
  return snapshot;
}
export function candidate(seat, grades, prices) {
  return seat.seatTypeCode === '1' && seat.seatSaleStatusCode === '0' && seat.seatPreemptStatusCode === '0'
    && seat.seatSalePossibleStatusCode === '0' && [null, undefined, '0'].includes(seat.seatHoldStatusCode)
    && !seat.seatHoldRoleSequence && grades.some(g => g.useYn !== 'N' && g.seatGradeCode === seat.seatGradeCode)
    && prices.some(p => p.seatGradeCode === seat.seatGradeCode && p.priceTypeCode === 'N');
}
export function summary(s) {
  return {capturedAt: s.capturedAt, itemId: s.itemId, productMasterCode: s.productMasterCode, turnSequence: s.turnSequence, placeId: s.placeId,
    zonePlaceId: s.zonePlaceId, zoneName: s.zoneName, zones: s.zones,
    authenticated: true, productName: s.product.productName, opensAt: s.product.productOnlineSaleStartDateTime,
    saleWindowOpen: koreanTime(s.product.serverTime) >= koreanTime(s.product.productOnlineSaleStartDateTime)
      && koreanTime(s.product.serverTime) <= koreanTime(s.product.productOnlineSaleEndDateTime),
    queueKey: s.product.netFunnelKey, round: pick(s.turn, ['turnDateTime', 'soldOutYn', 'quantityList']),
    seatMapAvailable: s.seatMapAvailable, seatRecords: s.seatMap.seatAssignUnits.length,
    candidateCount: s.seatMap.seatAssignUnits.filter(x => candidate(x, s.grades, s.prices)).length,
    note: 'Candidate status is a local filter, not a server guarantee of availability.',
    candidates: s.seatMap.seatAssignUnits.filter(x => candidate(x, s.grades, s.prices)).map(x => pick(x, ['seatUnitId', 'seatGradeCode', 'floor', 'blockId', 'seatrow', 'num', 'pos1', 'pos2'])),
    prices: s.prices.filter(x => s.turn.quantityList.some(q => q.seatGradeCode === x.seatGradeCode)).map(x => pick(x, ['seatGradeCode', 'seatGradeName', 'productSalePrice', 'priceTypeCode', 'productTurnPriceSequence'])),
    fees: s.fees, requestsAreReadOnly: true};
}
function resolveSeats(s, config, serviceFeesFor) {
  if (Array.isArray(config.seatIds) && config.seatIds.length) {
    requireThat(!config.selection, 'CHOOSE_EXACT_IDS_OR_PREFERENCES'); return config.seatIds;
  }
  const selection = config.selection;
  requireThat(selection && positive(selection.quantity) && Array.isArray(selection.gradeCodes) && selection.gradeCodes.length > 0, 'SEAT_SELECTION_REQUIRED');
  requireThat(['same-row-consecutive', 'any'].includes(selection.arrangement), 'SEAT_ARRANGEMENT_REQUIRED');
  requireThat(selection.gradeCodes.every(x => typeof x === 'string') && new Set(selection.gradeCodes).size === selection.gradeCodes.length, 'GRADE_PREFERENCES_INVALID');
  requireThat(!selection.preferredRows || Array.isArray(selection.preferredRows) && selection.preferredRows.every(x => typeof x === 'string'), 'ROW_PREFERENCES_INVALID');
  const quantity = Number(selection.quantity);
  const rows = selection.preferredRows ?? [];
  for (const gradeCode of selection.gradeCodes) {
    const prices = s.prices.filter(x => x.seatGradeCode === gradeCode && x.priceTypeCode === 'N');
    if (prices.length !== 1 || !Number.isSafeInteger(prices[0].productSalePrice) || prices[0].productSalePrice < 0) continue;
    if (prices[0].productSalePrice * quantity + serviceFeesFor(quantity) > Number(config.maxTotalKrw)) continue;
    const seats = s.seatMap.seatAssignUnits.filter(x => x.seatGradeCode === gradeCode && candidate(x, s.grades, s.prices));
    const rowRank = row => rows.includes(row) ? rows.indexOf(row) : rows.length;
    seats.sort((a, b) => rowRank(a.seatrow) - rowRank(b.seatrow) || [a.floor, a.blockId, a.seatrow].join('|').localeCompare([b.floor, b.blockId, b.seatrow].join('|'), 'en', {numeric: true}) || Number(a.num) - Number(b.num) || a.seatUnitId.localeCompare(b.seatUnitId));
    if (selection.arrangement === 'any' && seats.length >= quantity) return seats.slice(0, quantity).map(x => x.seatUnitId);
    // Same row and consecutive seat numbers; aisles/physical geometry are not inferred.
    for (let start = 0; start <= seats.length - quantity; start++) {
      const group = seats.slice(start, start + quantity); const first = group[0];
      if (group.every((x, i) => x.floor === first.floor && x.blockId === first.blockId && x.seatrow === first.seatrow
        && /^\d+$/.test(x.num) && Number(x.num) === Number(first.num) + i)) return group.map(x => x.seatUnitId);
    }
  }
  throw new FlowError('NO_SEATS_MATCH_PREFERENCES_AND_BUDGET');
}
export function makePlan(s, config, {enforceWindow = true} = {}) {
  const p = s.product;
  requireThat(Number(config.itemId) === s.itemId && Number(config.turnSequence) === s.turnSequence, 'CONFIG_SCOPE_MISMATCH');
  requireThat(p.productCompositionCode === '1' && p.salePatternCode === '2' && p.autoSeatUseYn === 'N', 'ONLY_DESIGNATED_SEATS_SUPPORTED');
  requireThat(p.priceUnitCode === 'KRW' && ['1', '2'].includes(p.ticketReceiveCode), 'DELIVERY_OR_CURRENCY_UNSUPPORTED');
  requireThat(p.saleStatusCode === '1', 'PRODUCT_NOT_SELLABLE');
  const now = koreanTime(p.serverTime), open = koreanTime(p.productOnlineSaleStartDateTime), end = koreanTime(p.productOnlineSaleEndDateTime);
  requireThat(Number.isFinite(now) && Number.isFinite(open) && Number.isFinite(end), 'SALE_TIME_SCHEMA');
  if (enforceWindow) requireThat(now >= open && now <= end, 'SALE_WINDOW_CLOSED');
  requireThat(s.seatMapAvailable, 'SEAT_MAP_NOT_AVAILABLE');
  requireThat(s.turn.soldOutYn === 'N', 'ROUND_SOLD_OUT');
  requireThat(positive(config.maxTotalKrw), 'MAX_TOTAL_REQUIRED');
  const feesFor = count => {
    let sum = 0;
    for (const fee of s.fees) {
      requireThat(fee.fixedRateYn === 'N' && Number.isSafeInteger(fee.useFee) && fee.useFee >= 0, 'UNSUPPORTED_FEE_SCHEMA');
      sum += fee.useFee * (fee.applyTypeCode === '1' ? count : 1);
    }
    return sum;
  };
  const seatIds = resolveSeats(s, config, feesFor);
  requireThat(new Set(seatIds).size === seatIds.length, 'EXACT_UNIQUE_SEAT_IDS_REQUIRED');
  const count = seatIds.length;
  requireThat(count <= Number(p.orderPerPurchaseQuantity) && count <= Number(s.turn.orderPerPurchaseQuantity), 'QUANTITY_LIMIT');
  requireThat(s.capacity?.useYn === 'Y' && positive(s.capacity.userPreemptQuantity) && count <= Number(s.capacity.userPreemptQuantity), 'MEMBER_QUANTITY_LIMIT');
  const seats = seatIds.map(id => {
    requireThat(typeof id === 'string', 'SEAT_ID_TYPE');
    const matches = s.seatMap.seatAssignUnits.filter(x => x.seatUnitId === id);
    requireThat(matches.length === 1 && candidate(matches[0], s.grades, s.prices), 'SEAT_UNAVAILABLE'); return matches[0];
  });
  const prices = seats.map(seat => {
    const options = s.prices.filter(x => x.seatGradeCode === seat.seatGradeCode && x.priceTypeCode === 'N');
    requireThat(options.length === 1 && Number.isSafeInteger(options[0].productSalePrice) && options[0].productSalePrice >= 0, 'NORMAL_PRICE_AMBIGUOUS');
    return options[0];
  });
  const subtotal = prices.reduce((sum, p) => sum + p.productSalePrice, 0);
  // Unknown percentage fees are deliberately stopped, rather than guessed.
  const serviceFees = feesFor(count);
  requireThat(Number(p.deliveryFee) === 0, 'NONZERO_DELIVERY_FEE_UNSUPPORTED');
  const totalKrw = subtotal + serviceFees;
  requireThat(Number.isSafeInteger(totalKrw) && totalKrw <= Number(config.maxTotalKrw), 'MAX_TOTAL_EXCEEDED');
  const payload = seats.map(seat => ({...pick(seat, ['blockId', 'floor', 'seatrow', 'num', 'seatGradeCode', 'pos1', 'pos2', 'seatUnitId']),
    productMasterCode: s.productMasterCode, turnSequence: s.turnSequence, placeId: s.placeId, preemptMemberSequence: s.memberSequence}));
  return {seats, prices, payload, subtotalKrw: subtotal, serviceFeesKrw: serviceFees, totalKrw, saleWindowOpen: now >= open && now <= end};
}

export async function preflight(client, config) {
  const s = await inspect(client, config);
  let selection;
  try {
    const plan = makePlan(s, config, {enforceWindow: false});
    selection = {valid: true, quantity: plan.seats.length, totalKrw: plan.totalKrw, seatIds: plan.seats.map(x => x.seatUnitId)};
  } catch (error) { selection = {valid: false, errorCode: error.code ?? 'LOCAL_ERROR', recovery: recoveryFor(error.code ?? 'LOCAL_ERROR')}; }
  const now = koreanTime(s.product.serverTime), opens = koreanTime(s.product.productOnlineSaleStartDateTime), closes = koreanTime(s.product.productOnlineSaleEndDateTime);
  const saleWindowOpen = Number.isFinite(now) && now >= opens && now <= closes;
  let credentialExpiresAt = null;
  try {
    const bearer = client.sessions.get(TICKET)?.authorization?.split(' ')[1];
    const payload = JSON.parse(Buffer.from(bearer.split('.')[1], 'base64url').toString());
    if (Number.isFinite(payload.exp)) credentialExpiresAt = new Date(payload.exp * 1000).toISOString();
  } catch { /* Opaque tokens have no locally inspectable expiry. */ }
  return {checkedAt: s.capturedAt, itemId: s.itemId, productMasterCode: s.productMasterCode, turnSequence: s.turnSequence,
    productName: s.product.productName, opensAt: s.product.productOnlineSaleStartDateTime, serverTime: s.product.serverTime,
    saleWindowOpen, bookingMode: s.zonePlaceId ? 'ZONE_THEN_DESIGNATED_SEAT' : 'DESIGNATED_SEAT',
    zonePlaceId: s.zonePlaceId, selectedPlaceId: s.placeId, selectedZoneName: s.zoneName, zoneCount: s.zones.length,
    seatMapAvailable: s.seatMapAvailable, seatRecordCount: s.seatMap.seatAssignUnits.length,
    deliveryMode: s.product.ticketReceiveCode === '1' ? 'MOBILE' : s.product.ticketReceiveCode === '2' ? 'VENUE_PICKUP' : 'UNSUPPORTED',
    queueKey: s.product.netFunnelKey, selection, credentialExpiresAt,
    credentialExpiryIsTokenClaimOnly: true, willNeedTokenRefreshBeforeOpening: credentialExpiresAt ? Date.parse(credentialExpiresAt) <= opens : 'UNKNOWN',
    normalAuthRefreshAvailable: client.canRefresh(),
    apiReadyNow: saleWindowOpen && selection.valid, browserHandoffVerified: false,
    bookingWritesPerformed: false, paymentExecuted: false,
    note: 'Preflight verifies current reads and local payload construction, not future admission, a successful hold, or browser checkout rendering.'};
}

async function waitUntilReady(client, config, {onProgress, sleep, clock}) {
  const waitMs = config.runtimeOptions?.openWaitMs ?? 0;
  requireThat(Number.isInteger(waitMs) && waitMs >= 0 && waitMs <= 3600000, 'OPEN_WAIT_LIMIT');
  const deadline = clock() + waitMs;
  for (;;) {
    const snapshot = await inspect(client, config);
    try { makePlan(snapshot, config); return snapshot; }
    catch (error) {
      const beforeOpen = koreanTime(snapshot.product.serverTime) < koreanTime(snapshot.product.productOnlineSaleStartDateTime);
      const canWait = error.code === 'SEAT_MAP_NOT_AVAILABLE' || error.code === 'SALE_WINDOW_CLOSED' && beforeOpen;
      if (!canWait || clock() >= deadline) throw error;
      const interval = beforeOpen ? Math.min(30000, Math.max(1000, koreanTime(snapshot.product.productOnlineSaleStartDateTime) - koreanTime(snapshot.product.serverTime))) : 1000;
      const remaining = deadline - clock();
      if (interval > remaining) throw error;
      onProgress({stage: beforeOpen ? 'WAITING_FOR_OPEN' : 'WAITING_FOR_SEAT_DATA', waitMs: interval, remainingBudgetMs: remaining});
      await sleep(interval);
    }
  }
}

export async function enterQueue(client, event, {maxWaitMs = 600000, sleep = delay, clock = Date.now, onProgress = () => {}} = {}) {
  requireThat(/^eventKey_\d+$/.test(event), 'QUEUE_KEY_UNSUPPORTED');
  requireThat(Number.isFinite(maxWaitMs) && maxWaitMs > 0 && maxWaitMs <= 3600000, 'QUEUE_WAIT_LIMIT');
  const deadline = clock() + maxWaitMs;
  let state = await client.request(QUEUE, `${QUEUE_BASE}/${event}/enter`, {method: 'POST', body: {}});
  let queueToken = state.queueToken;
  for (;;) {
    requireThat(clock() < deadline, 'QUEUE_TIMEOUT');
    onProgress({stage: 'QUEUE', status: state.status, position: state.position ?? null});
    if (state.activeToken && (state.status === 'ACTIVE' || state.tokenType === 'ACTIVE')) {
      requireThat(Date.parse(state.expiresAt) > clock(), 'QUEUE_TOKEN_EXPIRED');
      const verified = await client.request(QUEUE, `${QUEUE_BASE}/verify`, {query: {eventId: event}, bearer: state.activeToken});
      requireThat(verified.valid === true, 'QUEUE_NOT_VERIFIED');
      const token = {queueToken: queueToken ?? '', activeToken: state.activeToken, expiresAt: state.expiresAt, entryMode: state.entryMode ?? 'AUTO'};
      client.setQueueCookie(event, token); return token;
    }
    queueToken = state.queueToken ?? queueToken;
    requireThat(typeof queueToken === 'string' && queueToken.length > 0, 'QUEUE_TOKEN_MISSING');
    if (state.status === 'ADMITTED' && state.canEnter !== false) {
      state = await client.request(QUEUE, `${QUEUE_BASE}/${event}/complete`, {method: 'POST', body: {queueToken}});
      requireThat(!!state.activeToken, 'QUEUE_COMPLETION_FAILED');
      state = {...state, status: 'ACTIVE'}; continue;
    }
    requireThat(state.status === 'WAITING', 'QUEUE_STATE_UNSUPPORTED');
    requireThat(Number.isFinite(state.pollingIntervalMs) && state.pollingIntervalMs >= 0, 'QUEUE_INTERVAL_SCHEMA');
    const interval = Math.max(1000, state.pollingIntervalMs);
    requireThat(clock() + interval < deadline, 'QUEUE_TIMEOUT');
    await sleep(interval);
    state = await client.request(QUEUE, `${QUEUE_BASE}/${event}/position`, {query: {queueToken}});
  }
}

export function checkoutData(s, plan, hold, orderId) {
  const fields = ['partnerCode', 'productName', 'placeName', 'salePatternCode', 'priceUnitCode', 'pgCode', 'orderPerPurchaseQuantity',
    'deliveryFee', 'bundleDeliveryPossibleYn', 'ticketPatternCode', 'ticketReceiveCode', 'audienceUseYn', 'refundPossibleYn',
    'autoSeatUseYn', 'orderQuantityLimitTypeCode', 'cancelServiceChargeList', 'cancelPossibleDday', 'cancelPossibleTime', 'saleStatusCode',
    'productOnlineSaleDeadlinePatternCode', 'productOnlineSaleDeadlinePatternDday', 'productOnlineSaleDeadlinePatternTime',
    'productOnlineSaleEndDateTime', 'minorityPurchasePossibleYn', 'cancelServiceChargeYn', 'productCharacterCode'];
  const ticketReqData = {...pick(s.product, fields), itemId: s.itemId, productMasterCode: s.productMasterCode, turnSequence: s.turnSequence,
    placeId: s.placeId, ...pick(s.turn, ['turnDate', 'turnDateTime', 'turnTime', 'cancelPossibleDateTime']), preemptMemberSequence: s.memberSequence,
    ...(s.zonePlaceId ? {zonePlaceId: s.zonePlaceId, placeName: s.zoneName} : {})};
  const labels = Object.fromEntries(s.langs.map(l => [l.varNm, l.contents]));
  const tickets = plan.seats.map((seat, index) => ({...plan.payload[index], seatRow: seat.seatrow, seatTypeCode: seat.seatTypeCode,
    blockName: seat.blockName ?? '', floorAlias: labels.floor ?? '', floorUseYn: s.turn.floorUseYn ?? 'N',
    blockAlias: labels.block ?? '', blockNameUseYn: s.turn.blockNameUseYn ?? 'N', seatRowAlias: labels.seatrow ?? '', seatRowUseYn: s.turn.seatrowUseYn ?? 'N',
    numAlias: labels.num ?? '', numUseYn: s.turn.numUseYn ?? 'N', pos1Alias: labels.pos1 ?? '', pos1UseYn: s.turn.pos1UseYn ?? 'N',
    pos2Alias: labels.pos2 ?? '', pos2UseYn: s.turn.pos2UseYn ?? 'N'}));
  const orderReqData = {orderId, productAmount: 0, priceUnitCode: s.product.priceUnitCode, ticketReceiveCode: s.product.ticketReceiveCode,
    pgCode: s.product.pgCode, ticketInformation: [{ticketSummary: {
      productName: s.product.productName, ticketName: s.turn.productName, salePatternCode: s.turn.salePatternCode,
      productMasterCode: s.productMasterCode, placeId: s.placeId, turnSequence: s.turnSequence, placeName: labels.plc_nm ?? s.product.placeName,
      ticketTurnDatePlace: `${s.turn.turnDate ?? ''} | ${labels.plc_nm ?? s.product.placeName}`, seatGradeName: plan.seats.map((seat, i) => `[${plan.prices[i].seatGradeName}] ${seat.floor} ${seat.seatrow} ${seat.num}`).join('<br>'),
      deliveryFee: s.product.deliveryFee, purchaseQuantity: plan.seats.length, turnDate: s.turn.turnDateTime?.replaceAll('-', '.'),
      preemptStartDatetime: '', preemptEndDatetime: '', orderQuantityLimitTypeCode: s.turn.orderQuantityLimitTypeCode,
      orderPerPurchaseQuantity: s.product.orderPerPurchaseQuantity, audienceUseYn: s.product.audienceUseYn, partnerCode: s.product.partnerCode,
    }, ticket: tickets}]};
  return {ticketReqData, orderReqData, processEndTime: hold.processEndTime, netFunnelKey: s.product.netFunnelKey};
}

export async function prepare(client, config, {journal, onProgress = () => {}, queueOptions = {}, sleep = delay, clock = Date.now} = {}) {
  requireThat(typeof journal === 'function', 'DURABLE_JOURNAL_REQUIRED');
  requireThat(positive(config.maxTotalKrw), 'MAX_TOTAL_REQUIRED');
  requireThat(config.seatIds?.length > 0 || config.selection && positive(config.selection.quantity) && config.selection.gradeCodes?.length > 0, 'SEAT_SELECTION_REQUIRED');
  // Validate exact seats, sale window and price before joining a queue or reserving anything.
  const holdAttempts = config.runtimeOptions?.holdAttempts ?? 1;
  requireThat(Number.isInteger(holdAttempts) && holdAttempts >= 1 && holdAttempts <= 3, 'HOLD_ATTEMPT_LIMIT');
  requireThat(holdAttempts === 1 || !!config.selection, 'PREFERENCES_REQUIRED_FOR_RESELECTION');
  let activeConfig = {...config};
  let snapshot = await waitUntilReady(client, activeConfig, {onProgress, sleep, clock});
  const queueKey = snapshot.product.netFunnelKey;
  const memberSequence = snapshot.memberSequence;
  const token = await enterQueue(client, queueKey, {...queueOptions, onProgress});
  for (let attempt = 1; attempt <= holdAttempts; attempt++) {
    snapshot = await inspect(client, activeConfig); const plan = makePlan(snapshot, activeConfig);
    requireThat(snapshot.product.netFunnelKey === queueKey, 'QUEUE_CONFIG_CHANGED');
    requireThat(snapshot.memberSequence === memberSequence, 'SESSION_ACCOUNT_CHANGED');
    requireThat(Date.parse(token.expiresAt) > Date.now(), 'QUEUE_TOKEN_EXPIRED');
    // Catalog/session's validation is authoritative when it explicitly rejects the flow.
    const validation = await client.request(TICKET, `${BASE}/validation`, {query: {productMasterCode: snapshot.productMasterCode, turnSequence: snapshot.turnSequence}});
    requireThat(validation.data !== false, 'PRODUCT_VALIDATION_FAILED');
    // This is a read-only payment-method lookup, not creation of a payment session.
    requireThat(client.sessions.has(COMMERCE), 'COMMERCE_SESSION_REQUIRED');
    requireThat(positive(snapshot.product.frontBrandId), 'BRAND_ID_REQUIRED');
    const methods = await client.request(COMMERCE, '/api/v2/ticket/payment-methods', {method: 'POST', body: {
      orderAmount: plan.totalKrw, itemList: [{itemId: snapshot.itemId, itemAmount: plan.subtotalKrw, partnerBrandId: Number(snapshot.product.frontBrandId)}], userDeviceType: 'PC_WEB',
    }});
    requireThat(Array.isArray(methods.data?.payMethodInfoList) && methods.data.payMethodInfoList.length > 0, 'PAYMENT_METHOD_SCHEMA');
    const receipt = {version: 1, stage: 'HOLD_PENDING', createdAt: new Date().toISOString(), itemId: snapshot.itemId,
      turnSequence: snapshot.turnSequence, seatIds: plan.seats.map(x => x.seatUnitId), totalKrw: plan.totalKrw, payload: plan.payload,
      queue: {eventId: queueKey, ...token}, holdAttempt: attempt, paymentExecuted: false};
    await journal(receipt);
    try {
      onProgress({stage: 'HOLD_PENDING'});
      const hold = (await client.request(TICKET, '/api/preempt/unit', {method: 'POST', body: plan.payload})).data;
      receipt.hold = hold;
      const definiteEmptyConflict = hold?.seatPreemptUnitResult === false && hold.seatPreemptUnitCount === 0
        && Array.isArray(hold.preemptFailSeatUnitIds) && hold.preemptFailSeatUnitIds.length > 0
        && hold.preemptFailSeatUnitIds.every(id => receipt.seatIds.includes(id));
      if (definiteEmptyConflict && attempt < holdAttempts) {
        receipt.stage = 'CONFLICT_NO_SEATS_HELD'; await journal(receipt);
        activeConfig = {...activeConfig, _excludedSeatKeys: [...(activeConfig._excludedSeatKeys ?? []), ...hold.preemptFailSeatUnitIds.map(id => `${snapshot.placeId}:${id}`)]};
        onProgress({stage: 'RESELECT_AFTER_CONFIRMED_CONFLICT', nextAttempt: attempt + 1});
        await sleep(1000); continue;
      }
      requireThat(hold?.seatPreemptUnitResult === true, 'HOLD_REJECTED');
      requireThat(hold.seatPreemptUnitCount === plan.seats.length, 'HOLD_COUNT_MISMATCH');
      receipt.stage = 'HELD'; receipt.hold = hold; await journal(receipt);
      requireThat(typeof hold.processEndTime === 'string' && Number.isFinite(koreanTime(hold.processEndTime)), 'HOLD_TIMESTAMP_MISSING');
      receipt.stage = 'PROCESS_ID_PENDING'; await journal(receipt);
      const orderId = (await client.request(TICKET, '/api/orders/process/id', {method: 'POST'})).data;
      requireThat(typeof orderId === 'string' && /^[\w-]{1,200}$/.test(orderId), 'ORDER_ID_SCHEMA');
      receipt.orderId = orderId;
      receipt.storage = checkoutData(snapshot, plan, hold, orderId);
      receipt.checkoutUrl = `${TICKET}/checkout/${encodeURIComponent(orderId)}`;
      receipt.pricing = {subtotalKrw: plan.subtotalKrw, serviceFeesKrw: plan.serviceFeesKrw, totalKrw: plan.totalKrw, prices: plan.prices};
      receipt.paymentMethodCount = methods.data.payMethodInfoList.length;
      receipt.paymentMethodsStatus = 'AVAILABLE';
      receipt.stage = 'CHECKOUT_DATA_READY';
      receipt.note = 'Order process ID and local checkout data prepared. No payment session or payment approval created. Browser URL alone is insufficient; storage is required. Hold may expire.';
      await journal(receipt);
      onProgress({stage: receipt.stage, quantity: plan.seats.length, totalKrw: plan.totalKrw}); return receipt;
    } catch (error) {
      receipt.failedAtStage = receipt.stage; receipt.stage = 'STOPPED_REVIEW_REQUIRED';
      receipt.errorCode = error instanceof FlowError ? error.code : 'LOCAL_ERROR';
      receipt.recovery = recoveryFor(receipt.errorCode);
      if (['HOLD_PENDING', 'HELD'].includes(receipt.failedAtStage)) {
        try {
          const current = await client.ticket('/api/preempt/seat/info', {productMasterCode: snapshot.productMasterCode, turnSequence: snapshot.turnSequence, placeId: snapshot.placeId});
          receipt.reconciliation = {ownershipVerified: false, seats: (current?.seatAssignUnits ?? []).filter(s => receipt.seatIds.includes(s.seatUnitId)).map(s => pick(s, ['seatUnitId', 'seatPreemptStatusCode', 'seatSaleStatusCode']))};
        } catch (checkError) { receipt.reconciliation = {errorCode: checkError.code ?? 'LOCAL_ERROR', ownershipVerified: false}; }
      }
      // Do not repeat or automatically undo a possibly completed hold.
      await journal(receipt); throw error;
    }
  }
}
