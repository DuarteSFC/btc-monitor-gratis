import {fastReport} from "./fast_tactical.mjs";
import {sendAlert} from "./telegram_delivery.mjs";
import {readFile,writeFile,mkdir,rename} from "node:fs/promises";
const active=process.env.BTC_FAST_ALERTS==="true";
const file=".fast-state/state.json";
const token=process.env.TELEGRAM_BOT_TOKEN,chat=process.env.TELEGRAM_CHAT_ID;
const snapshot=await fastReport();
const now=Date.now();
const valid=snapshot.status.pricesFreshAndCoherent&&
  ["BTCUSD","BTCUSDT"].every(p=>{const age=now-Date.parse(snapshot.prices[p]?.data?.tradeUtc);return age>=0&&age<60000;});
if(!valid){console.error("Coverage failure: fresh coherent market quotes unavailable; no alerts.");process.exit(1);}
if(snapshot.status.frameCoverage&&Object.values(snapshot.status.frameCoverage).some(x=>!x))console.warn("Partial frame coverage: "+JSON.stringify(snapshot.status.frameCoverage)+"; valid independent events remain eligible.");
if(!active){console.log("Dry run: market valid; Telegram disabled; no messages sent.");process.exit(0);}
if(!token||!chat){console.error("Telegram credentials not configured; alert delivery unavailable.");process.exit(1);}
let state={sent:[],lastByType:{}};
try{const x=JSON.parse(await readFile(file,"utf8"));if(Array.isArray(x.sent))state=x;}catch{}
state.lastByType=state.lastByType&&typeof state.lastByType==="object"?state.lastByType:{};
const seen=new Set(state.sent.filter(x=>typeof x==="string").slice(-500));
const labels={support_loss:"Pérdida de soporte",breakout:"Ruptura alcista",sweep_recovery:"Barrido y recuperación",recovery_impulse:"Impulso de recuperación"};
const fmt=x=>Number(x).toLocaleString("es-ES",{maximumFractionDigits:2});
const localTime=x=>new Date(x).toLocaleString("es-ES",{timeZone:"Europe/Madrid",hour12:false});
const market=snapshot.prices.BTCUSDT.data.price;
const candidates=[]; // Deliberately hard-disabled, independent of environment flags.
const prealerts=[]; // Experimental events must never be delivered.
const selected=new Map();
for(const e of prealerts.sort((a,b)=>Date.parse(b.closedUtc)-Date.parse(a.closedUtc))){const key=e.pattern;const age=now-Date.parse(e.closedUtc);const prev=state.lastByType[key];if(age<0||age>300000||seen.has(e.id)||selected.has(key))continue;if(prev&&now-prev.time<300000&&Math.abs(e.level-prev.level)/market<.002)continue;selected.set(key,e);}
function telegramImportant(e){
  return (e.type==="support_loss"||e.type==="breakout")
    && (e.frame==="15M"||e.frame==="1H")
    && e.scope==="20_candles"
    && Number.isFinite(e.close) && Number.isFinite(e.level)
    && (e.type==="support_loss"?e.close<e.level:e.close>e.level);
}
const recent=[...snapshot.events,...candidates,...selected.values()].filter(e=>{
 const age=now-Date.parse(e.closedUtc);
 return telegramImportant(e)&&age>=0&&age<=(e.type==="candidate"?600000:e.type==="prealert"?300000:1200000)&&!seen.has(e.id);
}).sort((a,b)=>Date.parse(b.closedUtc)-Date.parse(a.closedUtc));
const header="BTC · Monitor táctico · Sin ejecución de órdenes";
const quote="BTC/USD "+fmt(snapshot.prices.BTCUSD.data.price)+" ("+snapshot.prices.BTCUSD.data.source+"; "+localTime(snapshot.prices.BTCUSD.data.tradeUtc)+")\nBTC/USDT "+fmt(market)+" ("+snapshot.prices.BTCUSDT.data.source+"; "+localTime(snapshot.prices.BTCUSDT.data.tradeUtc)+")";
function format(e){
 const time=localTime(e.closedUtc)+" · "+e.frame;
 if(e.type==="prealert")return "BTC · PREALERTA EXPERIMENTAL (no entrada)\n"+time+"\n"+({early_reversal:"Reversión temprana",sweep_recovery:"Barrido y recuperación",compression:"Compresión",continuation:"Continuación"}[e.pattern]??e.pattern)+"\nNivel de observación "+fmt(e.level)+" | invalidación estructural "+fmt(e.invalidation)+" | cierre "+fmt(e.close)+" | volumen "+fmt(e.volumeVs20)+"x\nFuente: "+e.source+"\nNo es una recomendación de compra. Vigilar confirmación del patrón; descartar si pierde la invalidación.";
 if(e.type==="candidate")return "🟢 BTC · Candidato LONG táctico (hipotético)\n"+time+"\nEntrada "+fmt(e.entry)+" | Stop "+fmt(e.stop)+" | Objetivo "+fmt(e.target)+"\nB/R neto estimado "+fmt(e.rr)+":1 (costes supuestos: 0,05% comisión + 0,02% deslizamiento por lado).\nAcción: validar costes, estructura y riesgo agregado; no perseguir.";
 const age=now-Date.parse(e.closedUtc);
 const title=e.type==="support_loss"?"🔴 BTC · Pérdida de soporte":e.scope==="early_acceleration"?"🟡 BTC · Aceleración compradora temprana":"🟡 BTC · Movimiento relevante";
 return title+"\n"+time+(age>1200000?" · RETROSPECTIVO":"")+"\n"+labels[e.type]+" · "+(e.scope==="local"?"nivel local":"estructura/impulso")+"\nNivel "+fmt(e.level)+" | cierre "+fmt(e.close)+" | volumen "+fmt(e.volumeVs20)+"x"+(e.scope==="early_acceleration"?" | avance "+fmt(e.bodyVsAtr)+" ATR | mínimo del episodio "+fmt(e.low)+" | máximo "+fmt(e.high):"")+"\nFuente: "+e.source+"\nAcción: "+(e.type==="support_loss"?"No abrir long sobre soporte perdido.":"Vigilar confirmación o retroceso; no entrar todavía.");
}
async function persist(){
 state.sent=[...seen].slice(-500);
 await mkdir(".fast-state",{recursive:true});await writeFile(file+".tmp",JSON.stringify(state));await rename(file+".tmp",file);
}
for(let i=0;i<recent.length;i+=6){
 const batch=recent.slice(i,i+6);
 const message=[header,...batch.map(format),quote].join("\n\n");
 if(message.length>4096)throw Error("Telegram message too long");
 const isFresh=()=>{const t=Date.now();return ["BTCUSD","BTCUSDT"].every(p=>{const age=t-Date.parse(snapshot.prices[p]?.data?.tradeUtc);return age>=0&&age<60000;})&&batch.every(e=>{const age=t-Date.parse(e.closedUtc);return age>=0&&age<=(e.type==="candidate"?600000:e.type==="prealert"?300000:1200000);});};
 const delivery=await sendAlert({token,chat,message,isFresh,log:info=>console.log("Telegram delivery diagnostic: "+JSON.stringify(info))});
 if(!delivery.ok){console.error("Telegram delivery incomplete: "+delivery.reason+"; pending eligible events will be reconsidered on the next regular run.");await persist();process.exit(1);}
 for(const e of batch){seen.add(e.id);if(e.type==="prealert")state.lastByType[e.pattern]={time:now,level:e.level};}
 await persist();
 console.log("Material market alert sent: "+batch.length+" distinct events.");
 console.log("Telegram API accepted public event IDs: "+JSON.stringify(batch.map(e=>e.id))+"; device receipt unknown.");
}
if(!recent.length){console.log("No new material event.");await persist();}
