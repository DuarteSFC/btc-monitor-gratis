import {candles,price,indicators,atr,rsi,validatePrice} from "./worker.mjs";


// Preserve the existing API contract for hourly consumers.
export const FAST_VERSION="2.0.0";
export const FEATURE_VERSION="2.2.0";
const FRAMES=["5M","15M","1M","1H"];
const msFor=f=>({"1M":60000,"5M":300000,"15M":900000,"1H":3600000}[f]);
const iso=t=>new Date(t).toISOString();

// Rules are deliberately preliminary, not entries, and use only information
// available at each candle close. Levels use preceding 20 and six closed candles.
export function detectEvents(bars,frame,source,now,lookbackMs=7200000){
  const ms=msFor(frame), events=[];
  for(let i=Math.max(35,bars.length-Math.max(1,Math.ceil(lookbackMs/ms)));i<bars.length;i++){
    const z=bars[i], prev=bars.slice(i-20,i), history=bars.slice(0,i);
    const end=z.t+ms;
    if(end>now||now-end>lookbackMs)continue;
    const low=Math.min(...prev.map(b=>b.l)),high=Math.max(...prev.map(b=>b.h));
    const avg=prev.reduce((s,b)=>s+b.v,0)/20;
    const volume=avg>0?z.v/avg:null, a=atr(history);
    if(!(a>0&&volume!==null))continue;
    const body=z.c-z.o, range=z.h-z.l, recovery=range>0?(z.c-z.l)/range:0;
    const priorRsi=rsi(history.map(b=>b.c)), currentRsi=rsi([...history.map(b=>b.c),z.c]);
    const strength=volume>=(frame==="1H"?2:1.5)||Math.abs(body)>=1.5*a;
    const local=prev.slice(-6), localHigh=Math.max(...local.map(b=>b.h)), localLow=Math.min(...local.map(b=>b.l));
    let type=null,level=null;
    if(z.c<low&&body<0&&strength){type="support_loss";level=low;}
    else if(z.c>high&&body>0&&strength){type="breakout";level=high;}
    else if(z.l<low&&z.c>low&&recovery>=0.65&&body>0&&(volume>=1.2||body>=a)){
      type="sweep_recovery";level=low;
    }
    if(frame==="1H"){if(!type && strength && z.c>localHigh && body>0){type="breakout";level=localHigh;}if(!type && strength && z.c<localLow && body<0){type="support_loss";level=localLow;}if(type!=="breakout"&&type!=="support_loss")continue;}
    if(frame!=="1H" && !type && z.c>localHigh && body>0 && volume>=1.5 && body>=0.6*a){type="breakout";level=localHigh;}
    if(frame!=="1H" && !type && z.c<localLow && body<0 && volume>=1.5 && -body>=0.6*a){type="support_loss";level=localLow;}
    if(frame!=="1H" && !type && z.l<localLow && z.c>localLow && recovery>=0.65 && body>0 && volume>=1.2){type="sweep_recovery";level=localLow;}
    if(frame!=="1H" && !type && z.c>prev.at(-1).h&&body>=1.5*a&&volume>=1.2){type="recovery_impulse";level=prev.at(-1).h;}
    if(type)events.push({id:frame+":"+type+":"+end,frame,type,source,closedUtc:iso(end),scope:level===high||level===low?"20_candles" :"local",
      open:z.o,high:z.h,low:z.l,close:z.c,level,volumeVs20:volume,
      atrBefore:a,bodyVsAtr:Math.abs(body)/a,rsi14:currentRsi,rsiChange:currentRsi-priorRsi,
      classification:"preliminary_market_event_not_entry"});
  }
  return events;
}


