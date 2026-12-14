import assert from "node:assert/strict";

export function assertPublicContract(body) {
  const {status,context,additionalContext}=body;
  const missing=Object.entries(context.coverage).filter(([,ok])=>!ok).map(([field])=>field);
  assert.equal(status.contextComplete,missing.length===0);
  assert.equal(status.publicContextComplete,status.contextComplete);
  assert.deepEqual(status.publicContextMissing,missing);
  assert.equal(status.quantfuryConnected,false);
  assert.equal(additionalContext.quantfury,"private_unconnected_requires_fresh_user_snapshot");
  assert.equal(status.eligibleForEntrySignal,false);
  assert.equal(status.reason,!status.pricesFreshAndCoherent?"no_fresh_prices":
    !status.technicalIndicatorsComputed?"missing_valid_ohlcv":
    missing.length?"public_context_incomplete":"public_context_complete");

  const data=context.liquidations.data;
  if(!data)return;
  if(data.exchangeIds===null){
    assert.equal(data.exchangeLabels,null);
    assert.equal(data.coverage,"Reported BTCUSDT liquidations; exchange coverage unverified (not all-market)");
    return;
  }
  assert.ok(Array.isArray(data.exchangeIds)&&data.exchangeIds.length);
  assert.deepEqual(data.exchangeIds,Object.keys(data.exchangeBreakdown).sort());
  assert.equal(data.exchangeLabels.length,data.exchangeIds.length);
  assert.ok(data.exchangeLabels.every(label=>typeof label==="string"&&label.trim()));
  assert.equal(data.coverage,"Reported BTCUSDT liquidations: "+data.exchangeLabels.join(" / ")+" (not all-market)");
  for(const key of ["long","short"]){
    const sum=Object.values(data.exchangeBreakdown).reduce((a,v)=>a+Number(v[key]),0);
    const total=data[key+"Usd"];
    assert.ok(Math.abs(total-sum)<=Math.max(1,total*0.000001),key+" breakdown does not reconcile");
  }
}
