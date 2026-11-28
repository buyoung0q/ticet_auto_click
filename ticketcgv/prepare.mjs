import {validateBookingConfig, eligibleShowtimes, chooseAdjacentSeats} from './selection.mjs';

function error(code) {
  return Object.assign(new Error(code), {code});
}

function requireThat(condition, code) {
  if (!condition) throw error(code);
}

// Adapter failures may contain URLs, tokens, or arbitrary server messages.
function codeOf(cause) {
  return typeof cause?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(cause.code) ? cause.code : 'ADAPTER_OR_LOCAL_ERROR';
}

/** Scan/inspect only. No selectSeats invocation or commitment is made. */
export async function planBooking(adapter, config) {
  const policy = validateBookingConfig(config);
  const result = await adapter.scan();
  requireThat(result?.complete === true && Array.isArray(result.showtimes), 'SCAN_INCOMPLETE');
  for (const showtime of eligibleShowtimes(result.showtimes, policy)) {
    const seats = chooseAdjacentSeats(await adapter.inspectSeats(showtime, {quantity: policy.quantity}), policy);
    if (!seats.length) continue;
    const priced = seats.every(seat => Number.isSafeInteger(seat.priceKrw) && seat.priceKrw > 0);
    return {stage: 'PLAN_READY', showtime, seats, quantity: policy.quantity,
      estimatedTotalKrw: priced ? seats.reduce((sum, seat) => sum + seat.priceKrw, 0) : null,
      paymentExecuted: false};
  }
  return {stage: 'NO_MATCH', quantity: policy.quantity, paymentExecuted: false};
}

/**
 * Select one matching group and stop on the UI before payment. This does not
 * establish a server-side hold or order. The caller must lock execution and
 * persist the journal atomically. Never pass an adapter that clicks payment.
 */
export async function prepareBooking(adapter, config, {journal, existingReceipt = null, onProgress = () => {}} = {}) {
  const policy = validateBookingConfig(config, {forPrepare: true});
  requireThat(typeof journal === 'function', 'JOURNAL_REQUIRED');
  requireThat(!existingReceipt || existingReceipt.stage === 'STOPPED_BEFORE_SELECTION', 'PREVIOUS_SELECTION_REVIEW_REQUIRED');
  let receipt = {version: 1, stage: 'STARTING', createdAt: new Date().toISOString(), paymentExecuted: false};
  let selectionMayHaveOccurred = false;
  try {
    const plan = await planBooking(adapter, policy);
    requireThat(plan.stage === 'PLAN_READY', 'NO_MATCHING_SEATS');
    const expectedLabels = plan.seats.map(seat => seat.label);
    receipt = {...receipt, stage: 'SELECTION_PENDING', showtime: plan.showtime,
      requestedLabels: expectedLabels, quantity: policy.quantity, maxTotalKrw: policy.maxTotalKrw};
    // If this durable write fails, no seat click is permitted.
    await journal(receipt);
    onProgress({stage: receipt.stage});
    selectionMayHaveOccurred = true;
    const selected = await adapter.selectSeats(plan.showtime, plan.seats, {quantity: policy.quantity});
    requireThat(Array.isArray(selected?.selectedLabels) && selected.selectedLabels.length === expectedLabels.length &&
      new Set(selected.selectedLabels).size === expectedLabels.length &&
      expectedLabels.every(label => selected.selectedLabels.includes(label)), 'SELECTED_LABELS_MISMATCH');
    requireThat(Number.isSafeInteger(selected.totalKrw) && selected.totalKrw > 0, 'SELECTED_TOTAL_UNKNOWN');
    requireThat(selected.totalKrw <= policy.maxTotalKrw, 'SELECTED_TOTAL_EXCEEDS_BUDGET');
    requireThat(selected.paymentButtonVisible === true, 'PAYMENT_PENDING_UI_NOT_VERIFIED');
    receipt = {...receipt, stage: 'SEATS_SELECTED_PAYMENT_PENDING', selectedLabels: [...selected.selectedLabels],
      totalKrw: selected.totalKrw, paymentButtonVisible: true, serverHoldVerified: false,
      note: 'UI selection only. No payment clicked; server hold and order are not verified.'};
    await journal(receipt);
    onProgress({stage: receipt.stage, quantity: receipt.quantity, totalKrw: receipt.totalKrw});
    return receipt;
  } catch (cause) {
    const code = codeOf(cause);
    receipt = {...receipt, failedAtStage: receipt.stage,
      stage: selectionMayHaveOccurred ? 'STOPPED_REVIEW_REQUIRED' : 'STOPPED_BEFORE_SELECTION', errorCode: code};
    try { await journal(receipt); }
    catch { throw error(selectionMayHaveOccurred ? 'JOURNAL_FAILED_REVIEW_REQUIRED' : 'JOURNAL_FAILED_BEFORE_SELECTION'); }
    throw error(code);
  }
}
