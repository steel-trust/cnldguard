import React,{useEffect,useState,useRef} from 'react';
import {apiFetch} from './authClient.js';
import {RefreshCcw,Database,Server,Activity,Users} from 'lucide-react';
import './systemHealth.css';
const num=v=>Number.isFinite(v)?v.toLocaleString('ko-KR'):'—';
const clock=v=>v?new Date(v).toLocaleString('ko-KR'):'—';
export default function SystemHealth({connected,apiStatus,lastReceived,connectionError,dataset,rowNo,events=[]}){
 const [data,setData]=useState(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[rtt,setRtt]=useState(null),[checked,setChecked]=useState(null);
 const refresh=useRef(()=>{});
 useEffect(()=>{
   let disposed=false, timer, controller, inFlight=false;
   async function run(){
     if(disposed||inFlight)return;
     clearTimeout(timer);inFlight=true;setBusy(true);controller=new AbortController();
     const timeout=setTimeout(()=>controller.abort(),10000), start=performance.now();
     try{
       const res=await apiFetch('/api/system/health',{signal:controller.signal});
       if(!res.ok)throw new Error('HTTP '+res.status);
       const next=await res.json();
       if(typeof next.db_ok!=='boolean')throw new Error('응답 형식 오류');
       if(!disposed){setData(next);setRtt(Math.round(performance.now()-start));setError('');setChecked(Date.now());}
     }catch(e){if(!disposed)setError(e.name==='AbortError'?'진단 응답 시간 초과':e.message);}
     finally{clearTimeout(timeout);inFlight=false;if(!disposed){setBusy(false);timer=setTimeout(run,5000);}}
   }
   refresh.current=run;run();return()=>{disposed=true;clearTimeout(timer);controller?.abort();refresh.current=()=>{};};
 },[]);
 const stale=!!error;
 const items=[['FastAPI',error?'응답 실패':data?'정상':'확인 중',rtt===null?'—':`${rtt} ms · 왕복 진단 요청`,Server,!!data&&!error],['PostgreSQL',stale?'확인 불가':!data?'확인 중':data.db_ok?'정상':'연결 실패',data?.db_ms==null?'—':`${data.db_ms} ms · 연결 및 SELECT 1`,Database,!!data?.db_ok&&!stale],['데이터 수신',connected?apiStatus:'수신 지연 / 대기',`마지막 수신 ${clock(lastReceived)}`,Activity,connected],['유효 로그인 세션',stale?'확인 불가':num(data?.sessions),'만료되지 않은 세션 · 실제 접속 기기 수와 다를 수 있음',Users,!stale&&data?.sessions!=null]];
 return <div className="cg-page-stack sh-page"><section className="panel cg-block"><div className="panel-title"><div><span className="eyebrow">SYSTEM HEALTH MONITOR</span><h2>시스템 상태 진단</h2></div><button className="btn ghost" disabled={busy} onClick={()=>refresh.current()}><RefreshCcw size={16}/> {busy?'진단 중':'즉시 진단'}</button></div><p className="cg-muted">5초 간격 자동 진단 · 마지막 성공: {clock(checked)} · 서버 자원은 FastAPI 실행 PC 기준</p>{error&&<p className="danger" role="alert">진단 실패: {error} · 아래 자원 및 저장 수치는 마지막 정상 응답일 수 있습니다.</p>}<div className="sh-grid">{items.map(([label,value,desc,Icon,ok])=><div className="metric" key={label}><Icon size={20}/><span>{label}</span><strong className={ok?'sh-ok':'amber'}>{value}</strong><em>{desc}</em></div>)}</div><p className="cg-muted">서버 가동 시간: {data?`${Math.floor(data.uptime_sec/3600)}시간 ${Math.floor(data.uptime_sec%3600/60)}분 ${data.uptime_sec%60}초`:'—'} · Dataset {dataset} · Row {rowNo||'—'} {connectionError&&`· ${connectionError}`}</p></section>
 <section className="panel cg-block"><span className="eyebrow">SERVER RESOURCES</span><h2>서버 자원 사용 현황</h2>{[['CPU',data?.cpu_percent],['메모리',data?.ram_percent],['디스크 (백엔드 설치 드라이브)',data?.disk_percent]].map(([label,v])=><div className="sh-resource" key={label}><div><span>{label}</span><b>{Number.isFinite(v)?`${v}%`:'측정 불가'}</b></div><progress max="100" value={Number.isFinite(v)?v:undefined}/></div>)}<p className="cg-muted">디스크 {data?.disk_path||'—'} · 여유 {Number.isFinite(data?.disk_free_bytes)?(data.disk_free_bytes/1024**3).toFixed(1)+' GiB':'—'} · CPU/메모리 미측정 시 psutil 설치 확인</p></section>
 <section className="panel cg-block"><span className="eyebrow">DATABASE INVENTORY</span><h2>데이터베이스 저장 현황</h2><div className="sh-grid">{[['원본 공정 데이터','raw_rows'],['경보 이력 (숨김 제외)','alarms'],['정비 이력','maintenance'],['등록 계정','users']].map(([l,k])=><div className="metric" key={k}><span>{l}</span><strong>{num(data?.counts?.[k])}</strong></div>)}</div><p className="cg-muted">건수는 60초 캐시 · 조회 기준 {num(data?.counts_age_sec)}초 전 {data?.counts_error?'· 건수 조회 실패':''}</p></section>
 <section className="panel cg-block"><span className="eyebrow">CONNECTION HISTORY</span><h2>연결 장애 및 복구 이력</h2><p className="cg-muted">현재 기기의 로그인 세션 기준 최근 100건 · DB 영구 저장 아님</p>{events.length?<div className="sh-events">{events.map((e,i)=><div key={i}><b className={e.state==='down'?'danger':'sh-ok'}>{e.state==='down'?'수신 중단':'수신 복구'}</b><time>{clock(e.time)}</time><small>{e.detail}</small></div>)}</div>:<p className="cg-muted">기록된 연결 장애 없음</p>}</section></div>;
}