// Closed minute bars only. ATR20 is an arithmetic mean of prior true ranges,
// never the current bar or a future candle. Preserve raw evidence separately.
export function scanEarly(bars,source,now,lookbackMs=7200000){
 const ms=60000, raw=[]; let tested1=0,tested3=0,invalid1=0,invalid3=0;
 const valid=(i,j)=>i>=0&&bars.slice(i,j+1).every((b,k)=>[b.t,b.o,b.h,b.l,b.c,b.v].every(Number.isFinite)&&b.l>0&&b.v>=0&&b.h>=Math.max(b.o,b.c)&&b.l<=Math.min(b.o,b.c)&&(k===0||b.t-bars[i+k-1].t===ms));
 const mean=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;
 const base=k=>({vol:mean(bars.slice(k-20,k).map(b=>b.v)),atr:mean(bars.slice(k-20,k).map((b,j)=>{const p=bars[k-21+j].c;return Math.max(b.h-b.l,Math.abs(b.h-p),Math.abs(b.l-p));}))});
 const add=(frame,i,k,level,volume,move,atr)=>{const z=bars[i],seg=bars.slice(k,i+1),end=z.t+ms;raw.push({id:frame+":recovery_impulse:"+end,frame,type:"recovery_impulse",scope:"early_acceleration",source,closedUtc:iso(end),open:seg[0].o,high:Math.max(...seg.map(b=>b.h)),low:Math.min(...seg.map(b=>b.l)),close:z.c,level,volumeVs20:volume,bodyVsAtr:move,atrBefore:atr,classification:"preliminary_market_event_not_entry"});};
 for(let i=0;i<bars.length;i++){
  const z=bars[i],end=z.t+ms;if(end>now||now-end>lookbackMs)continue;
  if(i>=21&&valid(i-21,i)){tested1++;const b=base(i),v=z.v/b.vol,m=(z.c-z.o)/b.atr;if(b.vol>0&&b.atr>0&&v>=4&&m>=.65&&z.h>z.l&&(z.c-z.l)/(z.h-z.l)>=2/3)add("1M",i,i,Math.max(...bars.slice(i-6,i).map(x=>x.h)),v,m,b.atr);}else invalid1++;
  const k=i-2;if(k>=21&&valid(k-21,i)){tested3++;const b=base(k),seg=bars.slice(k,i+1),v=mean(seg.map(x=>x.v))/b.vol,m=(z.c-seg[0].o)/b.atr,level=Math.max(...bars.slice(k-6,k).map(x=>x.h));if(b.vol>0&&b.atr>0&&v>=1.5&&m>=1.5&&seg.filter(x=>x.c>x.o).length>=2&&z.c>level)add("3M",i,k,level,v,m,b.atr);}else invalid3++;
 }
 const episodes=[];for(const e of raw){const p=episodes.at(-1);if(p&&Date.parse(e.closedUtc)-Date.parse(p.lastClosedUtc)<=ms){p.lastClosedUtc=e.closedUtc;p.evidenceIds.push(e.id);p.high=Math.max(p.high,e.high);p.low=Math.min(p.low,e.low);}else episodes.push({...e,lastClosedUtc:e.closedUtc,evidenceIds:[e.id]});}
 return {raw,episodes,coverage:{tested1,tested3,invalid1,invalid3,firstClosedUtc:bars.length?iso(bars[0].t+ms):null,lastClosedUtc:bars.length?iso(bars.at(-1).t+ms):null}};
}

export async function fastReport(now=Date.now(),request){
  const [usdt,usd,...frames]=await Promise.all([price("BTCUSDT",now,request),price("BTCUSD",now,request),...FRAMES.map(f=>candles(f,now,request))]);
  const done=Date.now(), clock=Math.abs(done-now)<900000?done:now;
  const fresh=p=>p.data&&validatePrice({price:p.data.price,time:Date.parse(p.data.tradeUtc)},clock).ok&&Date.parse(p.data.tradeUtc)<=clock;
  const discrepancy=usdt.data&&usd.data?Math.abs(usdt.data.price-usd.data.price)/usd.data.price*100:null;
  const pricesOk=Boolean(fresh(usdt)&&fresh(usd)&&discrepancy!==null&&discrepancy<=1);
  const timeframes={},events=[],coverage={};let early={raw:[],episodes:[],coverage:null};
  for(const d of frames){
    const last=d.data?.at(-1),ms=msFor(d.frame);
    // Stricter short-frame freshness: no incomplete candles or future close.
    const expected=Math.floor(now/ms)*ms;
    const valid=Boolean(last&&last.t+ms<=now&&last.t+ms>=expected-(now-expected<30000?ms:0));
    if(!valid){coverage[d.frame]=false;timeframes[d.frame]={status:"unavailable_or_stale",attempts:d.attempts};continue;}coverage[d.frame]=true;
    timeframes[d.frame]={source:d.source,plan:d.plan,numberClosed:d.data.length,...indicators(d.data,ms),
      recentClosed:d.data.slice(-Math.ceil(7200000/ms)).map(z=>({openUtc:iso(z.t),closeUtc:iso(z.t+ms),open:z.o,high:z.h,low:z.l,close:z.c,volume:z.v}))};
    if(d.frame!=="1M")events.push(...detectEvents(d.data,d.frame,d.source,now));
    if(d.frame==="1M"){early=scanEarly(d.data,d.source,now);events.push(...early.episodes);}
  }
  const complete=["5M","15M"].every(f=>Number.isFinite(timeframes[f]?.rsi14)&&Number.isFinite(timeframes[f]?.atr14));
  return {version:FAST_VERSION,featureVersion:FEATURE_VERSION,generatedUtc:iso(now),completedUtc:iso(done),status:{pricesFreshAndCoherent:pricesOk,shortIndicatorsComputed:complete,frameCoverage:coverage,earlyScanCoverage:early.coverage,eligibleForEntrySignal:false},
    experimentalPrealertsEnabled:false,prealerts:[],experimental:{classification:"research_only_not_entry",prealerts:[]},prices:{BTCUSD:usd,BTCUSDT:usdt,discrepancyPct:discrepancy},timeframes,
    earlyMarketEvents:pricesOk?early.raw:[],events:pricesOk?events.sort((a,b)=>Date.parse(a.closedUtc)-Date.parse(b.closedUtc)):[],
    notice:"Public market observations only; no broker connection, orders or entry validation."};
}
