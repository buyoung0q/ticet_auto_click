import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parseArgs} from '../scripts/ticketcgv.mjs';
const script=fileURLToPath(new URL('../scripts/ticketcgv.mjs',import.meta.url));
test('local CLI loads independently and documents payment boundary',()=>{
  const result=spawnSync(process.execPath,[script,'--help'],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/BEFORE/);
});
test('local CLI has no Discord service commands and requires deliberate seat execution',()=>{
  for(const args of [['watch'],['notify-test'],['prepare'],['wait'],['inspect','--execute']])assert.throws(()=>parseArgs(args));
  assert.equal(parseArgs(['wait','--execute']).command,'wait');
  assert.equal(parseArgs(['prepare','--execute']).flags['--execute'],true);
});
