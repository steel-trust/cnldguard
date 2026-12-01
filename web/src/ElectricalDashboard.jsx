import React, {useMemo, useState} from 'react';
import './electricalDashboard.css';

const ID_LIST = ['S1', 'S2', 'S3', 'S4', 'S5'];
const show = (value, digits=2) => Number.isFinite(value)
  ? value.toLocaleString('ko-KR', {maximumFractionDigits:digits}) : '—';

/** Existing /api/replay/current samples: [{row_no, stands:[{id,motor_power,electric_anomaly}, ...]}] */
export default function ElectricalDashboard({stands=[], samples=[], dataset, rowNo}) {
  const [selected, setSelected] = useState('S1');
  const points = useMemo(() => samples.map(sample => {
    const entry = sample.stands?.find(stand => stand.id === selected);
    const raw = entry?.motor_power;
    const value = raw === null || raw === undefined ? null : Number(raw);
    return {row:Number(sample.row_no), power:Number.isFinite(value) ? value : null,
      anomaly:entry?.electric_anomaly === true};
  }), [samples, selected]);
  const valid = points.filter(p=>p.power !== null);
  const latest = stands.find(s=>s.id===selected);
  const flagged = points.filter(p=>p.anomaly).length;
  const average = valid.length ? valid.reduce((acc,p)=>acc+p.power,0)/valid.length : null;
  const maximum = valid.length ? Math.max(...valid.map(p=>p.power)) : null;
  const min = valid.length ? Math.min(...valid.map(p=>p.power)) : null;
  const max = maximum;
  const delta = max === null ? 1 : Math.max(max-min, Math.abs(max)*0.02, 1e-9);
  const low = min===null?0:min-delta*0.08;
  const high = max===null?1:max+delta*0.08;
  const left = 53, right = 12, top = 20, bottom = 32, W=700, H=252;
  const pw=W-left-right, ph=H-top-bottom;
  const xpos = i => left+(points.length<2?pw/2:i/(points.length-1)*pw);
  const ypos = v => top+(high-v)/(high-low)*ph;
  // No line through missing data: split into contiguous runs.
  const segments=[]; let current=[];
  points.forEach((p,i)=>{
    if (p.power===null) {if(current.length) segments.push(current);current=[];}
    else current.push([xpos(i),ypos(p.power)]);
  });
  if(current.length)segments.push(current);
  const loaded = points.length>0;
  return <div className="st-power-dashboard">
    <section className="panel cg-block">
      <div className="panel-title"><div><span className="eyebrow">ELECTRICAL · RAW DATA</span><h2>모터 전력 추세 분석</h2></div><span className="cg-demo-label">PostgreSQL 재생</span></div>
      <p className="cg-muted">현재 Dataset {dataset} · Row {rowNo || '—'}까지의 최근 {points.length}개 행을 조회합니다. 실시간 계측값이 아닌 원본 데이터 재생입니다.</p>
      <div className="st-power-selector" role="group" aria-label="전력 분석 스탠드 선택">
        {ID_LIST.map(id=><button type="button" key={id} aria-pressed={selected===id} className={selected===id?'selected':''} onClick={()=>setSelected(id)}>{id}</button>)}
      </div>
      <div className="st-power-kpis">
        <div><span>{selected} 최신 모터 전력</span><strong>{show(latest?.motor_power,3)}</strong><small>원본 단위 · 단위 미확정</small></div>
        <div><span>조회 구간 평균</span><strong>{show(average,3)}</strong><small>유효 측정값 {valid.length}개 기준</small></div>
        <div><span>조회 구간 최댓값</span><strong>{show(maximum,3)}</strong><small>최대 전력 · 원본 단위</small></div>
        <div><span>전기 이상 라벨 행</span><strong className={flagged?'st-power-warning':''}>{loaded?`${flagged}건`:'—'}</strong><small>최근 조회 구간 · 예측 아님</small></div>
      </div>
      <div className="st-power-chart" role="img" aria-label={`${selected} 모터 전력 추세, 조회 구간 ${points.length}행, 이상 라벨 ${flagged}행`}>
        {valid.length ? <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
          {[0,0.25,0.5,0.75,1].map(fr=>{const y=top+fr*ph;const value=high-fr*(high-low);return <g key={fr}><line x1={left} y1={y} x2={W-right} y2={y} stroke="currentColor" strokeOpacity=".12"/><text x={left-7} y={y+4} textAnchor="end" fill="currentColor" opacity=".75" fontSize="11">{show(value,1)}</text></g>})}
          {segments.map((seg,i)=><polyline key={i} points={seg.map(([x,y])=>`${x.toFixed(2)},${y.toFixed(2)}`).join(' ')} fill="none" stroke="#38bba8" strokeWidth="2.7" strokeLinejoin="round" strokeLinecap="round"/>)}
          {points.map((p,i)=>p.power===null?null:p.anomaly?<circle key={i} cx={xpos(i)} cy={ypos(p.power)} r="4.6" fill="#f26d68" stroke="currentColor" strokeWidth=".6"/>:null)}
          <text x={left} y={H-7} fontSize="11" fill="currentColor" opacity=".75">Row {points[0]?.row}</text>
          <text x={W-right} y={H-7} fontSize="11" fill="currentColor" textAnchor="end" opacity=".75">Row {points[points.length-1]?.row}</text>
        </svg>:<div className="st-power-empty">표시할 모터 전력 데이터가 없습니다. DB 재생 상태를 확인해 주세요.</div>}
      </div>
      <div className="st-power-legend"><span><i className="st-power-line"/>모터 전력 (원본 단위)</span><span><i className="st-power-dot"/>전기 이상 라벨 True</span></div>
      <p className="disclaimer">전기 이상 라벨은 원본 데이터 표시이며 전력 증가만으로 설비 이상을 단정하지 않습니다. 0은 실제 0값이고 '—'는 미수신/NULL입니다. 데이터의 전력 단위를 검증하기 전까지 kW로 표기하지 않습니다.</p>
    </section>
    <section className="panel cg-block">
      <h2>S1~S5 전력 현황</h2>
      <div className="st-power-stand-grid">{ID_LIST.map(id=>{
        const s=stands.find(x=>x.id===id);
        return <button type="button" key={id} className={`st-power-stand ${selected===id?'selected':''}`} aria-pressed={selected===id} onClick={()=>setSelected(id)}>
          <span><strong>{id}</strong><small>{s?.electric_anomaly===true?'전기 이상 라벨':s?.electric_anomaly===false?'라벨 이상 없음':'라벨 미제공'}</small></span>
          <b>{show(s?.motor_power,3)}</b>
        </button>;
      })}</div>
    </section>
  </div>;
}
