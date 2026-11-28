import {TICKET, QUEUE, COMMERCE} from '../ticket29cm/http.mjs';

// Synthetic IDs/identity. Field names and nullability match the supplied capture.
export function fixture() {
  const product = {productMasterCode: 1292, productName: 'Fixture concert', productCompositionCode: '1', salePatternCode: '2', autoSeatUseYn: 'N',
    priceUnitCode: 'KRW', ticketReceiveCode: '2', saleStatusCode: '1', orderPerPurchaseQuantity: 4, deliveryFee: 0, frontBrandId: 88,
    netFunnelKey: 'eventKey_4244274', serverTime: new Date().toISOString(), productOnlineSaleStartDateTime: '2020-01-01 00:00:00', productOnlineSaleEndDateTime: '2099-01-01 00:00:00'};
  const scope = {productMasterCode: 1292, turnSequence: 12467, placeId: 363};
  const seats = [1, 2, 3].map(n => ({seatUnitId: `fixture-seat-${n}`, seatGradeCode: n === 3 ? '002' : '001',
    blockId: 'fixture-block', floor: '1', seatrow: 'A', num: String(n), pos1: '', pos2: '', seatTypeCode: '1',
    seatSaleStatusCode: '0', seatSalePossibleStatusCode: '0', seatPreemptStatusCode: '0', seatHoldStatusCode: null}));
  const routes = new Map([
    ['/api/public/product/ticket/item/code', 1292],
    ['/api/public/product/ticket/info', product],
    ['/api/public/product/ticket/turn/seat/info', {zoneSelectionUseYn: 'N'}],
    ['/api/public/product/ticket/turn/detail/seat/info', [{...scope, soldOutYn: 'N', orderPerPurchaseQuantity: 4, salePatternCode: '2', turnDateTime: '2099-01-02T18:00:00', quantityList: [{seatGradeCode: '001', turnClassificationRemainingProductQuantity: 2}]}]],
    ['/api/member/me', [{id: 42}]],
    ['/api/preempt/seat/info', {...scope, seatAssignUnits: seats}],
    ['/api/order/assigns/prices', [{seatGradeCode: '001', seatGradeName: 'Normal', priceTypeCode: 'N', productSalePrice: 77000, productTurnPriceSequence: 100}]],
    ['/api/public/product/ticket/use/fee/info', []],
    ['/api/order/unit/assigns/grades', [{seatGradeCode: '001', useYn: null}, {seatGradeCode: '002', useYn: null}]],
    ['/api/preempt/order/quantity/check', {useYn: 'Y', userPreemptQuantity: 4, userPurchaseQuantity: 0}],
    ['/api/order/unit/places/langs', [{varNm: 'floor', contents: '층'}, {varNm: 'plc_nm', contents: 'Fixture hall'}]],
    ['/api/public/product/ticket/validation', null],
    ['/api/preempt/unit', {seatPreemptUnitResult: true, seatPreemptUnitCount: 2, processEndTime: new Date().toISOString()}],
    ['/api/orders/process/id', 'fixture-process-id'],
  ]);
  const calls = []; const responses = new Map();
  const active = () => ({status: 'ACTIVE', tokenType: 'ACTIVE', activeToken: 'fixture-active-token', expiresAt: new Date(Date.now() + 3600000).toISOString()});
  const fetchImpl = async (input, options) => {
    const url = new URL(input); calls.push({url, ...options});
    if (responses.has(url.pathname)) {
      const override = responses.get(url.pathname);
      return typeof override === 'function' ? override(url, options) : override.clone();
    }
    let body;
    if (url.origin === TICKET) {
      if (!routes.has(url.pathname)) throw Error('Unexpected test route');
      body = url.pathname === '/api/member/me' ? {result: 'SUCCESS', data: routes.get(url.pathname)} : {resultCode: '200', data: routes.get(url.pathname)};
    } else if (url.origin === QUEUE) {
      body = url.pathname.endsWith('/verify') ? {valid: true} : active();
    } else if (url.origin === COMMERCE) body = {result: 'SUCCESS', data: {payMethodInfoList: [{code: 'fixture-card'}]}};
    else throw Error('Unexpected test origin');
    return Response.json(body);
  };
  const config = {itemId: 4244274, turnSequence: 12467, seatIds: ['fixture-seat-1', 'fixture-seat-2'], maxTotalKrw: 154000};
  const sessions = [{origin: TICKET, headers: {authorization: 'Bearer fixture-auth', cookie: 'fixture_cookie=secret'}}, {origin: COMMERCE, headers: {authorization: 'Bearer fixture-auth'}}];
  return {config, routes, responses, calls, active, fetchImpl, sessions};
}
