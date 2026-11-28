// A user-started local seat wait. No notification service or background daemon.
export async function waitForSeats(attempt,{pause,isStopping=()=>false,onProgress=()=>{}}){
  while(!isStopping()){
    try{return await attempt();}
    catch(error){
      if(error?.code!=='NO_MATCHING_SEATS')throw error;
      onProgress({stage:'WAITING_FOR_SEATS'});
      if(isStopping())break;
      await pause();
    }
  }
  throw Object.assign(new Error('CGV_STOP_REQUESTED'),{code:'CGV_STOP_REQUESTED'});
}
