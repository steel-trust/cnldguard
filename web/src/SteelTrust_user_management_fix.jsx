import AdminUsers from './AdminUsers.jsx';
import PushSettings, {usePushRoute} from './PushSettings.jsx';
import './operations.css';
import InteractiveChart from './InteractiveChart.jsx';
import DataExport from './DataExport.jsx';
import SystemHealth from './SystemHealth.jsx';
import HistoricalAnalysis from './HistoricalAnalysis.jsx';
import {apiFetch, setSession, hasStoredSession, setSessionExpiryHandler} from './authClient.js';
import { House, Menu as MobileMenu } from 'lucide-react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, AlertTriangle, BarChart3, ChevronRight, CircleCheck, Clock3, Database, Gauge, Layers3, Play, RefreshCcw, ShieldCheck, SlidersHorizontal, LogIn, LogOut, LockKeyhole, UserRound, Eye, EyeOff, Sun, Moon, Upload, Settings, Search, Bell, X } from 'lucide-react';
import './style.css';
import './mobile.css';
import './alerts.css';
import './historyWorkflow.css';
import './overviewCompact.css';
import AlarmHistory from './AlarmHistory.jsx';
import { useAlarmSound } from './useAlarmSound.js';
import { collectAlerts } from './alertEvents.mjs';
import StandScene3D from './StandScene3D.jsx';

// 원본 데이터 재생: 모델 미산출값은 null로 유지
const INITIAL = Array.from({length:5}, (_,i)=>({id:`S${i+1}`, roll:null, status:'pending', prob:null, rul:null, z:null, expected:null, measured:null, torqueArm:null, coil:null, speed:null, torque:null, diameter:null, mileage:null, gap:null}));
const STATUS = { normal:'라벨 정상', pending:'미수신', warning:'라벨 이상' };
const fmt = (v, digits=2) => Number.isFinite(v) ? v.toLocaleString('en-US',{minimumFractionDigits:digits,maximumFractionDigits:digits}) : '—';
const SENSORS = [['measured','실측 압연력'],['speed','압연 속도'],['torque','토크'],['diameter','작업롤 직경'],['mileage','누적 사용거리'],['gap','롤 간격']];
const MOCK_REPORT = [
  ['불량 롤 감지율','93%','38 / 41 롤'],
  ['오경보','2.6건','1,000코일당'],
  ['줄인 불량 코일','75%','216 / 287 코일'],
  ['평균 판정 시점','1.32코일','장착 후'],
  ['RUL 오차','1.0코일','교체 10코일 전 구간'],
];
function SparkLine({values=[], active=false}) {
  if (!values.length) return <svg viewBox="0 0 200 60" aria-label="수신 대기"/>;
  const lo=Math.min(...values), hi=Math.max(...values), range=hi-lo||1;
  const pts=values.map((v,i)=>`${i*200/Math.max(1,values.length-1)},${50-(v-lo)*40/range}`).join(' ');
  return <svg viewBox="0 0 200 60" preserveAspectRatio="none" aria-label="실측 압연력 추세"><polyline points={pts} fill="none" stroke={active?'#f07674':'#55cbb7'} strokeWidth="3"/>{values.length===1&&<circle cx="0" cy="50" r="3" fill="#55cbb7"/>}</svg>;
}
function ThemeToggle({ theme, onToggle, iconOnly = false }) {
  return <button type="button" className="theme-toggle" onClick={onToggle}
    aria-label={theme === 'dark' ? '화이트 모드로 변경' : '다크 모드로 변경'}
    title={theme === 'dark' ? '화이트 모드로 변경' : '다크 모드로 변경'}>
    {theme === 'dark' ? <Sun size={17}/> : <Moon size={17}/>}
    {!iconOnly && <span>{theme === 'dark' ? '화이트 모드' : '다크 모드'}</span>}
  </button>;
}
function LoginScreen({ onLogin, onGesture, theme, onToggleTheme }) {
  const [username, setUsername] = useState('operator');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [busy,setBusy]=useState(false);
  const submit = async e => {
    e.preventDefault(); if(busy)return; onGesture?.(username.trim().toLowerCase()); setBusy(true);setError('');
    const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),10000);
    try {
      const r=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:username.trim().toLowerCase(),password}),signal:controller.signal});
      if(!r.ok)throw Error(r.status===401?'아이디 또는 비밀번호를 확인하세요.':r.status===429?'로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요.':'서버 연결 또는 로그인 오류');
      const j=await r.json();onLogin(j.user,j.token);setPassword('');
    }catch(e){setError(e.message);}finally{clearTimeout(timeout);setBusy(false);}
  };
  return <div className="login-page">
    <div className="login-backdrop" aria-hidden="true" />
    <div className="login-theme-control"><ThemeToggle theme={theme} onToggle={onToggleTheme} iconOnly/></div>
    <div className="login-layout">
      <section className="login-intro">
        <div className="login-brand"><div className="brandmark"><Layers3 size={25}/></div><strong>ColdGuard <span>AI</span></strong></div>
        <div className="eyebrow">SMART ROLL CONDITION MONITORING</div>
        <h1>작업롤의 이상을<br/><span>더 빠르게 발견하다.</span></h1>
        <p>5-Stand 냉간 압연 공정의 불량 의심 경보, 판정 근거, 계획 교체까지 남은 코일 수를 한 화면에서 확인하세요.</p>
        <div className="login-intro-meta"><span><Activity size={16}/> 작업롤 조기 이상 감지</span><span><Gauge size={16}/> RUL 모니터링</span></div>
      </section>
      <section className="login-panel" aria-label="로그인">
        <div className="login-icon"><LockKeyhole size={24}/></div>
        <div className="eyebrow">WORKSPACE ACCESS</div>
        <h2>로그인</h2>
        <p className="login-subtitle">ColdGuard AI 모니터링 시스템에 접속합니다.</p>
        <form onSubmit={submit}>
          <label htmlFor="login-id">아이디</label>
          <div className="login-field"><UserRound size={18}/><input id="login-id" autoComplete="username" value={username} onChange={e => {setUsername(e.target.value); setError('');}} placeholder="아이디 입력" required/></div>
          <label htmlFor="login-password">비밀번호</label>
          <div className="login-field"><LockKeyhole size={18}/><input id="login-password" type={showPassword?'text':'password'} autoComplete="current-password" value={password} onChange={e => {setPassword(e.target.value); setError('');}} placeholder="비밀번호 입력" required/><button type="button" className="password-toggle" aria-label={showPassword?'비밀번호 숨기기':'비밀번호 표시'} onClick={()=>setShowPassword(!showPassword)}>{showPassword?<EyeOff size={18}/>:<Eye size={18}/>}</button></div>
          {error && <div className="login-error" role="alert">{error}</div>}
          <button className="login-submit" type="submit" disabled={busy}><LogIn size={18}/> 대시보드 접속</button>
        </form>
        <div className="demo-credentials"><strong>서버 인증 계정</strong><small>관리자가 발급한 계정과 비밀번호를 사용하세요.</small></div>
      </section>
    </div>
    <div className="login-footer">ColdGuard AI · SteelTrust · 프로토타입</div>
  </div>;
}

