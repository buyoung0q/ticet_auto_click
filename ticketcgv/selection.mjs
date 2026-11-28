// Pure selection policy: no network calls, account access, or booking mutations.
function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function requireThat(condition, code) {
  if (!condition) fail(code);
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function minutes(value, extended = false) {
  if (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value)) return null;
  const [hour, minute] = value.split(':').map(Number);
  if (minute > 59 || hour > (extended ? 47 : 23)) return null;
  return hour * 60 + minute;
}

const cleanTitle = value => value.normalize('NFKC').replace(/\s+/g, ' ').trim();
const isText = value => typeof value === 'string' && value.trim().length > 0;

/** Validate the booking policy. A positive explicit budget is mandatory for prepare. */
export function validateBookingConfig(config, {forPrepare = false} = {}) {
  requireThat(config && typeof config === 'object' && !Array.isArray(config), 'BOOKING_CONFIG_REQUIRED');
  requireThat(isText(config.movieTitle) || isText(config.movieId), 'MOVIE_ID_OR_TITLE_REQUIRED');
  requireThat(config.movieTitle === undefined || isText(config.movieTitle), 'MOVIE_TITLE_INVALID');
  requireThat(config.movieId === undefined || isText(config.movieId), 'MOVIE_ID_INVALID');
  requireThat(isText(config.theaterName), 'THEATER_NAME_REQUIRED');
  requireThat(config.format === 'IMAX', 'IMAX_FORMAT_REQUIRED');
  requireThat(Array.isArray(config.dates) && config.dates.every(validDate), 'BOOKING_DATES_INVALID');
  requireThat(minutes(config.startBefore) !== null, 'START_BEFORE_INVALID');
  requireThat(Number.isInteger(config.quantity) && config.quantity >= 1 && config.quantity <= 4, 'QUANTITY_INVALID');
  requireThat(Array.isArray(config.rows) && config.rows.length > 0 && config.rows.every(row => typeof row === 'string' && /^[A-Z]+$/.test(row)) && new Set(config.rows).size === config.rows.length, 'ROWS_INVALID');
  requireThat(Number.isInteger(config.seatMin) && Number.isInteger(config.seatMax) && config.seatMin >= 1 && config.seatMax >= config.seatMin && config.seatMax - config.seatMin + 1 >= config.quantity, 'SEAT_RANGE_INVALID');
  requireThat(config.maxTotalKrw === null || config.maxTotalKrw === undefined || (Number.isSafeInteger(config.maxTotalKrw) && config.maxTotalKrw > 0), 'MAX_TOTAL_KRW_INVALID');
  if (forPrepare) requireThat(Number.isSafeInteger(config.maxTotalKrw) && config.maxTotalKrw > 0, 'PREPARE_BUDGET_REQUIRED');
  return {...config, dates: [...new Set(config.dates)].sort(), rows: [...config.rows], movieTitle: config.movieTitle === undefined ? undefined : cleanTitle(config.movieTitle), theaterName: config.theaterName.trim()};
}

/** Filter to an exact movie/theater match and sort earliest first, using Korean time. */
export function eligibleShowtimes(showtimes, config, {now = new Date()} = {}) {
  const policy = validateBookingConfig(config);
  requireThat(Array.isArray(showtimes), 'SHOWTIMES_INVALID');
  const nowMs = new Date(now).getTime();
  requireThat(Number.isFinite(nowMs), 'CURRENT_TIME_INVALID');
  const cutoff = minutes(policy.startBefore);
  return showtimes.filter(show => {
    if (!show || typeof show !== 'object') return false;
    if (show.theaterName !== policy.theaterName || !isText(show.format) || !/^IMAX(?:\s|$)/i.test(show.format)) return false;
    if (policy.movieId !== undefined && String(show.movieId) !== policy.movieId) return false;
    if (policy.movieTitle !== undefined && (!isText(show.movieTitle) || cleanTitle(show.movieTitle) !== policy.movieTitle)) return false;
    if (!validDate(show.date) || (policy.dates.length && !policy.dates.includes(show.date))) return false;
    const start = minutes(show.startTime, true);
    if (start === null || start >= cutoff) return false;
    if (!Number.isInteger(show.availableSeats) || show.availableSeats < policy.quantity) return false;
    const startMs = new Date(`${show.date}T00:00:00+09:00`).getTime() + start * 60_000;
    return startMs > nowMs;
  }).sort((a, b) => a.date.localeCompare(b.date) || minutes(a.startTime, true) - minutes(b.startTime, true) || String(a.id).localeCompare(String(b.id)));
}

/**
 * Return a same-row consecutive-number group, or []. Never select unknown availability.
 * Row order is preference, then lower seat numbers. A known section/block or explicit
 * aisle boundary prevents adjacency. Labels alone describe numbering, not physical gaps.
 * requirePrices rejects unpriced groups; all-known prices always obey maxTotalKrw.
 */
export function chooseAdjacentSeats(seats, config, {requirePrices = false} = {}) {
  const policy = validateBookingConfig(config, {forPrepare: requirePrices});
  requireThat(Array.isArray(seats), 'SEATS_INVALID');
  const byLabel = new Map();
  const conflictingLabels = new Set();
  for (const seat of seats) {
    if (!seat || !isText(seat.id) || !isText(seat.label)) continue;
    const match = /^([A-Z]+)([1-9]\d*)$/.exec(seat.label);
    if (!match || !policy.rows.includes(match[1])) continue;
    const number = Number(match[2]);
    if (number < policy.seatMin || number > policy.seatMax) continue;
    // Duplicate labels are ambiguous even if one copy appears available.
    if (byLabel.has(seat.label)) conflictingLabels.add(seat.label);
    else byLabel.set(seat.label, seat);
  }
  for (const row of policy.rows) {
    for (let start = policy.seatMin; start + policy.quantity - 1 <= policy.seatMax; start++) {
      const labels = Array.from({length: policy.quantity}, (_, index) => `${row}${start + index}`);
      const group = labels.map(label => byLabel.get(label));
      if (labels.some(label => conflictingLabels.has(label)) || group.some(seat => !seat || seat.available !== true)) continue;
      if (new Set(group.map(seat => seat.id)).size !== group.length) continue;
      let valid = true;
      for (let index = 1; index < group.length; index++) {
        const left = group[index - 1], right = group[index];
        if (left.aisleAfter === true || right.aisleBefore === true) valid = false;
        for (const key of ['section', 'block']) {
          if ((left[key] !== undefined || right[key] !== undefined) && left[key] !== right[key]) valid = false;
        }
      }
      if (!valid) continue;
      const allPriced = group.every(seat => Number.isSafeInteger(seat.priceKrw) && seat.priceKrw > 0);
      if (group.some(seat => seat.priceKrw !== undefined && seat.priceKrw !== null && (!Number.isSafeInteger(seat.priceKrw) || seat.priceKrw <= 0))) continue;
      if (requirePrices && !allPriced) continue;
      if (allPriced && policy.maxTotalKrw != null && group.reduce((total, seat) => total + seat.priceKrw, 0) > policy.maxTotalKrw) continue;
      return group;
    }
  }
  return [];
}
