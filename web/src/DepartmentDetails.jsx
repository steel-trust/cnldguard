import React, {useMemo, useState} from 'react';
import './departmentDetails.css';

const IDS=['S1','S2','S3','S4','S5'];
const CONFIG={
  bearing:{title:'베어링',label:'bearing_anomaly',metrics:[],help:'원본에 베어링 온도·진동 센서값이 없어 수치 추세를 만들지 않습니다. 이상 라벨의 조회 구간별 상태만 표시합니다.'},
  workroll:{title:'워크롤',label:'workroll_anomaly',metrics:[['diameter','작업롤 직경'],['mileage','작업롤 마일리지']],help:'직경·마일리지는 원본 데이터이며 잔존수명(RUL)이나 실제 마모량을 뜻하지 않습니다.'},
  reduction:{title:'리덕션',label:'reduction_anomaly',metrics:[['reduction','압하율(원본 값)'],['gap','롤 갭']],help:'압하율과 롤 갭의 원본 변화를 표시합니다. 이상 라벨은 원본 기준이며 모델 판정이 아닙니다.'},
};
const fmt=v=>v!==null&&v!==undefined&&Number.isFinite(Number(v))?Number(v).toLocaleString('ko-KR',{maximumFractionDigits:3}):'—';
const number=v=>v===null||v===undefined||v===''?null:(Number.isFinite(Number(v))?Number(v):null);