function SensorPage({stands,selected,setSelected,samples,dataset}) {
  const [view,setView]=useState('measured');
  const active=stands.find(s=>s.id===selected)||stands[0];
  const label=SENSORS.find(([k])=>k===view)[1];
  const data=samples.map(r=>{const stand=r.stands.find(s=>s.id===selected);return {row:r.row_no,value:stand?.[view],anomaly:stand?.anomaly_label};});
  return <div className="cg-page-stack">
    <section className="panel cg-block"><div className="panel-title"><div><span className="eyebrow">SENSOR ANALYTICS</span><h2>스탠드별 원본 데이터 추세</h2></div><span className="cg-demo-label">PostgreSQL 재생</span></div>
      <div className="cg-controls"><label><span className="st-field-caption">스탠드</span><select value={selected} onChange={e=>setSelected(e.target.value)}>{stands.map(s=><option key={s.id}>{s.id}</option>)}</select></label><label><span className="st-field-caption">공정 변수</span><select value={view} onChange={e=>setView(e.target.value)}>{SENSORS.map(([k,l])=><option key={k} value={k}>{l}</option>)}</select></label></div>
      <InteractiveChart key={`${dataset}-${selected}-${view}`} points={data} label={label} dataset={dataset} stand={selected} live/><div className="cg-legend"><span>{label} · 가로축: 원본 행 번호 · 최근 100행</span></div><p className="disclaimer">원본 단위 그대로 표시합니다. 실제 센서 수집이 아닌 저장 데이터 재생이며 예상 하중 및 잔차는 모델 연동 후 제공됩니다.</p></section>
    <div className="cg-summary-grid">{SENSORS.map(([k,l])=><div className="metric" key={k}><span>{l}</span><strong>{fmt(active?.[k],3)}</strong><em>{active.id} 원본 값</em></div>)}</div>
    <section className="panel cg-block"><h2>스탠드별 {label} 비교</h2><div className="cg-stand-compare">{stands.map(s=><button key={s.id} className={'cg-compare-row '+(s.id===selected?'chosen':'')} onClick={()=>setSelected(s.id)}><b>{s.id}</b><div><i style={{width:`${Number.isFinite(s[view])?Math.abs(s[view])/Math.max(1e-12,...stands.map(t=>Math.abs(t[view]??0)))*100:0}%`,background:'#57c9be'}}/></div><strong>{fmt(s[view],3)}</strong></button>)}</div></section></div>;
}
function RulPage({stands, selected, setSelected, isAdmin, maintenance, saveRecord}) {
  const [planText, setPlanText] = useState('');
  const [saving,setSaving]=useState(false);
  const [message,setMessage]=useState('');
  const savePlan=async()=>{if(saving||!planText.trim())return;setSaving(true);setMessage('');try{await saveRecord('plan',selected,planText);setPlanText('');setMessage('저장 완료');}catch(e){setMessage('저장 실패: '+e.message);}finally{setSaving(false);}};
  const ordered=[...stands].sort((a,b)=>(a.rul??9999)-(b.rul??9999));
  return <div className="cg-page-stack"><div className="cg-summary-grid"><div className="metric"><span>라벨 정상</span><strong>{stands.filter(s=>s.status==='normal').length}<small> 개</small></strong><em>계획 교체 RUL 표시</em></div><div className="metric"><span>라벨 이상</span><strong className="danger">{stands.filter(s=>s.status==='warning').length}<small> 개</small></strong><em>모델 미연동</em></div><div className="metric"><span>판정 중</span><strong className="amber">{stands.filter(s=>s.status==='pending').length}<small> 개</small></strong><em>모델 미연동</em></div></div>
   <section className="panel cg-block"><div className="panel-title"><div><span className="eyebrow">ROLL REPLACEMENT PLANNING</span><h2>작업롤별 교체 우선순위</h2></div></div>
     <div className="cg-table-wrap"><table className="cg-table"><thead><tr><th>스탠드</th><th>롤 ID</th><th>판정 상태</th><th>남은 코일(RUL)</th><th>권장 확인</th></tr></thead><tbody>{ordered.map(s=><tr key={s.id} className={s.id===selected?'highlight':''} onClick={()=>setSelected(s.id)}><td><strong>{s.id}</strong></td><td>{s.roll??'—'}</td><td><span className={'status '+s.status}><i/>{s.test_active?'[TEST] 모의 이상':STATUS[s.status]}</span></td><td><strong>{s.rul===null?'미산출':s.rul}</strong></td><td>{s.rul===null?'모델 연동 필요':s.status==='warning'?'점검 검토':s.rul<=15?'교체 준비':'계획 교체 일정 유지'}</td></tr>)}</tbody></table></div>
     <p className="disclaimer">RUL은 아직 산출되지 않았습니다. 계획 교체까지 남은 코일 수를 모델 연동 후 표시합니다. 원본 라벨은 예측 결과가 아닙니다.</p>
   </section>
   {isAdmin && <section className="panel cg-block"><span className="eyebrow">ADMIN · AUTH</span><h2>관리자 정비 일정 관리</h2><p className="cg-muted">선택된 {selected}의 교체 계획이나 점검 일정을 기록합니다. PostgreSQL에 저장되며 모든 접속자가 기록을 공유합니다.</p><label className="form-label">정비 계획</label><textarea rows="3" value={planText} onChange={e=>setPlanText(e.target.value)} placeholder="예: 다음 교대 전 작업롤 예비품 준비"/><button className="btn primary" disabled={saving||!planText.trim()} onClick={savePlan}>일정 기록</button><p role="status">{message}</p><div className="events">{maintenance.filter(r=>r.kind==='plan').map(r=><div className="event" key={r.id}><div><strong>{r.stand} · {r.username}{r.is_test?' · [TEST]':''}</strong><p>{r.content}</p></div><time>{new Date(r.created_at).toLocaleString('ko-KR')}</time></div>)}</div></section>}
   </div>;
}
function csvRows(text) {const lines=text.replace(/^\uFEFF/,'').trim().split(/\r?\n/).filter(Boolean);if(!lines.length)return[];const keys=lines[0].split(',').map(x=>x.trim());return lines.slice(1).map(line=>Object.fromEntries(line.split(',').map((v,i)=>[keys[i],v?.trim()??''])));}
function DataPage() {
 const [name,setName]=useState(''),[rows,setRows]=useState([]),[error,setError]=useState(''),[filter,setFilter]=useState('');
 const openFile=async e=>{const f=e.target.files?.[0];if(!f)return;try{if(f.size>5*1024*1024)throw Error('5MB 이하 CSV를 선택해 주세요.');const text=await f.text();const parsed=csvRows(text);if(!parsed.length)throw Error('데이터 행이 없습니다.');setRows(parsed);setName(f.name);setError('');setFilter('');}catch(err){setError(err.message);setRows([]);}};
 const matching=rows.filter(r=>JSON.stringify(r).toLowerCase().includes(filter.toLowerCase()));
 const cols=Object.keys(rows[0]||{});
 return <div className="cg-page-stack"><section className="panel cg-block"><div className="panel-title"><div><span className="eyebrow">DATA WORKSPACE</span><h2>코일 데이터 확인</h2></div><span className="cg-demo-label">브라우저 로컬 미리보기</span></div><div className="cg-upload"><Upload size={26}/><strong>CSV 파일을 선택해 미리보기</strong><p>샘플 데이터 구조 및 결측값을 확인할 수 있어요. 서버로 업로드하지 않습니다.</p><label className="btn primary cg-filebtn">CSV 선택<input type="file" accept=".csv,text/csv" onChange={openFile} hidden/></label></div>{error&&<p role="alert" className="login-error">{error}</p>}</section>
 {rows.length>0&&<><div className="cg-summary-grid"><div className="metric"><span>파일명</span><strong className="cg-file-name">{name}</strong></div><div className="metric"><span>데이터 행 수</span><strong>{rows.length}</strong></div><div className="metric"><span>컬럼 수</span><strong>{cols.length}</strong></div></div><section className="panel cg-block"><div className="panel-title"><h2>데이터 미리보기</h2><div className="cg-search"><Search size={15}/><input aria-label="데이터 검색" placeholder="행 내용 검색" value={filter} onChange={e=>setFilter(e.target.value)}/></div></div><div className="cg-table-wrap"><table className="cg-table"><thead><tr>{cols.map(c=><th key={c}>{c}</th>)}</tr></thead><tbody>{matching.slice(0,30).map((r,i)=><tr key={i}>{cols.map(c=><td key={c}>{r[c]||<span className="danger">(빈값)</span>}</td>)}</tr>)}</tbody></table></div><p className="disclaimer">검색 결과 {matching.length}개 중 최대 30행 표시. 따옴표 안에 쉼표가 포함된 복잡한 CSV는 별도 CSV 파서가 필요합니다.</p></section></>}
 {!rows.length&&<section className="panel cg-block"><h2>API 연동 예정</h2><p className="cg-muted">현재는 CSV 미리보기만 제공합니다.</p></section>}</div>;
}
function SettingsPage({theme,onToggleTheme,user,replaySettings,notify,setNotify,soundSettings}) {
 const [compact,setCompact]=useState(()=>{try{return localStorage.getItem('cg-compact')==='true'}catch{return false}});
 useEffect(()=>{document.documentElement.dataset.compact=compact?'true':'false';try{localStorage.setItem('cg-compact',String(compact));localStorage.setItem('cg-notify',String(notify))}catch{}},[compact,notify]);
 return <div className="cg-page-stack"><section className="panel cg-block"><span className="eyebrow">PERSONALIZATION</span><h2>화면 설정</h2><div className="cg-setting"><div><strong>화면 테마</strong><p>로그인과 대시보드에 공통 적용</p></div><ThemeToggle theme={theme} onToggle={onToggleTheme}/></div><div className="cg-setting"><div><strong>압축형 표시</strong><p>여백을 줄여 한 화면에 더 많은 정보 표시</p></div><input type="checkbox" checked={compact} onChange={e=>setCompact(e.target.checked)}/></div><div className="cg-setting"><div><strong>실시간 경보 팝업</strong><p>원본 이상 라벨 알림 팝업 표시 · 끄더라도 알림 목록은 기록됩니다</p></div><input type="checkbox" checked={notify} onChange={e=>setNotify(e.target.checked)}/></div></section>{soundSettings}<PushSettings user={user}/><section className="panel cg-block"><span className="eyebrow">ACCOUNT · AUTH</span><h2>접속 정보</h2><div className="cg-setting"><div><strong>계정</strong><p>서버 인증 · 8시간 세션</p></div><b>{user.username}</b></div><div className="cg-setting"><div><strong>화면 역할</strong><p>서버에서 계정 권한 검증</p></div><b>{user.role}</b></div></section>{user.isAdmin && <section className="panel cg-block"><span className="eyebrow">ADMIN · AUTH</span><h2>관리자 권한</h2><p className="cg-muted">관리자는 CSV 데이터 관리, 경보 기록 정리, 정비 일정 기록 메뉴를 사용할 수 있습니다. 사용자 관리 메뉴에서 계정 생성·권한 변경·비밀번호 초기화·세션 종료를 수행할 수 있습니다.</p></section>}{user.isAdmin && replaySettings}<section className="panel cg-block"><h2>모델 설정 주의</h2><p className="cg-muted">불량 판정 임계값은 기획안의 검증 규칙에 따라 고정되어야 하며, 화면 설정에서 임의로 바꾸지 않도록 했습니다. 관리자 API 권한과 로그인 이력은 서버에서 관리합니다.</p></section></div>;
}
const NAV_TITLES={dashboard:'모니터링',sensors:'실시간 센서 분석',historical:'과거 데이터 분석',alerts:'경보·조치',rul:'RUL 예측 관리',reports:'성능 리포트',data:'데이터 관리',settings:'시스템 설정',health:'시스템 상태 진단',export:'데이터 내보내기',users:'사용자 관리'};
function App(){
  const [theme, setTheme] = useState(() => {
    try { return localStorage.getItem('coldguard-theme') === 'light' ? 'light' : 'dark'; }
    catch { return 'dark'; }
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    try { localStorage.setItem('coldguard-theme', theme); } catch {}
  }, [theme]);
  const toggleTheme = () => setTheme(t => t === 'dark' ? 'light' : 'dark');
  const [user, setUser] = useState(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [stands, setStands] = useState(INITIAL);
  const [selected, setSelected] = useState('S4');
  const [overviewSelected, setOverviewSelected] = useState(null);
  const selectOverview = id => { setOverviewSelected(id || null); if(id) setSelected(id); };
  const [tab, setTab] = useState('dashboard');
  usePushRoute(user,()=>{setTab('alerts');window.scrollTo(0,0);});
  const [historicalInitial,setHistoricalInitial]=useState(null);
  const openHistorical=a=>{const row=Number(a.row_no);setHistoricalInitial({dataset_id:a.dataset_id,stand:Number(a.stand.slice(1)),start:Math.max(1,row-50),end:row+50});setTab('historical');window.scrollTo(0,0);};
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [controlBusy,setControlBusy]=useState(false);
  const [fault,setFault]=useState(null);
  const [testStand,setTestStand]=useState('S4');
  const [testDuration,setTestDuration]=useState('10');
  const [controlError,setControlError]=useState('');
  const [history, setHistory] = useState([]);
  const [maintenance,setMaintenance]=useState([]);
  const [historyError,setHistoryError]=useState('');
  const [noteBusy,setNoteBusy]=useState(false);
  const [noteMessage,setNoteMessage]=useState('');
  const historyRefresh=useRef(null);
  const pendingWrite=useRef(new Map());
  useEffect(()=>{
    if(!user)return;
    let live=true,busy=false,controller;
    async function refresh(){
      if(!live||busy)return;
      busy=true;controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),8000);
      try{
        const r=await apiFetch('/api/history',{cache:'no-store',signal:controller.signal});if(!r.ok)throw Error('HTTP '+r.status);
        const data=await r.json();if(!live)return;
        setMaintenance(data.maintenance);
        const alarmRows=data.alarms.map(a=>({id:a.event_id,stand:a.stand,type:a.is_test?'[TEST] 모의 이상 발생':'원본 이상 라벨 감지',desc:`D${a.dataset_id} · Row ${a.row_no} · 압연력 ${fmt(a.sensors.measured,3)} · 토크 ${fmt(a.sensors.torque,3)}`,time:new Date(a.created_at).toLocaleString('ko-KR'),date:a.created_at,level:'warning'}));
        const notes=data.maintenance.map(a=>({id:'m:'+a.id,stand:a.stand,type:(a.is_test?'[TEST] ':'')+(a.kind==='plan'?'정비 계획':'점검 메모'),desc:`${a.username} · D${a.dataset_id} · Row ${a.row_no} · ${a.content}`,time:new Date(a.created_at).toLocaleString('ko-KR'),date:a.created_at,level:'normal'}));
        setHistory([...alarmRows,...notes].sort((a,b)=>new Date(b.date)-new Date(a.date)));setHistoryError('');
      }catch(e){if(live)setHistoryError('이력 조회 실패 · 자동 재시도 중');}finally{clearTimeout(timeout);busy=false;}
    }
    historyRefresh.current=refresh;refresh();const timer=setInterval(refresh,3000);
    return()=>{live=false;controller?.abort();clearInterval(timer);historyRefresh.current=null;};
  },[user]);
  async function saveRecord(kind,stand,content){
    const key=JSON.stringify([user.username,kind,stand,content.trim()]);
    if(!pendingWrite.current.has(key))pendingWrite.current.set(key,globalThis.crypto?.randomUUID?.()||Date.now()+'-'+Math.random().toString(36).slice(2));
    const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),8000);
    try{
      const r=await apiFetch('/api/history/maintenance',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind,stand,content,request_id:pendingWrite.current.get(key)}),signal:controller.signal});
      if(!r.ok)throw Error('HTTP '+r.status);pendingWrite.current.delete(key);historyRefresh.current?.();
    }finally{clearTimeout(timeout);}
  }

  const [notify,setNotify]=useState(()=>{try{return localStorage.getItem('cg-notify')!=='false'}catch{return true}});
  const notifyRef=useRef(notify);
  useEffect(()=>{notifyRef.current=notify;try{localStorage.setItem('cg-notify',String(notify))}catch{}if(!notify)setPopups([]);},[notify]);
  const [alarms,setAlarms]=useState([]);
  const [readIds,setReadIds]=useState([]);
  const [popups,setPopups]=useState([]);
  const [alarmOpen,setAlarmOpen]=useState(false);
  const [alarmGap,setAlarmGap]=useState(false);
  const [soundEvents,setSoundEvents]=useState([]);
  const clearSoundEvents=()=>setSoundEvents([]);
  const soundActive=soundEvents.some(a=>!readIds.includes(a.id));
  const sound=useAlarmSound(user,soundActive);

  const unread=alarms.filter(a=>!readIds.includes(a.id)).length;
  const [alarmActionError,setAlarmActionError]=useState('');
  async function alarmWrite(path,body){
    const controller=new AbortController(), timeout=setTimeout(()=>controller.abort(),8000);
    try{const r=await apiFetch('/api/history/alarms/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:controller.signal});if(!r.ok){const j=await r.json().catch(()=>({}));throw Error(j.detail||'HTTP '+r.status);}historyRefresh.current?.();return await r.json();}finally{clearTimeout(timeout);}
  }
  const markRead=async id=>{try{await alarmWrite('action',{event_id:id,action:'ack'});setReadIds(old=>old.includes(id)?old:[...old,id]);setPopups(old=>old.filter(a=>a.id!==id));setAlarmActionError('');}catch(e){setAlarmActionError('경보 확인 실패: '+e.message);}};
  const markAll=async()=>{for(const a of alarms.filter(a=>!readIds.includes(a.id)))await markRead(a.id);};
  const openAlarm=a=>{markRead(a.id);selectOverview(a.stand);setTab('dashboard');setAlarmOpen(false);setMobileMoreOpen(false);window.scrollTo(0,0);};
  const clearAlarms=()=>{clearSoundEvents();setAlarms([]);setReadIds([]);setPopups([]);setAlarmOpen(false);setAlarmGap(false);};

  const [apiStatus, setApiStatus] = useState('수신 대기');
  const [lastReceived,setLastReceived]=useState(null);
  const [connectionError,setConnectionError]=useState('');
  const connected=['DB 재생 중','일시정지','재생 완료'].includes(apiStatus);
  const [healthEvents,setHealthEvents]=useState([]);
  const healthPrevious=useRef(null);
  useEffect(()=>{
    if(!user){healthPrevious.current=null;setHealthEvents([]);return;}
    const state=connected?'ok':apiStatus==='재연결 중'?'down':null;
    if(!state)return;
    const previous=healthPrevious.current;
    if(state!==previous&&(state==='down'||previous==='down')){
      setHealthEvents(old=>[{time:Date.now(),state,detail:state==='down'?connectionError:'데이터 수신 복구'},...old].slice(0,100));
    }
    healthPrevious.current=state;
  },[user,connected,apiStatus,connectionError]);
  const [note, setNote] = useState('');
  const isAdmin = user?.isAdmin === true;
  const active = stands.find(s => s.id === overviewSelected) || null;
  const risky = stands.filter(s => s.status === 'warning').length;
  const pending = stands.filter(s => s.status === 'pending').length;
  const [dataset,setDataset]=useState(1);
  const [interval,setIntervalMs]=useState(1000);
  const [samples,setSamples]=useState([]);
  const [rowNo,setRowNo]=useState(0);
  const seen=useRef({session:null,row:0,labels:null});
  const avgRul='—';
  async function replayControl(action,fields={}){
    if(!isAdmin || controlBusy || !connected) return;
    setControlBusy(true);setControlError('');
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),8000);
    try{
      const res=await apiFetch('/api/replay/control',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,...fields}),signal:controller.signal});
      if(!res.ok) throw new Error(`HTTP ${res.status}`);
      const state=await res.json();
      setDataset(state.dataset_id);setIntervalMs(state.interval_ms);setRunning(state.running);
    }catch(e){setControlError(`제어 실패: ${e.message}`);}
    finally{clearTimeout(timeout);setControlBusy(false);}
  }
  useEffect(()=>{
    if(!user) return;
    let cancelled=false,timer,controller,inFlight=false;
    async function tick(){
      if(cancelled || inFlight) return;
      inFlight=true;
      let delay=250;
      controller=new AbortController();
      const timeout=setTimeout(()=>controller.abort(),8000);
      try{
        const res=await apiFetch('/api/replay/current',{signal:controller.signal,cache:'no-store'});
        if(!res.ok) throw new Error(`HTTP ${res.status}`);
        const json=await res.json();
        if(cancelled) return;
        if(!Array.isArray(json.stands)||json.stands.length!==5||!Array.isArray(json.samples)||!json.session_id) throw new Error('응답 형식 불일치');
        const normalize=ss=>ss.map(s=>({...s,status:s.anomaly_label?'warning':'normal'}));
        const sampleWindow=json.samples.map(r=>({...r,stands:normalize(r.stands)}));
        const current=normalize(json.stands);
        const result=collectAlerts(seen.current,{...json,stands:current,samples:sampleWindow});
        const {fresh,gap}=result;
        const states=new Map((json.alarm_states||[]).map(a=>[a.event_id,a]));
        const canonical=a=>{if(states.has(a.id))return a;if(!a.is_test&&current.some(t=>t.id===a.stand&&t.anomaly_label)){const id=json.active_alarm_ids?.[a.stand];if(id)return {...a,id,row:Number(id.split(':').at(-2))};}return null;};
        const valid=a=>a&&states.has(a.id)&&!states.get(a.id).deleted_at;
        const unique=items=>items.map(canonical).filter(valid).filter((a,i,arr)=>arr.findIndex(t=>t.id===a.id)===i);
        const events=unique(result.events),popup=unique(result.popup).filter(a=>states.get(a.id).status==='unread');
        const acknowledged=[...states.values()].filter(a=>a.status!=='unread'||a.deleted_at).map(a=>a.event_id);
        if(fresh){setReadIds(acknowledged);setPopups([]);setAlarmGap(false);}else{setReadIds(old=>[...new Set([...old,...acknowledged])]);setPopups(old=>old.filter(a=>!acknowledged.includes(a.id)));}
        setAlarms(old=>old.filter(a=>!states.get(a.id)?.deleted_at));
        if(gap)setAlarmGap(true);
        if(fresh||events.length){
          const newest=[...events].reverse();
          setAlarms(h=>[...newest,...(fresh?[]:h)].slice(0,300));
        }
        // Sound follows new, still-active alarms independently of popup preference.
        const stillActive=a=>a.is_test ? `test:${json.fault_test?.id}`===a.id : current.some(s=>s.id===a.stand&&s.anomaly_label===true);
        setSoundEvents(old=>[...(fresh?[]:old).filter(stillActive),...popup.filter(stillActive)].filter((a,i,arr)=>arr.findIndex(b=>b.id===a.id)===i));
        if(notifyRef.current&&popup.length)setPopups(h=>[...popup].reverse().concat(fresh?[]:h).slice(0,5));
        seen.current=result.next;
        setFault(json.fault_test??null);setStands(current.map(s=>json.fault_test?.stand===s.id?{...s,status:'warning',test_active:true}:s));setSamples(sampleWindow);setRowNo(json.row_no);setDataset(json.dataset_id);setIntervalMs(json.interval_ms);setRunning(json.running);
        setLastReceived(Date.now());setConnectionError('');
        setApiStatus(json.running?'DB 재생 중':json.row_no>=json.last_row?'재생 완료':'일시정지');
      }catch(e){if(!cancelled){delay=3000;setConnectionError(e.name==='AbortError'?'응답 시간 초과':e.message);setApiStatus('재연결 중');}}
      finally{clearTimeout(timeout);inFlight=false;if(!cancelled)timer=setTimeout(tick,delay);}
    }
    const wake=()=>{if(!cancelled&&!inFlight){clearTimeout(timer);tick();}};
    const visible=()=>{if(document.visibilityState==='visible')wake();};
    window.addEventListener('online',wake);document.addEventListener('visibilitychange',visible);
    tick();return()=>{cancelled=true;controller?.abort();clearTimeout(timer);window.removeEventListener('online',wake);document.removeEventListener('visibilitychange',visible);};
  },[user]);
  const allowedTabs = ['dashboard','sensors','historical','alerts','rul','reports','settings','export', ...(isAdmin ? ['data','health','users'] : [])];
  useEffect(() => { if (user && !allowedTabs.includes(tab)) setTab('dashboard'); }, [user, tab, isAdmin]);
  const addNote=async()=>{if(noteBusy||!note.trim())return;setNoteBusy(true);setNoteMessage('');try{await saveRecord('note',selected,note);setNote('');setNoteMessage('DB 저장 완료');}catch(e){setNoteMessage('저장 실패: '+e.message);}finally{setNoteBusy(false);}};
  function clearSession(){console.trace('[SteelTrust] clearSession 호출됨');setSession(null,null);sound.stop();setUser(null);setOverviewSelected(null);clearAlarms();setTab('dashboard');setStands(INITIAL);setFault(null);setSamples([]);setHistory([]);setMaintenance([]);setNote('');setNoteMessage('');setRowNo(0);setControlError('');pendingWrite.current.clear();}
  async function logoutAccount(){
    const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),5000);
    try{const r=await apiFetch('/api/auth/logout',{method:'POST',signal:controller.signal});if(!r.ok&&r.status!==401)throw Error('logout');}
    catch{window.alert('서버 로그아웃 확인 실패: 이 기기의 로그인은 종료되지만 서버 세션은 만료 전까지 남을 수 있습니다.');}
    finally{clearTimeout(timeout);clearSession();}
  }
  useEffect(()=>{let active=true;console.log('[SteelTrust] 인증 복구 시작',hasStoredSession());setSessionExpiryHandler(clearSession);async function restoreSession(){if(!hasStoredSession()){console.warn('[SteelTrust] 저장된 토큰 없음');if(active)setAuthChecking(false);return;}try{const response=await apiFetch('/api/auth/me');console.log('[SteelTrust] 인증 응답',response.status);if(!response.ok)throw new Error('인증 실패');const account=await response.json();console.log('[SteelTrust] 사용자 복구 성공',account.username);if(!active)return;setUser(account);}catch(error){console.error('[SteelTrust] 인증 복구 오류',error);if(!active)return;setSession(null,null);setUser(null);}finally{console.log('[SteelTrust] 인증 복구 종료',active);if(active)setAuthChecking(false);}}restoreSession();return()=>{active=false;console.log('[SteelTrust] 인증 복구 effect 종료');};},[]);
  if (authChecking) return <div className="login-page" role="status" aria-live="polite"><div className="login-panel"><p>로그인 상태 확인 중...</p></div></div>;
  if (!user) return <LoginScreen onGesture={sound.unlock} onLogin={(account,token)=>{setSession(token,clearSession);seen.current={session:null,row:0,labels:null};setLastReceived(null);setConnectionError('');setApiStatus('연결 중');clearAlarms();setUser(account);}} theme={theme} onToggleTheme={toggleTheme}/>;
  return <div className="shell">
    <header className="dashboard-header global-header">
      <div className="header-identity"><div className="brand"><div className="brandmark"><img src="/steeltrust.png" alt="SteelTrust" className="steeltrust-logo"/></div><div><strong>ColdGuard <span>AI</span></strong><small>ROLL HEALTH MONITOR</small></div></div><div className="header-db-status"><span className="live-dot" style={{background:apiStatus==='재연결 중'?'#ff697c':['DB 재생 중','일시정지','재생 완료'].includes(apiStatus)?'#53d1ad':'#e7b86d'}}/> <span role="status" title={apiStatus}>{['DB 재생 중','일시정지','재생 완료'].includes(apiStatus)?'DB 연결 정상':apiStatus==='재연결 중'?'DB 재연결 중':apiStatus}</span></div></div>
      <div className="top-right"><button type="button" className="cg-alarm-bell" aria-label={`알림 ${unread}건 미확인`} aria-expanded={alarmOpen} onClick={()=>setAlarmOpen(v=>!v)}><Bell size={18}/>{unread>0&&<span className="cg-alarm-count">{unread>99?'99+':unread}</span>}</button><ThemeToggle theme={theme} onToggle={toggleTheme} iconOnly/><button className="logout-button header-logout" aria-label="로그아웃" title="로그아웃" onClick={logoutAccount}><LogOut size={16}/> <span>로그아웃</span></button></div>
    </header>
    {sound.blocked&&sound.enabled&&<div role="status" style={{position:'fixed',bottom:80,right:12,zIndex:1000,maxWidth:'calc(100vw - 24px)'}}><button className="btn primary" onClick={()=>sound.unlock(user.username)}>경보음 재생 허용</button></div>}
    {alarmOpen&&<section className="cg-alarm-inbox" aria-label="실시간 경보 알림"><div className="cg-alarm-head"><strong>경보 알림 · {unread}건 미확인</strong><button type="button" className="cg-alarm-close" aria-label="알림 목록 닫기" onClick={()=>setAlarmOpen(false)}><X size={18}/></button></div><small>원본 이상 라벨 및 [TEST] 모의 경보 · 현재 재생 세션 · 서버 공통 확인 상태</small>{alarmActionError&&<p role="alert">{alarmActionError}</p>}{alarmGap&&<p className="cg-alarm-gap">수신 중단 구간의 일부 경보가 누락될 수 있습니다.</p>}<div className="cg-alarm-actions"><button className="textbutton" onClick={markAll}>모두 확인</button><button className="textbutton" onClick={()=>{setAlarmOpen(false);setTab('alerts');}}>전체 이력 →</button></div><div className="cg-alarm-list">{!alarms.length&&<p>수신된 경보 알림이 없습니다.</p>}{alarms.map(a=><div className={'cg-alarm-item '+(!readIds.includes(a.id)?'unread':'')} key={a.id}><strong>{a.stand} · {a.type}</strong><small>Dataset {a.dataset} · Row {a.row.toLocaleString()} · 수신 {new Date(a.detectedAt).toLocaleTimeString('ko-KR')}</small><small>{a.desc}</small><div className="cg-alarm-actions"><button className="textbutton" onClick={()=>openAlarm(a)}>설비 보기</button><button className="textbutton" disabled={readIds.includes(a.id)} onClick={()=>markRead(a.id)}>{readIds.includes(a.id)?'확인됨':'확인'}</button></div></div>)}</div></section>}
    {notify&&!alarmOpen&&popups.length>0&&<div className="cg-alarm-toast-stack" aria-live="polite">{popups.slice(0,2).map(a=><div className="cg-alarm-toast" key={a.id}><div className="cg-alarm-head"><strong><AlertTriangle size={17}/> {a.stand} · {a.type}</strong><button type="button" className="cg-alarm-close" aria-label="팝업 닫기" onClick={()=>setPopups(h=>h.filter(t=>t.id!==a.id))}><X size={18}/></button></div><small>Dataset {a.dataset} · Row {a.row.toLocaleString()} · 수신 {new Date(a.detectedAt).toLocaleTimeString('ko-KR')}</small><small>{a.desc}</small><div className="cg-alarm-actions"><button className="textbutton" onClick={()=>openAlarm(a)}>설비 보기</button><button className="textbutton" onClick={()=>markRead(a.id)}>알림 확인</button></div></div>)}</div>}
    <aside className="sidebar">
      <div className="side-label">MONITORING</div>
      <button className={'nav '+(tab==='dashboard'?'on':'')} onClick={()=>setTab('dashboard')}><Gauge size={18}/> 통합 모니터링</button>
      <button className={'nav '+(tab==='sensors'?'on':'')} onClick={()=>setTab('sensors')}><Activity size={18}/> 실시간 센서 분석</button>
      <button className={'nav '+(tab==='alerts'?'on':'')} onClick={()=>setTab('alerts')}><AlertTriangle size={18}/> 경보 및 조치 이력 {unread>0&&<span className="navcount" aria-label={`미확인 경보 ${unread}건`}>{unread>99?'99+':unread}</span>}</button>
      <button className={'nav '+(tab==='rul'?'on':'')} onClick={()=>setTab('rul')}><Clock3 size={18}/> RUL 예측 관리</button>
      <div className="side-label cg-side-sub">ANALYTICS</div>
      <button className={'nav '+(tab==='historical'?'on':'')} onClick={()=>{setHistoricalInitial(null);setTab('historical')}}><Clock3 size={18}/> 과거 데이터 분석</button>
      <button className={'nav '+(tab==='reports'?'on':'')} onClick={()=>setTab('reports')}><BarChart3 size={18}/> 분석 리포트</button>
      <button className={'nav '+(tab==='export'?'on':'')} onClick={()=>setTab('export')}><Database size={18}/> 데이터 내보내기</button>
      <div className="side-label cg-side-sub">SYSTEM</div>
      {isAdmin && <button className={'nav '+(tab==='data'?'on':'')} onClick={()=>setTab('data')}><Database size={18}/> 데이터 관리</button>}
      {isAdmin && <button className={'nav '+(tab==='users'?'on':'')} onClick={()=>setTab('users')}><UserRound size={18}/> 사용자 관리</button>}
      {isAdmin && <button className={'nav '+(tab==='health'?'on':'')} onClick={()=>setTab('health')}><ShieldCheck size={18}/> 시스템 상태 진단</button>}
      <button className={'nav '+(tab==='settings'?'on':'')} onClick={()=>setTab('settings')}><Settings size={18}/> {isAdmin ? '시스템 설정' : '개인 화면 설정'}</button>
      <div className="sidebar-bottom"><div className="signed-user"><UserRound size={16}/><span><strong>{user.role}</strong><small>{user.username}</small></span></div><Database size={16}/> TCM 시뮬레이션<br/><span>실제 설비 데이터 아님</span></div>
    </aside>
    <nav className="mobile-bottom-nav" aria-label="모바일 메뉴">
      {[
        ['dashboard','홈',House],['sensors','센서',Activity],['alerts','경보',AlertTriangle],
        ['rul','RUL',Clock3],['reports','리포트',BarChart3]
      ].map(([page,label,Icon])=><button key={page} type="button" className={tab===page?'active':''} aria-current={tab===page?'page':undefined} onClick={()=>{setTab(page);setMobileMoreOpen(false);window.scrollTo(0,0);}}><Icon size={19}/><span>{label}</span>{page==='alerts' && unread>0 && <span className="mobile-alert-count" aria-label={`미확인 경보 ${unread}건`}>{unread>99?'99+':unread}</span>}</button>)}
      <button type="button" className={mobileMoreOpen||tab==='settings'||tab==='data'||tab==='historical'||tab==='health'||tab==='export'||tab==='users'?'active':''} aria-expanded={mobileMoreOpen} onClick={()=>setMobileMoreOpen(o=>!o)}><MobileMenu size={19}/><span>더보기</span></button>
    </nav>
    {mobileMoreOpen && <div className="mobile-more-menu">
      <button type="button" onClick={()=>{setHistoricalInitial(null);setTab('historical');setMobileMoreOpen(false);window.scrollTo(0,0);}}><Clock3 size={17}/>과거 데이터 분석</button>
      <button type="button" onClick={()=>{setTab('export');setMobileMoreOpen(false);window.scrollTo(0,0);}}><Database size={17}/>데이터 내보내기</button>
      {isAdmin && <button type="button" className={tab==='data'?'active':''} onClick={()=>{setTab('data');setMobileMoreOpen(false);window.scrollTo(0,0);}}><Database size={17}/>데이터 관리</button>}
      {isAdmin && <button type="button" onClick={()=>{setTab('users');setMobileMoreOpen(false);window.scrollTo(0,0);}}><UserRound size={17}/>사용자 관리</button>}
      {isAdmin && <button type="button" onClick={()=>{setTab('health');setMobileMoreOpen(false);window.scrollTo(0,0);}}><ShieldCheck size={17}/>시스템 상태 진단</button>}
      <button type="button" className={tab==='settings'?'active':''} onClick={()=>{setTab('settings');setMobileMoreOpen(false);window.scrollTo(0,0);}}><Settings size={17}/>{isAdmin?'시스템 설정':'개인 화면 설정'}</button>
      <button type="button" onClick={()=>setMobileMoreOpen(false)}>닫기</button>
    </div>}
    <main>
      <div className="breadcrumb page-breadcrumb">COLD ROLLING MILL <ChevronRight size={14}/> <strong>{NAV_TITLES[tab]}</strong></div>
      <div className={"content"+(tab==='dashboard'?" overview-content":"")}>
        <div className="heading"><div><div className="eyebrow">OPERATIONAL OVERVIEW</div><h1>{tab==='dashboard'?'작업롤 상태 모니터링':tab==='alerts'?'경보 및 조치 기록':tab==='reports'?'모델 성능 리포트':NAV_TITLES[tab]}</h1><p>5-Stand Tandem Cold Mill · 코일 단위 작업롤 판정 및 계획 교체 RUL</p></div></div>
        <div className="notice"><ShieldCheck size={17}/><span>공통 재생 · Dataset {dataset} · Row {rowNo||'—'} · 이상 상태는 원본 라벨이며 모델 예측이 아닙니다. 단위는 원본 기준이며 재생 간격은 실제 측정 주기가 아닙니다.</span></div>

        {fault && <div className="notice" role="status" style={{borderColor:'#e7b86d',marginBottom:12}}><AlertTriangle size={17}/><span><strong>[TEST] {fault.stand} 모의 이상 {connected?'진행 중':'마지막 수신 상태'}</strong> · 원본 DB 및 센서 수치 변경 없음{fault.remaining_ms!=null?` · 남은 시간 약 ${Math.ceil(fault.remaining_ms/1000)}초`:' · 수동 해제'}</span></div>}
        {!connected && <div className="notice" role="status" style={{borderColor:'#e7b86d',marginBottom:12,overflowWrap:'anywhere'}}><AlertTriangle size={17}/><span><strong>{apiStatus==='재연결 중'?'데이터 수신 중단 · 자동 재연결 중':'서버 연결 중'}</strong> · {lastReceived?`마지막 정상 수신: ${new Date(lastReceived).toLocaleTimeString('ko-KR')} (아래 값은 이전 데이터)`:'아직 수신된 데이터 없음'}{connectionError?` · ${connectionError} · 3초 간격 재시도`:''}</span></div>}

        {tab==='dashboard' && <>
          <div className="metric-row">
            <div className="metric metric-card metric-card--stands"><div className="metric-icon"><Layers3 size={19}/></div><div className="metric-copy"><span>모니터링 스탠드</span><strong>05 <small>개</small></strong><em>5-Stand Tandem</em></div></div>
            <div className="metric metric-card metric-card--alert"><div className="metric-icon"><AlertTriangle size={19}/></div><div className="metric-copy"><span>{fault?'이상 표시 (TEST 포함)':'라벨 이상'}</span><strong className="danger">0{risky} <small>건</small></strong><em>{fault?'원본 라벨 + 모의 상태':'원본 라벨 기준'}</em></div></div>
            <div className="metric metric-card metric-card--pending"><div className="metric-icon"><Database size={19}/></div><div className="metric-copy"><span>미수신</span><strong className="amber">0{pending} <small>건</small></strong><em>데이터 수신 대기</em></div></div>
            <div className="metric metric-card metric-card--rul"><div className="metric-icon"><Gauge size={19}/></div><div className="metric-copy"><span>평균 RUL</span><strong>{avgRul} <small>코일</small></strong><em>모델 연동 예정</em></div></div>
          </div>
          <div className="overview-twin-grid"><StandScene3D stands={stands} selected={overviewSelected} onSelect={selectOverview} theme={theme} running={running} connected={connected}/>
            <section className="panel overview-diagnostics"> <div className="panel-title"><div><span className="eyebrow">ROLL DIAGNOSTICS</span><h2>{overviewSelected || "스탠드 미선택"} · 상세 근거</h2></div>{active && <span className={'status '+active.status}><i/>{active.test_active?'[TEST] 모의 이상':STATUS[active.status]}</span>}</div>
              <div className="detail-metrics">{SENSORS.map(([k,l])=><div key={k}><small>{l}</small><strong>{fmt(active?.[k],3)}</strong></div>)}</div>
              <div className="hint"><Activity size={18}/><div><strong>원본 데이터 상태</strong><p>{!active?'3D 설비에 마우스를 올리거나 터치하세요.':active.test_active?'[TEST] 모의 이상입니다. 원본 라벨 및 센서 값은 변경하지 않았습니다.':active.status==='pending'?'데이터 수신 대기 중입니다. 연결 상태를 확인하세요.':active.anomaly_label?'원본 작업롤 이상 라벨이 True입니다. 모델 판정은 아직 제공되지 않습니다.':'원본 작업롤 이상 라벨이 False입니다. 실제 설비 정상 판정은 아닙니다.'}</p></div></div>
              <div className="detail-footer"><span>예상 하중: <b>미산출</b></span><span>잔차 z: <b>미산출</b></span><span>RUL: <b>미산출</b></span></div>
            </section></div>
          <div className="section-head"><h2>스탠드별 작업롤 상태</h2><span>3D 설비에서 선택된 스탠드를 강조합니다</span></div>
          <div className="stand-grid">{stands.map(s=><article key={s.id} style={{cursor:"default",transform:"none"}} className={'stand-card overview-status-card '+s.status+(s.id===overviewSelected?' selected':'')}><div className="stand-top"><strong>{s.id}</strong><span className={'status '+s.status}><i/>{s.test_active?'[TEST] 모의 이상':STATUS[s.status]}</span></div><small>{s.roll??'롤 ID 미확정'}</small><div className="stand-center"><span>불량 확률</span><strong>{s.prob==null?'미산출':`${fmt(s.prob*100,2)}%`}</strong></div><div className="bar"><i style={{width:`${s.prob==null?0:Math.max(2,s.prob*100)}%`}}/></div><SparkLine active={s.status==='warning'} values={samples.map(r=>r.stands.find(t=>t.id===s.id)?.measured).filter(Number.isFinite)}/><div className="stand-foot"><span>예측 RUL</span><strong>{s.rul===null?'미산출':`${s.rul} 코일`}</strong></div></article>)}</div>
            <section className="panel"><div className="panel-title"><div><span className="eyebrow">LATEST EVENTS</span><h2>최근 경보 이력</h2></div><button className="textbutton" onClick={()=>setTab('alerts')}>전체 보기 →</button></div><div className="events">{history.slice(0,4).map((e,i)=><div className="event" key={i}><span className={'event-icon '+e.level}><AlertTriangle size={16}/></span><div><strong>{e.stand} · {e.type}</strong><p>{e.desc}</p></div><time>{e.time}</time></div>)}</div></section>
        </>}
        {tab==='export' && <DataExport isAdmin={isAdmin} dataset={dataset} rowNo={rowNo}/>}
        {tab==='users' && isAdmin && <AdminUsers user={user}/>}
        {tab==='health' && isAdmin && <SystemHealth connected={connected} apiStatus={apiStatus} lastReceived={lastReceived} connectionError={connectionError} dataset={dataset} rowNo={rowNo} events={healthEvents}/>}
        {tab==='historical' && <HistoricalAnalysis initial={historicalInitial}/>}
        {tab==='sensors' && <SensorPage stands={stands} selected={selected} setSelected={setSelected} samples={samples} dataset={dataset}/>}
        {tab==='rul' && <RulPage stands={stands} selected={selected} setSelected={setSelected} isAdmin={isAdmin} maintenance={maintenance} saveRecord={saveRecord}/>}
        {tab==='data' && isAdmin && <DataPage/>}
        {tab==='settings' && <SettingsPage theme={theme} onToggleTheme={toggleTheme} user={user} notify={notify} setNotify={setNotify} soundSettings={<section className="panel cg-block"><span className="eyebrow">ALARM SOUND</span><h2>경보음 설정</h2><div className="cg-setting"><div><strong>경보음 활성화</strong><p>신규 이상 및 [TEST] 경보 · 기기별 설정</p></div><input type="checkbox" checked={sound.enabled} onChange={e=>sound.setEnabled(e.target.checked)}/></div><div className="cg-setting"><div><strong>경보음 볼륨 · {sound.volume}%</strong><p>일부 모바일에서는 기기 미디어 볼륨을 사용합니다.</p></div><input aria-label="경보음 볼륨" type="range" min="0" max="100" step="5" value={sound.volume} disabled={!sound.enabled} onChange={e=>sound.setVolume(Number(e.target.value))} style={{width:'min(42%, 220px)',height:24}}/></div><div className="cg-setting"><div><strong>alarm.mp3</strong><p>미리 듣기는 최대 5초 · 실제 경보 우선</p></div><button className="btn ghost" disabled={!sound.enabled||soundActive} onClick={sound.preview}>{sound.previewing?'미리 듣기 중지':'미리 듣기'}</button></div>{sound.blocked&&<div className="notice" role="status"><span>자동 재생이 제한되었습니다. <button className="textbutton" onClick={()=>sound.unlock(user.username)}>경보음 재생 허용</button></span></div>}</section>} replaySettings={<><section className="panel cg-block"><span className="eyebrow">ADMIN · DB REPLAY</span><h2>시뮬레이션 설정</h2><p className="cg-muted">모든 접속자가 공유하는 서버 재생 설정입니다. 실제 설비 운전에는 영향을 주지 않습니다. 관리자 권한이 필요합니다.</p><div className="cg-setting"><div><strong>데이터셋</strong><p>변경 시 첫 행부터 자동 재생</p></div><select aria-label="데이터셋" style={{width:'min(42%, 220px)',margin:0}} value={dataset} disabled={controlBusy||!connected} onChange={e=>replayControl('dataset',{dataset_id:Number(e.target.value)})}>{[1,2,3,4,5,6].map(n=><option key={n} value={n}>Dataset {n}</option>)}</select></div><div className="cg-setting"><div><strong>재생 간격</strong><p>실제 측정 주기와 무관</p></div><select aria-label="재생 간격" style={{width:'min(42%, 220px)',margin:0}} value={interval} disabled={controlBusy||!connected} onChange={e=>replayControl('interval',{interval_ms:Number(e.target.value)})}>{[250,500,1000,3000].map(n=><option key={n} value={n}>{n/1000}초</option>)}</select></div><div className="cg-setting"><strong>공통 재생 방식</strong><b>서버 동기화</b></div><div className="cg-setting"><strong>현재 데이터 위치</strong><b>Row {rowNo||'—'}</b></div><div className="cg-setting"><strong>재생 상태</strong><span role="status" style={{overflowWrap:'anywhere',minWidth:0}}>{apiStatus}</span></div><div className="heading-actions" style={{marginTop:16,flexWrap:'wrap'}}><button className="btn ghost" disabled={controlBusy||!connected} onClick={()=>replayControl('reset')}><RefreshCcw size={15}/> 초기화</button><button className="btn primary" disabled={controlBusy||!connected} onClick={()=>replayControl(running?'pause':'resume')}><Play size={15}/> {running?'일시정지':'데이터 재생'}</button></div>{controlError&&<p role="alert" className="danger">{controlError}</p>}</section><section className="panel cg-block"><span className="eyebrow">ADMIN · FAULT INJECTION</span><h2>경보 시뮬레이션 테스트</h2><p className="cg-muted">모든 기기에 공유되는 모의 이상입니다. 원본 DB, 센서 값, 실제 이상 라벨 및 모델 결과는 변경하지 않습니다. 데이터셋 변경 또는 초기화 시 자동 종료됩니다.</p><div className="cg-setting"><strong>대상 스탠드</strong><select aria-label="테스트 스탠드" style={{width:'min(42%, 220px)',margin:0}} disabled={!!fault||controlBusy||!connected} value={testStand} onChange={e=>setTestStand(e.target.value)}>{['S1','S2','S3','S4','S5'].map(v=><option key={v}>{v}</option>)}</select></div><div className="cg-setting"><strong>이상 유지 시간</strong><select aria-label="테스트 유지 시간" style={{width:'min(42%, 220px)',margin:0}} disabled={!!fault||controlBusy||!connected} value={testDuration} onChange={e=>setTestDuration(e.target.value)}>{['5','10','30','manual'].map(v=><option key={v} value={v}>{v==='manual'?'수동 해제':v+'초'}</option>)}</select></div><div className="cg-setting"><strong>테스트 상태</strong><b>{fault?`[TEST] ${fault.stand} 진행 중`:'대기'}</b></div><div className="heading-actions" style={{marginTop:16,flexWrap:'wrap'}}><button className="btn primary" disabled={!!fault||controlBusy||!connected} onClick={()=>replayControl('fault_start',{stand:testStand,duration_sec:testDuration==='manual'?null:Number(testDuration)})}><AlertTriangle size={15}/> 강제 이상 발생</button><button className="btn ghost" disabled={!fault||controlBusy||!connected} onClick={()=>replayControl('fault_stop')}><RefreshCcw size={15}/> 테스트 해제</button></div>{controlError&&<p role="alert" className="danger">{controlError}</p>}</section></>}/>}
        {tab==='alerts' && <div className="cg-page-stack"><AlarmHistory user={user} connected={connected} fault={fault} write={alarmWrite} fmt={fmt} onAnalyze={openHistorical}/><section className="panel"><h2>최근 점검·정비 이력</h2>{historyError&&<p role="status">{historyError}</p>}<div className="events">{history.filter(e=>e.level==='normal').map(e=><div className="event" key={e.id}><div><strong>{e.stand} · {e.type}</strong><p>{e.desc}</p></div><time>{e.time}</time></div>)}</div></section><section className="panel"><div className="panel-title"><h2>점검 결과 기록</h2></div><label className="form-label">대상 스탠드</label><select value={selected} onChange={e=>setSelected(e.target.value)}>{stands.map(s=><option key={s.id} value={s.id}>{s.id} · {s.roll}</option>)}</select><label className="form-label">작업자 메모</label><textarea rows="5" value={note} onChange={e=>setNote(e.target.value)} placeholder="예: S4 작업롤 표면 점검 진행, 추가 확인 필요"/><button className="btn primary" disabled={noteBusy||!note.trim()} onClick={addNote}>DB 메모 기록</button><p role="status">{noteMessage}</p><p className="disclaimer">PostgreSQL에 저장되며 다른 기기에서도 조회됩니다. 인증된 계정으로 기록됩니다.</p></section></div>}
        {tab==='reports' && <><div className="report-grid">{MOCK_REPORT.map(r=><div className="report-card" key={r[0]}><span>{r[0]}</span><strong>{r[1]}</strong><small>{r[2]}</small></div>)}</div><section className="panel report-notes"><h2>검증 결과 읽기</h2><p>보고된 수치는 기획안 v5의 <b>검증 데이터 5번</b> 기준입니다. 이 화면은 실시간 재계산 결과가 아니며 최종 성능은 규칙을 고정한 뒤 시험 데이터 6번으로 확인해야 합니다.</p><div className="report-progress"><div><span>불량 롤 감지율</span><strong>93% / 목표 85%</strong></div><div className="bar"><i style={{width:'93%'}}/></div></div><div className="report-progress"><div><span>줄인 불량 코일</span><strong>75% / 목표 60%</strong></div><div className="bar"><i style={{width:'75%'}}/></div></div></section></>}
        <footer>ColdGuard AI · SteelTrust · 프로토타입</footer>
      </div>
    </main>
  </div>
}

createRoot(document.getElementById('root')).render(<App/>);
