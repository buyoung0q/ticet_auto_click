#!/usr/bin/env node
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdir} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {createInterface} from 'node:readline/promises';
import {readJson,writeJson,withLock} from '../ticketcgv/storage.mjs';
import {openBrowser,CgvBrowser} from '../ticketcgv/browser.mjs';
import {planBooking,prepareBooking} from '../ticketcgv/prepare.mjs';
import {validateBookingConfig} from '../ticketcgv/selection.mjs';
import {waitForSeats} from '../ticketcgv/wait.mjs';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const fail=code=>{throw Object.assign(new Error(code),{code});};
const safeCode=e=>/^[A-Z][A-Z0-9_]{0,79}$/.test(e?.code??'')?e.code:'CGV_BROWSER_OR_LOCAL_ERROR';
const log=x=>console.log(JSON.stringify({at:new Date().toISOString(),...x}));
async function waitForUser(message){
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try{await rl.question(message+'\n완료 후 Enter: ');}finally{rl.close();}
}
export function parseArgs(args){
  const [command='help',...rest]=args;
  if(!['help','--help','-h','login','inspect','plan','prepare','wait','status'].includes(command))fail('CGV_COMMAND_INVALID');
  const flags={};
  for(let i=0;i<rest.length;i++){
    const key=rest[i];if(!['--config','--execute'].includes(key)||flags[key]!==undefined)fail('CGV_FLAG_INVALID');
    flags[key]=key==='--config'?rest[++i]:true;
    if(!flags[key]||String(flags[key]).startsWith('--'))fail('CGV_FLAG_VALUE_REQUIRED');
  }
  if(['prepare','wait'].includes(command)&&!flags['--execute'])fail('CGV_EXECUTE_REQUIRED');
  if(flags['--execute']&&!['prepare','wait'].includes(command))fail('CGV_EXECUTE_NOT_APPLICABLE');
  return {command,flags};
}
async function main(){
  const {command,flags}=parseArgs(process.argv.slice(2));
  if(['help','--help','-h'].includes(command)){
    console.log('Local CGV seat preparation — Node 22+\nCommands: login, inspect, plan, prepare --execute, wait --execute, status\nOptions: --config <json>\nAlways uses visible Chrome. Stops BEFORE payment. Login is manual.\nOpening alerts are maintained separately in ticket_notice.');return;
  }
  const runtime=resolve(ROOT,process.env.CGV_RUNTIME_DIR??'runtime/cgv');
  const config=await readJson(resolve(ROOT,flags['--config']??'examples/cgv-booking.json'));
  if(!config?.browser||!config.booking)fail('CGV_BOOKING_CONFIG_INVALID');
  validateBookingConfig(config.booking,{forPrepare:['prepare','wait'].includes(command)});
  const interval=config.browser.pollSeconds;
  if(!Number.isInteger(interval)||interval<60||interval>3600)fail('CGV_POLL_INTERVAL_INVALID');
  await mkdir(runtime,{recursive:true});const receiptPath=join(runtime,'prepare.private.json');
  if(command==='status'){log({prepare:await readJson(receiptPath,null),plan:await readJson(join(runtime,'plan.json'),null)});return;}
  const interactive=['login','plan','prepare','wait'].includes(command);
  if(interactive&&!process.stdin.isTTY)fail('CGV_INTERACTIVE_TERMINAL_REQUIRED');
  await withLock(join(runtime,'browser.lock'),async()=>{
    const {context,page}=await openBrowser({profile:join(runtime,'browser-profile'),headless:false,channel:process.env.CGV_BROWSER_CHANNEL??'chrome'});
    let stop=false;const abort=new AbortController();
    const shutdown=()=>{stop=true;abort.abort();};
    process.once('SIGINT',shutdown);process.once('SIGTERM',shutdown);
    try{
      const adapter=new CgvBrowser(page,config.browser);
      if(command==='login'){
        await page.goto('https://cgv.co.kr/mem/login',{waitUntil:'domcontentloaded'});
        await waitForUser('별도 Chrome에서 직접 로그인하세요.');await adapter.checkAccess();log({stage:'LOGIN_PAGE_LEFT'});return;
      }
      if(command==='inspect'){
        const snapshot=await adapter.scan();await writeJson(join(runtime,'latest-scan.json'),snapshot);log({stage:'SCAN_COMPLETE',shows:snapshot.showtimes.length});return;
      }
      if(command==='plan'){
        const result=await planBooking(adapter,config.booking);await writeJson(join(runtime,'plan.json'),result);log(result);await waitForUser('좌석 조회 결과를 확인하세요.');return;
      }
      const attempt=existingReceipt=>prepareBooking(adapter,config.booking,{
        existingReceipt,
        journal:receipt=>writeJson(receiptPath,receipt),
        onProgress:progress=>{if(stop&&progress.stage==='SELECTION_PENDING')fail('CGV_STOP_REQUESTED');log(progress);},
      });
      const checkedAttempt=async()=>{
        if(stop)fail('CGV_STOP_REQUESTED');
        // Recheck durable uncertainty before every attempt, including after restart.
        const receipt=await readJson(receiptPath,null);
        return attempt(receipt);
      };
      try{
        const result=command==='wait'?await waitForSeats(checkedAttempt,{
          isStopping:()=>stop,onProgress:log,
          pause:()=>delay(interval*1000,undefined,{signal:abort.signal}).catch(e=>{if(e.name!=='AbortError')throw e;}),
        }):await checkedAttempt();
        log(result);
      }finally{if(!stop)await waitForUser('좌석 선택 결과와 금액을 확인하세요. 결제는 직접 진행하세요. Enter를 누르면 브라우저가 닫힙니다.');}
    }finally{
      process.removeListener('SIGINT',shutdown);process.removeListener('SIGTERM',shutdown);await context.close();
    }
  });
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{log({stage:'STOPPED',code:safeCode(e),paymentExecuted:false});process.exitCode=1;});
