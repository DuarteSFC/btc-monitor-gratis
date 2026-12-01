"""MA01: weekly divergence and sentiment screens; research only."""
import argparse,hashlib,json
from pathlib import Path
from urllib.request import Request,urlopen
import numpy as np
import pandas as pd
from event_adaptive import merged
from market_frame import segments,bars,rsi,atr
from hourly_futures import make_outcomes,FEES,NS
from validation_rehearsal import replay,utc

H=7*1440
FNG_URL='https://api.alternative.me/fng/?limit=0'
SCOPES=[('2020-23','2020-01-01','2024-01-01'),('2026','2026-01-01','2026-11-01')]


def permitted(t):
    return any(utc(a)<=t<utc(b) for _,a,b in SCOPES)


def fng_data():
    with urlopen(Request(FNG_URL,headers={'User-Agent':'CICLO-LAB/1.0 research'}),timeout=45) as r:
        raw=r.read(8_000_001)
    assert len(raw)<=8_000_000
    obj=json.loads(raw);assert obj['metadata']['error'] is None
    rows=[]
    for row in obj['data']:
        t=pd.to_datetime(int(row['timestamp']),unit='s',utc=True)
        if permitted(t):
            v=int(row['value']);assert 0<=v<=100
            rows.append((t.floor('D'),v,t.isoformat()))
    df=pd.DataFrame(rows,columns=['date','value','published_timestamp']).set_index('date').sort_index()
    assert df.index.is_unique and not df.empty
    return df,dict(source=FNG_URL,sha256=hashlib.sha256(raw).hexdigest(),retained=len(df),availability='UTC day + 2 days, source receipt time unverified')


def dominance_data(path,source):
    assert source and source.strip()
    raw=Path(path).read_bytes();d=pd.read_csv(path,dtype={'date':str})
    assert list(d)==['date','dominance_pct'] and d.date.str.fullmatch(r'\d{4}-\d{2}-\d{2}').all()
    d.index=pd.to_datetime(d.pop('date'),utc=True)
    d=d.loc[[permitted(t) for t in d.index]].sort_index()
    assert d.index.is_unique and not d.empty and np.isfinite(d.dominance_pct).all()
    assert d.dominance_pct.gt(0).all() and d.dominance_pct.le(100).all()
    return d,dict(source=source,sha256=hashlib.sha256(raw).hexdigest(),retained=len(d),availability='UTC day + 2 days; provenance requires separate review')


def external(series,grid,start,end):
    days=pd.date_range(utc(start),utc(end),freq='D',inclusive='left')
    s=series.reindex(days);coverage=float(s.notna().mean())
    if coverage<.95:return pd.Series(np.nan,index=grid),coverage
    s.index+=pd.Timedelta(days=2)
    return s.reindex(grid),coverage


def pivots(w,rs):
    out=pd.DataFrame(False,index=w.index,columns=['bull','bear'])
    for col,name,sign in [('low','bull',-1),('high','bear',1)]:
        x=w[col].to_numpy();v=rs.to_numpy();seg=w.segment.to_numpy();prev=None
        for i in range(2,len(w)-2):
            if not np.all(seg[i-2:i+3]==seg[i]):continue
            others=np.r_[x[i-2:i],x[i+1:i+3]]
            if not np.all(sign*x[i]>sign*others):continue
            if prev is not None and seg[prev]==seg[i] and w.index[i]-w.index[prev]<=pd.Timedelta(weeks=26):
                if np.isfinite(v[[prev,i]]).all() and sign*x[i]>sign*x[prev] and sign*v[i]<sign*v[prev]:
                    out.iloc[i+2,out.columns.get_loc(name)]=True
            prev=i
    return out


def frame(p):
    d=bars(segments(p.assign(quote=p.volume*p.close)),1440);d['atr1']=atr(d)
    g=d.resample('W-MON',closed='right',label='right')
    w=g.agg(dict(open='first',high='max',low='min',close='last',segment='first'))
    w=w.loc[g.close.count().eq(7)&g.segment.first().eq(g.segment.last())].copy()
    w['rsi']=rsi(w);flags=pivots(w,w.rsi)
    return d,w,flags


def gross(p,ix,days):
    t=p.index.as_unit('ns').asi8;entry=ix.as_unit('ns').asi8+NS;h=days*1440
    k=np.searchsorted(t,entry);a=np.minimum(k,len(t)-1);b=np.minimum(k+h-1,len(t)-1)
    ok=(k+h<=len(t))&(t[a]==entry)&(t[b]-t[a]==(h-1)*NS)
    x=np.log(p.close.to_numpy()[b[ok]]/p.open.to_numpy()[a[ok]])
    return dict(signals=len(ix),known=int(ok.sum()),meanLogBps=float(x.mean()*1e4) if len(x) else None,upFraction=float((x>0).mean()) if len(x) else None)


