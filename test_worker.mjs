import assert from "node:assert/strict";
import {validatePrice,price,report,ema,rsi,macd,atr} from "./worker.mjs";
const now=Date.UTC(2026,10,22,17,30);
assert.equal(validatePrice({price:60000,time:now-1000},now).ok,true);
assert.equal(validatePrice({price:60000,time:now-90000},now).ok,false);
assert.equal(validatePrice({price:60000,time:now+15000},now).ok,false);
assert.equal(ema(Array(210).fill(100),20).at(-1),100);
assert.equal(rsi(Array.from({length:40},(_,i)=>i)),100);
assert.equal(rsi(Array.from({length:40},(_,i)=>-i)),0);
assert.ok(Number.isFinite(macd(Array.from({length:60},(_,i)=>i)).histogram));
function bars(frame){
  const ms={"1H":3600000,"4H":14400000,"1Dutc":86400000}[frame];
  const last=Math.floor((now-ms)/ms)*ms;
  return Array.from({length:300},(_,i)=>{
    const t=last-i*ms,v=61000-i*8;
    return [String(t),String(v-5),String(v+70),String(v-70),String(v),"4","0","0","1"];
  });
}
const mock=async url=>{
  if(url.includes("market/ticker?"))return {code:"0",data:[{instId:"BTC-USDT",last:"60997",ts:String(now-2000)}]};
  if(url.includes("BTC-USD/ticker"))return {price:"61000",time:new Date(now-2500).toISOString()};
  if(url.includes("market/candles?"))return {code:"0",data:bars(new URL(url).searchParams.get("bar"))};
  if(url.includes("funding-rate?"))return {code:"0",data:[{fundingRate:"0.00001",fundingTime:String(now+1200000)}]};
  if(url.includes("open-interest?"))return {code:"0",data:[{ts:String(now-3000),oi:"1000",oiCcy:"100",oiUsd:"6100000"}]};
  throw Error("Unexpected URL "+url);
};
const x=await report(now,mock);
assert.equal(x.status.pricesFreshAndCoherent,true);
assert.equal(x.status.technicalIndicatorsComputed,true);
assert.equal(x.status.eligibleForEntrySignal,false);
assert.ok(x.timeframes["1H"].rsi14>=0);
assert.ok(x.timeframes["4H"].atr14>0);
assert.ok(x.timeframes["1D"].ema200>0);
assert.equal(x.prices.BTCUSD.data.plan,"A");
assert.ok(x.derivatives.openInterest.usd>0);
const failover=await price("BTCUSDT",now,async url=>{
 if(url.includes("okx.com"))throw Error("temporary outage");
 if(url.includes("bitget.com"))return {data:[{symbol:"BTCUSDT",lastPr:"60999",ts:String(now-3000)}]};
 throw Error("offline");
});
assert.equal(failover.data.plan,"B");
const fail=await price("BTCUSD",now,async()=>{throw Error("offline")});
assert.equal(fail.data,null);
assert.equal(fail.attempts.length,3);
console.log("OK: price freshness, fallback A/B/C, complete 1H/4H/1D, RSI, MACD, EMA, ATR and trade gate disabled without QF.");
console.log("These are MOCK tests. Live API access is tested separately.");

// Exercise the actual /api/cycle and /api/report handlers with deterministic public fixtures.
const {GET:cycleGET}=await import("./api/cycle.mjs");
const {GET:reportGET}=await import("./api/report.mjs");
const {assertPublicContract}=await import("./contract_assertions.mjs");
const realNow=Date.now, realFetch=globalThis.fetch;
try{
  Date.now=()=>now;
  for(const scenario of ["full","missing_sopr","missing_price","missing_ohlcv","unknown_breakdown"]){
    globalThis.fetch=async input=>{
      const url=String(input); let j;
      if(url.includes("tftc"))j={latestSession:{date:"2026-11-20",netFlowUsd:1}};
      else if(url.includes("bitcoincreditstack")&&scenario!=="missing_sopr")
        j={date:"2026-11-21",computed_at:"2026-11-22T01:00Z",mvrv:1.13,realised_price_usd:53200,sopr:1.02};
      else if(url.includes("marketlight")){
        const byExchange={"binance-futures":{long:40,short:8},"bybit-perp":{long:10,short:3},
          "okx-swap":{long:5,short:2},"gate-futures":{long:37,short:1}};
        if(scenario==="unknown_breakdown")delete byExchange["gate-futures"];
        j={fromMs:now-86400000-10000,toMs:now-10000,bySymbol:[{symbol:"BTCUSDT",long:92,short:14,total:106,byExchange}]};
      } else if(scenario==="missing_price"&&url.includes("ticker"))return new Response(null,{status:503});
      else if(scenario==="missing_ohlcv"&&url.includes("market/candles?"))return new Response(null,{status:503});
      else try{j=await mock(url);}catch{return new Response(null,{status:503});}
      return Response.json(j);
    };
    for(const [name,get] of [["cycle",cycleGET],["report",reportGET]]){
      const response=await get(new Request("https://test.invalid/api/"+name));
      assert.equal(response.status,200);
      const body=await response.json();
      assert.equal(body.status.contextComplete,scenario!=="missing_sopr");
      assert.equal(body.status.pricesFreshAndCoherent,scenario!=="missing_price");
      assert.equal(body.status.technicalIndicatorsComputed,scenario!=="missing_ohlcv");
      assertPublicContract(body);
      const liq=body.context.liquidations.data;
      if(scenario==="unknown_breakdown")assert.equal(liq.exchangeIds,null);
      else {assert.ok(liq.exchangeIds.includes("gate-futures"));assert.match(liq.coverage,/Gate Futures/);}
      assert.equal(liq.totalUsd,106);
    }
  }
}finally{Date.now=realNow;globalThis.fetch=realFetch;}
console.log("PASS: public contract and liquidation breakdown at both HTTP entry points (five scenarios).");
