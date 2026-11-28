import test from 'node:test';
import assert from 'node:assert/strict';
import {waitForSeats} from '../ticketcgv/wait.mjs';
test('local wait retries only no-match and returns after one successful preparation',async()=>{
  let attempts=0,pauses=0;
  const result=await waitForSeats(async()=>{if(++attempts===1)throw Object.assign(Error(),{code:'NO_MATCHING_SEATS'});return 'selected';},{pause:async()=>{pauses++;}});
  assert.equal(result,'selected');assert.equal(attempts,2);assert.equal(pauses,1);
});
test('uncertain selection or access errors never trigger another attempt',async()=>{
  for(const code of ['CGV_ACCESS_RESTRICTED','PREVIOUS_SELECTION_REVIEW_REQUIRED','SELECTED_LABELS_MISMATCH']){
    let calls=0;
    await assert.rejects(waitForSeats(async()=>{calls++;throw Object.assign(Error(),{code});},{pause:async()=>assert.fail('must not retry')}),{code});
    assert.equal(calls,1);
  }
});
test('stopping a seat wait prevents the next preparation',async()=>{
  let stop=false,calls=0;
  await assert.rejects(waitForSeats(async()=>{calls++;throw Object.assign(Error(),{code:'NO_MATCHING_SEATS'});},{pause:async()=>{stop=true;},isStopping:()=>stop}),{code:'CGV_STOP_REQUESTED'});
  assert.equal(calls,1);
});
