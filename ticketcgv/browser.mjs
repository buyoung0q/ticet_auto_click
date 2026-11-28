import {setTimeout as delay} from 'node:timers/promises';
import {selectors, calendarDates, koreaToday, readScheduleDom, normalizeSchedule, readSeatsDom} from './dom.mjs';

const BOOK = 'https://cgv.co.kr/cnm/movieBook/cinema';
const fail = code => {throw Object.assign(new Error(code),{code});};
// Exact routes observed in CGV's public booking page (current and legacy).
export function scheduleResponseDate(url) {
  try {
    const u=new URL(url);
    if(u.protocol!=='https:'||u.port||u.username||u.password)return null;
    const current=u.hostname==='api.cgv.co.kr'&&u.pathname==='/cnm/atkt/searchMovScnInfo';
    const legacy=u.hostname==='cgv.co.kr'&&u.pathname==='/api/v1/booking/searchMovScnInfo';
    const date=u.searchParams.get('scnYmd');
    return (current||legacy)&&/^\d{8}$/.test(date??'')?date:null;
  }catch{return null;}
}
export async function openBrowser({profile,headless=true,channel='chrome'}={}) {
  let chromium;
  try { ({chromium}=await import('playwright')); } catch { fail('CGV_DEPENDENCY_MISSING'); }
  const context=await chromium.launchPersistentContext(profile,{
    ...(channel==='chromium'?{}:{channel}),headless,locale:'ko-KR',timezoneId:'Asia/Seoul',
    viewport:{width:430,height:932},acceptDownloads:false,
  });
  const page=context.pages()[0]??await context.newPage();
  page.setDefaultTimeout(15000);
  return {context,page};
}

