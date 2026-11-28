#!/usr/bin/env node
import {readFile, writeFile, mkdir, open, rename, unlink} from 'node:fs/promises';
import {appendFileSync} from 'node:fs';
import {dirname, resolve, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {FlowError, requireThat} from '../ticket29cm/http.mjs';
import {inspect, summary, makePlan, prepare, preflight, positive} from '../ticket29cm/flow.mjs';
import {recoveryFor} from '../ticket29cm/diagnostics.mjs';
import {capturedClient} from '../ticket29cm/session.mjs';

const HELP = `29CM HTTP client — Node 22+
  node scripts/ticket29cm.mjs inspect --curl <private-curl.txt> --item <id> --turn <id>
  node scripts/ticket29cm.mjs plan --curl <private-curl.txt> --config <selection.json>
  node scripts/ticket29cm.mjs preflight --curl <private-curl.txt> --config <selection.json>
  node scripts/ticket29cm.mjs prepare --curl <private-curl.txt> --config <selection.json> --execute
  Optional: --commerce-curl <commerce-origin-curl.txt>

inspect: read-only, prints availability and exact candidate seat IDs.
plan: read-only, validates selection and maximum total; no hold.
preflight: checks product mode, zones, selection, session expiry; no booking writes.
prepare: normal queue admission, bounded configured conflict recovery, one process ID; stops before payment.
Credentials are read from files, never executed as shell commands or printed.
Results and private recovery journal go in ignored runtime/. A previous prepare journal
blocks a new prepare until reviewed and archived manually. No payment endpoints exist.
`;
const argv = process.argv.slice(2);
const command = argv.shift();
const flags = {};
let diagnosticPath;
try {
  if (!command || ['help', '--help', '-h'].includes(command)) { console.log(HELP); process.exit(0); }
  requireThat(['inspect', 'plan', 'prepare', 'preflight'].includes(command), 'UNKNOWN_COMMAND');
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    requireThat(['--curl', '--commerce-curl', '--config', '--item', '--turn', '--execute'].includes(flag) && !(flag in flags), 'UNKNOWN_OR_DUPLICATE_FLAG');
    if (flag === '--execute') flags[flag] = true;
    else { requireThat(!!argv[i + 1] && !argv[i + 1].startsWith('--'), 'FLAG_VALUE_REQUIRED'); flags[flag] = argv[++i]; }
  }
  requireThat(flags['--curl'], 'CURL_FILE_REQUIRED');
  requireThat(command === 'prepare' || !flags['--execute'], 'EXECUTE_ONLY_WITH_PREPARE');
  const config = flags['--config'] ? JSON.parse(await readFile(flags['--config'], 'utf8')) : {itemId: Number(flags['--item']), turnSequence: Number(flags['--turn'])};
  requireThat(positive(config.itemId) && positive(config.turnSequence), 'ITEM_AND_ROUND_REQUIRED');
  const runtime = resolve(dirname(fileURLToPath(import.meta.url)), '../runtime');
  await mkdir(runtime, {recursive: true});
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  diagnosticPath = join(runtime, `diagnostics-${config.itemId}-${timestamp}.jsonl`);
  const log = entry => {
    appendFileSync(diagnosticPath, JSON.stringify({at: new Date().toISOString(), ...entry}) + '\n', {mode: 0o600});
    const {response, ...compact} = entry;
    console.error(JSON.stringify({...compact, ...(response?.schemaHash ? {schemaHash: response.schemaHash} : {})}));
  };
  const client = await capturedClient({curlFile: flags['--curl'], commerceCurlFile: flags['--commerce-curl'], runtime, includeCommerce: command === 'prepare', log});
  if (command === 'prepare') {
    requireThat(flags['--execute'] === true && flags['--config'], 'PREPARE_REQUIRES_CONFIG_AND_EXECUTE');
    const journalPath = join(runtime, `prepare-${config.itemId}-${config.turnSequence}.private.json`);
    const lockPath = join(runtime, 'prepare.lock');
    let lock;
    try { lock = await open(lockPath, 'wx', 0o600); } catch { throw new FlowError('PREVIOUS_PREPARE_LOCK_REVIEW_REQUIRED'); }
    try {
      // Preserve the original journal and block a repeat for its same performance.
      const legacy = await readFile(join(runtime, 'prepare-current.private.json'), 'utf8').then(JSON.parse).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
      requireThat(!legacy || Number(legacy.itemId) !== Number(config.itemId) || Number(legacy.turnSequence) !== Number(config.turnSequence), 'PREVIOUS_PREPARE_JOURNAL_REVIEW_REQUIRED');
      const previous = await readFile(journalPath, 'utf8').then(JSON.parse).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
      // Only an explicitly recorded stop before any possible hold can restart automatically.
      if (previous?.stage === 'STOPPED_BEFORE_HOLD') await rename(journalPath, `${journalPath}.${timestamp}.archived`);
      let seed;
      try { seed = await open(journalPath, 'wx', 0o600); } catch { throw new FlowError('PREVIOUS_PREPARE_JOURNAL_REVIEW_REQUIRED'); }
      await seed.writeFile(JSON.stringify({stage: 'STARTING', createdAt: new Date().toISOString(), paymentExecuted: false})); await seed.sync(); await seed.close();
      const journal = async data => {
        appendFileSync(join(runtime, `prepare-${config.itemId}-${timestamp}.events.private.jsonl`), JSON.stringify(data) + '\n', {mode: 0o600});
        const temp = `${journalPath}.tmp`;
        const fd = await open(temp, 'w', 0o600);
        try { await fd.writeFile(JSON.stringify(data, null, 2)); await fd.sync(); } finally { await fd.close(); }
        await rename(temp, journalPath);
      };
      let receipt;
      try { receipt = await prepare(client, config, {journal, onProgress: log}); }
      catch (error) {
        const last = JSON.parse(await readFile(journalPath, 'utf8'));
        if (last.stage === 'STARTING' || last.stage === 'CONFLICT_NO_SEATS_HELD') await journal({...last, stage: 'STOPPED_BEFORE_HOLD', errorCode: error.code ?? 'LOCAL_ERROR', recovery: recoveryFor(error.code ?? 'LOCAL_ERROR')});
        throw error;
      }
      console.log(JSON.stringify({stage: receipt.stage, paymentExecuted: false, journal: journalPath, paymentMethodsStatus: receipt.paymentMethodsStatus ?? 'AVAILABLE'}));
    } finally { await lock.close(); await unlink(lockPath); }
  } else {
    const snapshot = command === 'preflight' ? null : await inspect(client, config);
    let result = command === 'preflight' ? await preflight(client, config) : summary(snapshot);
    if (command === 'plan') {
      const plan = makePlan(snapshot, config, {enforceWindow: false});
      result = {capturedAt: snapshot.capturedAt, itemId: snapshot.itemId, turnSequence: snapshot.turnSequence,
        stage: 'DRY_RUN', placeId: snapshot.placeId, zonePlaceId: snapshot.zonePlaceId, zoneName: snapshot.zoneName,
        seatIds: plan.seats.map(x => x.seatUnitId), saleWindowOpen: plan.saleWindowOpen,
        subtotalKrw: plan.subtotalKrw, serviceFeesKrw: plan.serviceFeesKrw, totalKrw: plan.totalKrw,
        paymentExecuted: false, reservationExecuted: false};
    }
    const output = join(runtime, `${command}-${config.itemId}-${timestamp}.json`);
    await writeFile(output, JSON.stringify(result, null, 2), {mode: 0o600});
    console.log(JSON.stringify({...result, saved: output}, null, 2));
  }
} catch (error) {
  // Network/body/credential values never appear in error logs.
  const code = error instanceof FlowError ? error.code : 'LOCAL_INPUT_OR_IO_ERROR';
  console.error(JSON.stringify({stage: 'STOPPED', code, recovery: recoveryFor(code), diagnostics: diagnosticPath, paymentExecuted: false}));
  process.exitCode = 1;
}
