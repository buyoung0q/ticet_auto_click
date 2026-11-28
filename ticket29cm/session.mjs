import {readFile, writeFile, rename, mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {Client, parseCurl, loadCurl, commerceSession, COMMERCE, TICKET, requireThat} from './http.mjs';

export async function capturedClient({curlFile, commerceCurlFile, runtime, includeCommerce = false, ...options}) {
  const capture = await readFile(curlFile, 'utf8');
  const key = createHash('sha256').update(capture).digest('hex').slice(0, 24);
  await mkdir(runtime, {recursive: true});
  const cache = join(runtime, `session-${key}.private.json`);
  let saved;
  try { saved = JSON.parse(await readFile(cache, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (saved) requireThat(Array.isArray(saved.sessions) && saved.sessions.every(s => [TICKET, COMMERCE].includes(s.origin)), 'SESSION_CACHE_SCHEMA');
  const sessions = saved?.sessions ?? [parseCurl(capture)];
  if (commerceCurlFile) {
    const commerce = await loadCurl(commerceCurlFile, COMMERCE);
    const previous = sessions.findIndex(s => s.origin === COMMERCE);
    if (previous >= 0) sessions.splice(previous, 1);
    sessions.push(commerce);
  } else if (includeCommerce && !sessions.some(s => s.origin === COMMERCE)) sessions.push(commerceSession(sessions.find(s => s.origin === TICKET)));
  return new Client({...options, sessions, authCookies: saved?.authCookies,
    onSessionChange: async data => {
      await writeFile(`${cache}.tmp`, JSON.stringify(data), {mode: 0o600});
      await rename(`${cache}.tmp`, cache);
    }});
}