def selftest():
    i=pd.date_range('2020-01-06',periods=10,freq='W-MON',tz='UTC')
    w=pd.DataFrame(dict(low=[10,9,5,8,9,4,8,9,10,11],high=20.,segment=1),index=i)
    rs=pd.Series([50,45,20,40,45,30,40,45,50,55],index=i)
    f=pivots(w,rs);assert f.bull.sum()==1 and f.bull.loc[i[7]]
    assert not pivots(w.iloc[:7],rs.iloc[:7]).bull.any()
    z=w.copy();z.loc[i[4]:,'segment']=2;assert not pivots(z,rs).bull.any()
    s=pd.Series(10.,index=pd.date_range('2020-01-01','2020-01-31',tz='UTC'))
    q,c=external(s,pd.DatetimeIndex([utc('2020-01-02'),utc('2020-01-03')]),'2020-01-01','2020-02-01')
    assert c==1 and pd.isna(q.iloc[0]) and q.iloc[1]==10
    print('MA01 pivot confirmation, gap reset and conservative source delay PASS',flush=True)


def main():
    a=argparse.ArgumentParser();a.add_argument('--selftest',action='store_true');a.add_argument('--derivatives');a.add_argument('--extension');a.add_argument('--extra');a.add_argument('--usdt');a.add_argument('--usdt-source');a=a.parse_args();selftest()
    if a.selftest:return
    sources={};fg=dom=None
    try:fg,sources['fng']=fng_data()
    except Exception as e:sources['fng']=dict(status='blocked',error=str(e),source=FNG_URL)
    if a.usdt:
        try:dom,sources['usdt']=dominance_data(a.usdt,a.usdt_source)
        except Exception as e:sources['usdt']=dict(status='blocked',error=str(e))
    else:sources['usdt']=dict(status='blocked',reason='No certified historical USDT.D series supplied; no substitute used')
    print('MA01_SOURCES='+json.dumps(sources),flush=True)
    if fg is not None:fg.to_csv('lab-ma01-fng.csv')
    if dom is not None:dom.to_csv('lab-ma01-usdt.csv')
    roots=[[Path(a.extra)/'early',a.derivatives],[a.extension,Path(a.extra)/'recent']]
    result={}
    for (name,start,end),root in zip(SCOPES,roots):
        p,mark,funding,report=merged(root,start,end);d,w,flags=frame(p)
        grid=w.index[(w.index>=utc(start))&(w.index<utc(end)-pd.Timedelta(days=8))]
        for row in report:
            if not row['admitted']:
                month=utc(row['month']);grid=grid[~((grid>=month-pd.Timedelta(days=8))&(grid<month+pd.offsets.MonthBegin(1)))]
        grid=grid[d.atr1.reindex(grid).notna()];rknown=w.rsi.reindex(grid).notna()
        groups={'rsi_bull':(grid[rknown],grid[rknown&flags.bull.reindex(grid)]),'rsi_bear_diagnostic':(grid[rknown],grid[rknown&flags.bear.reindex(grid)])}
        cov={}
        for key,data,col in [('fng',fg,'value'),('usdt',dom,'dominance_pct')]:
            if data is None:continue
            s,c=external(data[col],grid,start,end);prior,_=external(data[col],grid-pd.Timedelta(days=7),start,end);prior.index=grid;cov[key]=c
            known=s.notna()&prior.notna()
            if key=='fng':
                groups['fng_fear']=(grid[known],grid[known&s.le(25)])
                groups['fng_recovery']=(grid[known],grid[known&prior.le(25)&s.gt(25)])
            else:groups['usdt_decline']=(grid[known],grid[known&s.lt(prior)])
        print('MA01_SCOPE='+json.dumps(dict(period=name,weeks=len(grid),coverage=cov,support={k:[len(b),len(s)] for k,(b,s) in groups.items()})),flush=True)
        out={}
        for key,(base,chosen) in groups.items():
            out[key]=dict(gross={str(h):{k:gross(p,ix,h) for k,ix in [('base',base),('signal',chosen)]} for h in (7,28)},economic={})
            print('MA01_GROSS='+json.dumps(dict(period=name,policy=key,**out[key]['gross'])),flush=True)
        for delay in (1,5,15):
            shift=pd.Timedelta(minutes=delay-1);m=d.loc[grid,['atr1','segment']].copy();m.index+=shift
            for cost,params in FEES.items():
                y=make_outcomes(m,pd.Series(True,index=m.index),p,mark,funding,H,*params)
                for key,(base,chosen) in groups.items():
                    for policy,ix in [('base',base),('signal',chosen)]:
                        r=replay(pd.Series('7d',index=ix+shift,dtype='object'),{'7d':{cost:y}},cost,start=start,end=end)
                        out[key]['economic'][f'{delay}:{cost}:{policy}']=r
                        print('MA01_RESULT='+json.dumps(dict(period=name,indicator=key,delay=delay,cost=cost,policy=policy,**{k:r[k] for k in ('n','mean','pf','equity','ci','dd','unknown','years','signals','skipped')})),flush=True)
        result[name]=dict(coverage=cov,indicators=out)
    Path('lab-ma01.json').write_text(json.dumps(dict(sources=sources,results=result,limitations='Development screen only. Weekly support sparse; 28d paths overlap; source receipt timing and revisions unverified. No release or orders.'),indent=2))
if __name__=='__main__':main()