function Trend({points,field,label,anomalyKey}){
  const values=points.map(p=>number(p.stand?.[field]));
  const valid=values.filter(v=>v!==null);
  if(!valid.length)return <p className="st-dept-empty">조회 구간에 {label} 데이터가 없습니다.</p>;
  const W=740,H=260,L=67,R=16,T=18,B=34,pw=W-L-R,ph=H-T-B;
  const min=Math.min(...valid),max=Math.max(...valid);
  const pad=Math.max((max-min)*.08,Math.abs(max)*.01,1e-9);
  const lo=min-pad,hi=max+pad;
  const x=i=>L+(values.length===1?pw/2:i*pw/(values.length-1));
  const y=v=>T+(hi-v)*ph/(hi-lo);
  const runs=[];let run=[];
  values.forEach((v,i)=>{if(v===null){if(run.length)runs.push(run);run=[];}else run.push([x(i),y(v)]);});
  if(run.length)runs.push(run);
  return <div className="st-dept-chart" role="img" aria-label={`${label} 원본 추세, ${points.length}개 행`}>
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      {[0,.25,.5,.75,1].map(t=><g key={t}><line x1={L} x2={W-R} y1={T+t*ph} y2={T+t*ph} stroke="currentColor" strokeOpacity=".12"/><text x={L-8} y={T+t*ph+4} textAnchor="end" fontSize="11" fill="currentColor" opacity=".75">{fmt(hi-t*(hi-lo))}</text></g>)}
      {runs.map((r,i)=><polyline key={i} points={r.map(a=>a.join(',')).join(' ')} fill="none" stroke="#38bba8" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"/>)}
      {points.map((p,i)=>p.stand?.[anomalyKey]===true&&values[i]!==null?<circle key={i} cx={x(i)} cy={y(values[i])} r="4" fill="#f46e69"/>:null)}
      <text x={L} y={H-7} fontSize="11" fill="currentColor" opacity=".7">Row {points[0]?.row}</text>
      <text x={W-R} y={H-7} fontSize="11" fill="currentColor" opacity=".7" textAnchor="end">Row {points.at(-1)?.row}</text>
    </svg>
  </div>;
}

function AnomalyTimeline({points,label}){
  const counted=points.filter(p=>p.stand?.[label]===true).length;
  const available=points.filter(p=>typeof p.stand?.[label]==='boolean').length;
  return <section className="panel cg-block">
    <div className="panel-title"><div><span className="eyebrow">ORIGINAL ANOMALY LABEL</span><h2>이상 라벨 추이</h2></div></div>
    <p className="cg-muted">조회된 {points.length}개 행 중 라벨 제공 {available}개 · True {counted}개. 0건은 이상이 없었다는 확증이 아닙니다.</p>
    {points.length?<div className="st-dept-timeline" role="img" aria-label={`조회 구간 이상 라벨 True ${counted}개`}>
      {points.map((p,i)=><span key={`${p.row}-${i}`} title={`Row ${p.row}: ${p.stand?.[label]===true?'True':p.stand?.[label]===false?'False':'미제공'}`} className={p.stand?.[label]===true?'anomaly':p.stand?.[label]===false?'normal':'unknown'}/>)}
    </div>:<p className="st-dept-empty">재생 데이터를 수신하고 있습니다.</p>}
    <div className="st-dept-legend"><span><i className="anomaly"/> True</span><span><i className="normal"/> False</span><span><i className="unknown"/> 미제공</span></div>
    <p className="disclaimer">색상은 원본 라벨의 상태를 나타내며 새로운 AI 판정이나 실제 고장 확인을 의미하지 않습니다.</p>
  </section>;
}

export default function DepartmentDetails({department,stands=[],samples=[],dataset,rowNo}){
  const config=CONFIG[department];
  const [selected,setSelected]=useState('S1');
  const [metric,setMetric]=useState('');
  const field=config?.metrics.some(([key])=>key===metric)?metric:config?.metrics[0]?.[0];
  const points=useMemo(()=>samples.map(p=>({row:Number(p.row_no),stand:p.stands?.find(s=>s.id===selected)})),[samples,selected]);
  if(!config)return null;
  const current=stands.find(s=>s.id===selected);
  const vals=field?points.map(p=>number(p.stand?.[field])).filter(x=>x!==null):[];
  const avg=vals.length?vals.reduce((a,b)=>a+b,0)/vals.length:null;
  const anomalous=points.filter(p=>p.stand?.[config.label]===true).length;
  return <div className="st-dept-stack">
    <section className="panel cg-block">
      <div className="panel-title"><div><span className="eyebrow">{department.toUpperCase()} · RAW DATA</span><h2>{config.title} 상세 분석</h2></div><span className="cg-demo-label">PostgreSQL 재생</span></div>
      <p className="cg-muted">Dataset {dataset} · Row {rowNo||'—'} · 최근 {points.length}개 행 조회</p>
      <div className="st-dept-select" role="group" aria-label="분석 스탠드 선택">{IDS.map(id=><button type="button" key={id} className={selected===id?'selected':''} aria-pressed={selected===id} onClick={()=>setSelected(id)}>{id}</button>)}</div>
      <div className="st-dept-kpis">
        <div><span>대상 스탠드</span><strong>{selected}</strong><small>현재 선택</small></div>
        <div><span>최신 이상 라벨</span><strong className={current?.[config.label]===true?'st-dept-alert':''}>{current?.[config.label]===true?'True':current?.[config.label]===false?'False':'—'}</strong><small>원본 값</small></div>
        <div><span>조회 구간 True</span><strong>{points.length?anomalous:'—'}</strong><small>최근 조회 행 기준</small></div>
        <div><span>{field?config.metrics.find(([k])=>k===field)?.[1]+' 평균':'조회된 행'}</span><strong>{field?fmt(avg):points.length}</strong><small>{field?`유효값 ${vals.length}개 · 원본 단위`:'라벨 조회 범위'}</small></div>
      </div>
      <p className="disclaimer">{config.help}</p>
    </section>
    {config.metrics.length>0&&<section className="panel cg-block">
      <div className="panel-title"><div><span className="eyebrow">SENSOR TREND</span><h2>{config.title} 원본 변수 추세</h2></div></div>
      <div className="st-dept-select" role="group" aria-label="분석 변수 선택">{config.metrics.map(([key,label])=><button type="button" key={key} className={field===key?'selected':''} onClick={()=>setMetric(key)} aria-pressed={field===key}>{label}</button>)}</div>
      <Trend points={points} field={field} label={config.metrics.find(([key])=>key===field)?.[1]||field} anomalyKey={config.label}/>
      <p className="disclaimer">가로축: 원본 Row 번호 · 세로축: 원본 단위. 결측 구간은 선으로 연결하지 않습니다.</p>
    </section>}
    <AnomalyTimeline points={points} label={config.label}/>
    <section className="panel cg-block"><h2>S1~S5 {config.title} 현황</h2><div className="st-dept-stands">{IDS.map(id=>{const row=stands.find(s=>s.id===id);return <button type="button" key={id} className={selected===id?'selected':''} aria-pressed={selected===id} onClick={()=>setSelected(id)}><b>{id}</b><small>{row?.[config.label]===true?'원본 이상 라벨':row?.[config.label]===false?'라벨 이상 없음':'라벨 미제공'}</small>{config.metrics.map(([key,label])=><span key={key}>{label}: {fmt(row?.[key])}</span>)}</button>;})}</div></section>
  </div>;
}
