import React, {useEffect, useMemo, useState} from 'react';
import {apiFetch} from './authClient.js';
import InteractiveChart from './InteractiveChart.jsx';
import './workRollLifecycle.css';

const fmt = v => Number.isFinite(v) ? v.toLocaleString('ko-KR',{maximumFractionDigits:4}) : '—';
const reasons = {dataset_start:'데이터 시작',reset_candidate:'누적값 초기화 후보',row_gap:'행 누락 경계',mileage_unavailable:'누적값 확인 불가',other_decrease:'기타 감소 경계',dataset_end:'데이터 종료'};
const pageSize=12;
const validDataset = d => Number.isInteger(d)&&d>=1&&d<=6;
function errorText(e) {return e.name==='AbortError'?'응답 시간 초과 · 다시 조회하세요.':e.message;}
async function query(path,params,signal){
 const r=await apiFetch('/api/roll-lifecycle/'+path+'?'+new URLSearchParams(params),{signal});
 if(!r.ok)throw Error('조회 실패 (HTTP '+r.status+')');
 return r.json();
}
function Metric({name,value,desc}){return <div className="metric wr-metric"><span>{name}</span><strong>{value}</strong><small>{desc}</small></div>}

export default function WorkRollLifecycle({replayDataset,replayRow,initialStand,onHistorical}){
 const [dataset,D]=useState(validDataset(replayDataset)?replayDataset:1),[stand,S]=useState(Number(String(initialStand||'S1').slice(1))||1);
 const [refresh,B]=useState(0),[summary,U]=useState(null),[busy,L]=useState(true),[error,E]=useState('');
 const [choice,C]=useState(null),[detail,V]=useState(null),[detailBusy,H]=useState(false),[detailError,J]=useState('');
 const [filter,F]=useState('all'),[page,P]=useState(0),[extra,X]=useState(false);
 useEffect(()=>{
   const c=new AbortController();let active=true;U(null);C(null);V(null);L(true);E('');P(0);F('all');
   const timer=setTimeout(()=>c.abort(),25000);
   query('summary',{dataset_id:dataset,stand},c.signal).then(result=>{if(active){U(result);C(result.campaigns.at(-1)?.start_row??null);}}).catch(e=>{if(active)E(errorText(e));}).finally(()=>{clearTimeout(timer);if(active)L(false);});
   return ()=>{active=false;clearTimeout(timer);c.abort();};
 },[dataset,stand,refresh]);
 const readySummary=summary?.dataset_id===dataset&&summary?.stand===stand?summary:null;
 const selected=readySummary?.campaigns.find(item=>item.start_row===choice);
 useEffect(()=>{
   V(null);J('');if(!selected){H(false);return;}
   let active=true;const c=new AbortController();H(true);const timer=setTimeout(()=>c.abort(),25000);
   query('campaign',{dataset_id:dataset,stand,start_row:selected.start_row},c.signal).then(result=>{if(active)V(result);}).catch(e=>{if(active)J(errorText(e));}).finally(()=>{clearTimeout(timer);if(active)H(false);});
   return ()=>{active=false;clearTimeout(timer);c.abort();};
 },[dataset,stand,selected]);
 const campaigns=readySummary?.campaigns||[];
 const filtered=useMemo(()=>campaigns.filter(c=>filter==='all'||(filter==='anomaly'&&c.anomaly_rows>0)||(filter==='reset'&&c.start_reason==='reset_candidate')||(filter==='uncertain'&&!c.bounded_by_resets)).slice().reverse(),[campaigns,filter]);
 const pages=Math.max(1,Math.ceil(filtered.length/pageSize)), currentPage=Math.min(page,pages-1);
 const replayCampaign=Number.isInteger(replayRow)&&replayRow>0&&replayDataset===dataset?campaigns.find(c=>replayRow>=c.start_row&&replayRow<=c.end_row):null;
 const matchedDetail=detail?.dataset_id===dataset&&detail?.stand===stand&&detail?.campaign?.start_row===choice?detail:null;
 function choose(c){C(c.start_row);}
 function goReplay(){if(!replayCampaign)return;F('all');P(Math.floor((campaigns.length-1-campaigns.indexOf(replayCampaign))/pageSize));choose(replayCampaign);}
 const current=selected;
 return <div className="cg-page-stack wr-page">
  <section className="panel cg-block wr-intro"><span className="eyebrow">WORK ROLL LIFECYCLE · PHASE 1</span><h2>작업롤 사용 이력 및 상태 추적</h2>
   <p className="cg-muted">원본 DB 기반 읽기 전용 분석 · 실제 작업롤 ID, 교체 시각, 마모량 및 RUL 미확보</p>
   <div className="wr-warning" role="note"><strong>검증 전 · 교체 확정 아님</strong><span>연속 Row에서 누적값이 양수 → 0으로 돌아오는 지점을 초기화 후보로 구분합니다. 실제 교체, 연마, 마모량 및 정비 필요성을 확정하지 않습니다. 단위는 현업 확인 전입니다.</span></div>
   <div className="wr-controls"><label><span className="st-field-caption">데이터셋</span><select value={dataset} onChange={e=>D(Number(e.target.value))}>{[1,2,3,4,5,6].map(n=><option key={n} value={n}>Dataset {n}</option>)}</select></label><div><span className="wr-label">스탠드</span><div className="wr-stands">{[1,2,3,4,5].map(n=><button type="button" key={n} className={'btn '+(n===stand?'primary':'ghost')} aria-pressed={n===stand} onClick={()=>S(n)}>S{n}</button>)}</div></div><button type="button" className="btn ghost" disabled={busy} onClick={()=>B(x=>x+1)}>다시 조회</button></div>
   <p className="cg-muted">{busy?'원본 사용 구간 분석 중…':error?'분석 요청 실패':readySummary?`Dataset ${dataset} / S${stand} · ${fmt(readySummary.row_count)}행 조회 완료`:''}</p>{error&&<p role="alert" className="wr-error">{error}</p>}
  </section>
  {readySummary&&<>
   <div className="wr-metrics"><Metric name="사용 구간" value={fmt(readySummary.campaign_count)} desc="가상 Campaign"/><Metric name="초기화 후보" value={fmt(readySummary.reset_candidates)} desc="실제 교체 횟수 아님"/><Metric name="원본 이상 라벨 행" value={fmt(readySummary.anomaly_rows)} desc="독립 고장 건수 아님"/><Metric name="불확실 경계" value={fmt(readySummary.uncertain_boundaries)} desc="누락·기타 감소"/></div>
   <section className="panel cg-block"><div className="wr-between"><div><span className="eyebrow">CAMPAIGN HISTORY</span><h2>사용 구간 이력</h2></div><button type="button" className="btn ghost" disabled={!replayCampaign} onClick={goReplay}>재생 위치 구간 보기</button></div>
    <p className="cg-muted">{replayCampaign?`현재 재생 위치: Row ${fmt(replayRow)} · ${replayCampaign.id}`:'현재 선택 데이터셋의 재생 위치와 일치하는 구간 없음'} · 기본 선택은 데이터셋 마지막 구간이며 현재 현장 장착 롤을 뜻하지 않습니다.</p>
    <p className="cg-muted">누적값 무효 {fmt(readySummary.missing_mileage_rows)}행 · 직경 누락 {fmt(readySummary.missing_diameter_rows)}행 · 이상 라벨 미확인 {fmt(readySummary.unknown_label_rows)}행</p>
    <label className="wr-filter"><span className="st-field-caption">이력 필터</span><select value={filter} onChange={e=>{F(e.target.value);P(0);}}><option value="all">전체</option><option value="reset">초기화 후보 시작</option><option value="anomaly">원본 이상 라벨 포함</option><option value="uncertain">경계 미확정 포함</option></select></label>
    <div className="wr-table-wrap"><table className="wr-table"><thead><tr><th>Campaign ID</th><th>Row 범위</th><th>최대 누적값</th><th>시작 직경</th><th>이상 라벨 행</th><th>시작 경계</th></tr></thead><tbody>{filtered.slice(currentPage*pageSize,(currentPage+1)*pageSize).map(c=><tr key={c.id} className={choice===c.start_row?'wr-selected':''}><td><button type="button" className="textbutton" aria-pressed={choice===c.start_row} onClick={()=>choose(c)}>{c.id}</button></td><td>{fmt(c.start_row)}–{fmt(c.end_row)}</td><td>{fmt(c.mileage_max)}</td><td>{fmt(c.diameter_start)}</td><td className={c.anomaly_rows?'wr-error':''}>{fmt(c.anomaly_rows)}</td><td>{reasons[c.start_reason]}</td></tr>)}</tbody></table>{!filtered.length&&<p className="cg-muted">조건에 해당하는 구간이 없습니다.</p>}</div>
    <div className="wr-paging"><button type="button" className="btn ghost" disabled={currentPage===0} onClick={()=>P(currentPage-1)}>이전</button><span>{currentPage+1} / {pages} · {fmt(filtered.length)}구간</span><button type="button" className="btn ghost" disabled={currentPage>=pages-1} onClick={()=>P(currentPage+1)}>다음</button></div>
   </section>
   {current&&<section className="panel cg-block"><span className="eyebrow">CAMPAIGN DETAIL</span><h2>{current.id}</h2><p className="cg-muted">Row {fmt(current.start_row)} ~ {fmt(current.end_row)} · {fmt(current.row_count)}행 · 시작: {reasons[current.start_reason]} / 종료: {reasons[current.end_reason]} · {current.bounded_by_resets?'양쪽 초기화 관측 (교체 미검증)':'경계 일부 미확정'}</p>
    <div className="wr-metrics"><Metric name="종료 누적값" value={fmt(current.mileage_end)} desc="원본 값"/><Metric name="직경 시작 → 종료" value={`${fmt(current.diameter_start)} → ${fmt(current.diameter_end)}`} desc="마모량 아님"/><Metric name="평균 압연 하중" value={fmt(current.force_mean)} desc="원본 단위"/><Metric name="평균 토크" value={fmt(current.torque_mean)} desc="원본 단위"/></div>
    {current.start_reason==='reset_candidate'&&<div className="wr-warning"><strong>초기화 경계 전후</strong><span>누적값 {fmt(current.previous_mileage)} → {fmt(current.mileage_start)} · 직경 {fmt(current.previous_diameter)} → {fmt(current.diameter_start)} · {current.diameter_changed_at_boundary===true?'직경 변경 관측':current.diameter_changed_at_boundary===false?'직경 동일':'직경 비교 불가'}</span></div>}
    {onHistorical&&<button type="button" className="btn ghost" onClick={()=>onHistorical({dataset_id:dataset,stand,start:Math.max(1,current.start_row),end:Math.max(1,Math.min(current.end_row,Math.max(1,current.start_row)+19999))})}>과거 데이터 분석에서 보기</button>}
    {detailBusy&&<p role="status">구간 상세 조회 중…</p>}{detailError&&<p role="alert" className="wr-error">{detailError} · 상단 다시 조회를 눌러주세요.</p>}
    {matchedDetail&&<><p className="cg-muted">그래프의 빨간 영역은 원본 이상 라벨입니다. Row는 데이터 순서이며 실제 시각이 아닙니다.</p>{[['mileage','누적 사용량'],['diameter','작업롤 직경'],...(extra?[['force','압연 하중'],['torque','토크']]:[])].map(([k,label])=><div className="wr-chart" key={k}><h3>{label} 추이 · 원본 단위</h3><InteractiveChart key={`${dataset}-${stand}-${choice}-${k}`} points={matchedDetail.points.map(p=>({row:p.row,value:p[k],anomaly:p.anomaly}))} label={label} dataset={dataset} stand={'S'+stand}/></div>)}<button type="button" className="btn ghost" aria-expanded={extra} onClick={()=>X(v=>!v)}>{extra?'하중·토크 그래프 접기':'하중·토크 그래프 보기'}</button></>}
   </section>}
   <section className="panel cg-block"><span className="eyebrow">VALIDATION & DATA READINESS</span><h2>현업 검증 및 연동 상태</h2><div className="wr-validation">{[['작업롤 직경 / 누적 사용량','원본 데이터 조회 가능'],['작업롤 이상 라벨','원본 라벨 조회 가능'],['교체 후보 / 가상 Campaign ID','추정 · 현업 검증 필요'],['실제 작업롤 ID / 설치·교체 일시','미확보'],['실측 마모량 / 연마 이력','미확보'],['실제 교체 기준 및 단위','현업 검증 필요'],['RUL 및 마모량 예측','검증된 모델 연동 대기']].map(([k,v])=><div key={k}><span>{k}</span><strong>{v}</strong></div>)}</div><p className="cg-muted">가상 ID는 데이터셋별 관측 구간 식별자입니다. 같은 물리적 롤의 재사용을 추적하지 않으며 원본 행 또는 분리 기준이 변경되면 ID가 달라질 수 있습니다. 기존 정비 이력을 실제 롤 이력으로 간주하지 않습니다.</p></section>
  </>}
 </div>;
}