export class CgvBrowser {
  constructor(page,{theaterName='용산아이파크몰',scanDays=32,requestDelayMs=1500}={}) {
    this.page=page;this.theaterName=theaterName;
    if(!Number.isInteger(scanDays)||scanDays<1||scanDays>62||!Number.isInteger(requestDelayMs)||requestDelayMs<1000)fail('CGV_SCAN_CONFIG');
    this.scanDays=scanDays;this.requestDelayMs=requestDelayMs;this.currentShow=null;
    this.scheduleResponses=[];
    page.on('response',response=>{
      try {
        const date=scheduleResponseDate(response.url());
        if(date) {
          this.scheduleResponses.push({date,response});
          if(this.scheduleResponses.length>100)this.scheduleResponses.shift();
        }
      }catch{}
    });
  }
  async checkAccess() {
    const p=this.page;
    if(new URL(p.url()).hostname!=='cgv.co.kr')fail('CGV_UNEXPECTED_ORIGIN');
    const text=await p.locator('body').innerText();
    if(/이용이 제한|접근이 제한|비정상적으로|보안 확인|Verify you are human|Just a moment/i.test(text))fail('CGV_ACCESS_RESTRICTED');
    if(p.url().includes('/mem/login')||/자동입력 방지문자/.test(text))fail('CGV_LOGIN_REQUIRED');
    if(/회원 로그인이 필요한/.test(text))fail('CGV_LOGIN_REQUIRED');
  }
  async settleSchedule() {
    await this.checkAccess();
    await this.page.getByRole('heading',{name:'잠시만 기다려 주세요.',exact:true}).waitFor({state:'hidden',timeout:20000});
    for(const toggle of await this.page.locator(`${selectors.movies} button[aria-expanded="false"]`).all()) {
      if(await toggle.isVisible())await toggle.click();
    }
    let previous=null;
    for(let attempt=0;attempt<8;attempt++) {
      const records=await this.page.evaluate(readScheduleDom);
      const serialized=JSON.stringify(records);
      if(previous===serialized) return records;
      previous=serialized;await delay(500);
    }
    fail('CGV_SCHEDULE_UNSTABLE');
  }
  async openSchedule() {
    this.currentShow=null;
    this.scheduleResponses=[];
    await this.page.goto(BOOK,{waitUntil:'domcontentloaded'});
    await this.checkAccess();
    await this.page.getByRole('button',{name:this.theaterName,exact:true}).waitFor({state:'visible',timeout:25000});
    const theater=this.page.getByRole('button',{name:this.theaterName,exact:true});
    if(await theater.getAttribute('title')!=='선택됨')await theater.click();
    await this.page.locator(selectors.days).first().waitFor({state:'visible'});
    await delay(this.requestDelayMs);
    await this.settleSchedule();
    const buttons=await this.page.locator(selectors.days).evaluateAll(nodes=>nodes.map(el=>({text:el.innerText,disabled:el.disabled})));
    this.days=calendarDates(buttons);
    if(!this.days.length)fail('CGV_CALENDAR_EMPTY');
    return this.days;
  }
  async chooseDate(day) {
    const button=this.page.locator(selectors.days).nth(day.index);
    if(await button.isDisabled())fail('CGV_DATE_UNAVAILABLE');
    let received;
    if((await button.getAttribute('title'))!=='선택됨') {
      // Listen to the normal UI's read request; never replay private endpoints.
      const response=this.page.waitForResponse(r=>{
        return scheduleResponseDate(r.url())===day.date.replaceAll('-','');
      },{timeout:20000}).catch(()=>null);
      await button.click();
      received=await response;
    } else {
      // The initial already-selected date also requires a successful read.
      // An empty/loading/error DOM is never sufficient for a healthy baseline.
      received=this.scheduleResponses.filter(r=>r.date===day.date.replaceAll('-','')).at(-1)?.response;
    }
    if(!received||!received.ok())fail('CGV_SCHEDULE_RESPONSE_UNCONFIRMED');
    const body=await received.json().catch(()=>null);
    if(!body||String(body.statusCode)!=='0')fail('CGV_SCHEDULE_RESPONSE_SCHEMA');
    if((await button.getAttribute('title'))!=='선택됨')fail('CGV_DATE_SELECTION_MISMATCH');
    await delay(this.requestDelayMs);
    return normalizeSchedule(await this.settleSchedule(),{date:day.date,theaterName:this.theaterName});
  }
  async scan() {
    const days=await this.openSchedule();const showtimes=[];
    for(const day of days.slice(0,this.scanDays)) {
      if(day.disabled)continue;
      showtimes.push(...await this.chooseDate(day));
    }
    return {showtimes,complete:true,checkedAt:new Date().toISOString(),calendarStart:koreaToday(),calendarDays:Math.min(days.length,this.scanDays)};
  }
  async openShow(show) {
    if(this.currentShow?.id===show.id && this.page.url().includes('/selectVisitorCnt')){await this.verifyShow(show);return;}
    const days=await this.openSchedule();
    const day=days.find(d=>d.date===show.date&&!d.disabled);if(!day)fail('CGV_DATE_UNAVAILABLE');
    const current=(await this.chooseDate(day)).find(s=>s.id===show.id);
    if(!current||!current.bookable||current.availableSeats<2)fail('CGV_SHOW_UNAVAILABLE');
    const escaped=show.movieTitle.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const movie=this.page.locator(selectors.movies).filter({has:this.page.locator('h2').filter({hasText:new RegExp(`^${escaped}$`)})});
    const screen=movie.locator(selectors.screens).filter({hasText:show.auditoriumName}).filter({hasText:show.format});
    const time=screen.locator(selectors.times).filter({has:this.page.locator('[class*="screenInfo_start"]',{hasText:show.startTime})});
    if(await time.count()!==1)fail('CGV_SHOW_LOCATOR_AMBIGUOUS');
    await time.click();
    try {await this.page.waitForURL('**/cnm/selectVisitorCnt',{timeout:12000});}catch{await this.checkAccess();fail('CGV_SEAT_PAGE_UNAVAILABLE');}
    await this.checkAccess();
    await this.page.getByRole('heading',{name:'관람인원',exact:true}).waitFor({state:'visible'});
    await this.verifyShow(show);
    this.currentShow=show;
  }
  async verifyShow(show) {
    await this.checkAccess();
    const text=await this.page.locator('body').innerText();
    if(!text.includes(show.date.replaceAll('-','.'))||!text.includes(show.theaterName)||!text.includes(show.movieTitle)||!text.includes(show.format))fail('CGV_SHOW_SCOPE_MISMATCH');
    const selected=await this.page.locator('input:checked').evaluateAll(nodes=>nodes.map(el=>{
      const descriptions=(el.getAttribute('aria-describedby')??'').split(/\s+/).map(id=>document.getElementById(id)?.textContent??'').join(' ');
      return [el.getAttribute('aria-label'),el.title,descriptions,...[...(el.labels??[])].map(l=>l.innerText),el.parentElement?.innerText].join(' ').replace(/\s+/g,'');
    }));
    if(!selected.some(value=>value.includes(show.startTime)))fail('CGV_SELECTED_TIME_UNVERIFIED');
  }
  async seatModal(quantity) {
    const p=this.page;
    const existing=p.getByRole('button',{name:'선택완료',exact:true});
    if(await existing.count()&&await existing.isVisible())return;
    // CGV renders four adult and four youth count controls in that order.
    // Confirm the adult label and complete group before using its ordinal.
    await p.getByRole('heading',{name:'관람인원',exact:true}).waitFor({state:'visible'});
    const inputs=p.locator('input[type="checkbox"]');
    const adultLabel=await p.getByText('일반',{exact:true}).count();
    if(!adultLabel||await inputs.count()<8||quantity!==2)fail('CGV_PERSON_CONTROL_SCHEMA');
    for(let i=0;i<8;i++)if(i!==quantity-1&&await inputs.nth(i).isChecked())fail('CGV_EXISTING_PARTY_REVIEW_REQUIRED');
    const control=inputs.nth(quantity-1);
    await control.check();
    if(!await control.isChecked())fail('CGV_PERSON_COUNT_UNVERIFIED');
    await p.getByRole('button',{name:'선택',exact:true}).click();
    await p.getByRole('button',{name:'선택완료',exact:true}).waitFor({state:'visible'});
  }
  async inspectSeats(show,{quantity}) {
    await this.openShow(show);await this.seatModal(quantity);await this.verifyShow(show);
    const seats=await this.page.evaluate(readSeatsDom);
    if(seats.length<20)fail('CGV_SEAT_MAP_SCHEMA');
    return seats;
  }
  async selectSeats(show,seats,{quantity}) {
    if(this.currentShow?.id!==show.id)fail('CGV_SHOW_SCOPE_MISMATCH');
    await this.verifyShow(show);
    const fresh=await this.page.evaluate(readSeatsDom);
    for(const seat of seats)if(!fresh.some(s=>s.label===seat.label&&s.available))fail('CGV_SEAT_CHANGED');
    const done=this.page.getByRole('button',{name:'선택완료',exact:true});
    if(await done.isEnabled())fail('CGV_EXISTING_SELECTION_REVIEW_REQUIRED');
    for(const seat of seats) {
      // Some CGV layouts select the entire requested party after one click.
      if(await done.isEnabled())break;
      // Responsive CGV duplicates its map; select the visible exact control only.
      const all=this.page.getByRole('button',{name:seat.label,exact:true});
      const visible=[];for(const el of await all.all())if(await el.isVisible())visible.push(el);
      if(!visible.length)fail('CGV_SEAT_LOCATOR_MISSING');
      // Identical duplicate representations share state. Never click both.
      await visible[0].click();
      await delay(250);
    }
    if(!await done.isEnabled())fail('CGV_SEAT_SELECTION_INCOMPLETE');
    await done.click();
    await done.waitFor({state:'hidden'});
    const text=await this.page.locator('body').innerText();
    const selectedLabels=[...new Set(text.match(/\b[A-Z]\d{1,2}\b/g)??[])];
    const pay=this.page.getByRole('button',{name:/원\s*결제하기/});
    if(await pay.count()!==1)fail('CGV_PRICE_SCHEMA');
    const match=(await pay.innerText()).match(/([\d,]+)\s*원/);
    const totalKrw=match?Number(match[1].replaceAll(',','')):NaN;
    return {selectedLabels,totalKrw,paymentButtonVisible:await pay.isVisible()&&await pay.isEnabled(),quantity};
    // Intentionally never click 결제하기 or any payment provider control.
  }
}
