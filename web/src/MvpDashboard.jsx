/*
 * ColdGuard Ai 대시보드 본체 (main.jsx → MvpDashboard)
 *
 * [화면 구성]
 *   Login                 : 로그인 화면 (시연 계정 빠른 선택)
 *   MvpDashboard          : 로그인 후 전체 화면. 헤더(알림·테마) + 사이드바(탭) + 본문(탭별 화면)
 *   EquipmentMonitorPanel : 메인의 3D 설비 + 카메라 패널 (보기 방식 전환)
 *   EquipmentCameraPanel  : 설비 카메라(HLS 영상) + 가동 감지 상태
 *   ReplayPanel           : 공통 데이터 재생 조작 (재생·배속·이동)
 *   AlarmTable / AlarmActions / AlarmDetail : 경보 목록·조치 입력·상세 모달
 *
 * [데이터 갱신 주기]
 *   - /api/replay  : 1초마다 (재생 위치가 1초에 1코일씩 오르는 것을 그대로 보여 주려고)
 *   - /api/health, /api/alarms, /api/camera/status, (반장) /api/approvals/pending : 3초마다
 *   - 브라우저 탭이 숨겨지면 재생 위치 조회는 쉰다
 *
 * [렌더링 최적화]
 *   1초마다 재생 위치가 바뀌어 화면 전체가 다시 그려지므로, 무거운 계산(스탠드 요약·표)은
 *   useMemo / React.memo로 '경보 목록이 실제로 바뀌었을 때만' 다시 하도록 했다.
 */
import React, {memo, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Activity, AlertTriangle, BarChart3, Bell, ClipboardList, Settings, Users, BellRing, Camera, CirclePause, CirclePlay, Database, Eye, EyeOff, KeyRound, LogOut, Moon, RefreshCw, Search, ShieldCheck, Sun, UserCheck, Video, VideoOff, Volume2, VolumeX, Wrench, X} from 'lucide-react';
import { useAlarmSound } from './useAlarmSound.js';
import ReportsPanel from './ReportsPanel.jsx';
import {AccountsPanel, ApprovalHistory, DemoScenarios, HandoverPanel, LifecycleTimeline, MethodCompare, SettingsPanel} from './ExtraPanels.jsx';
import {usePushRoute} from './PushSettings.jsx';
import './apiMvp.css';
import StandScene3D from './StandScene3D.jsx';
import './industrialUI.css';
import './coldguard.css';

const API = '/api';
const CAM_HLS_DEFAULT = '/cam/index.m3u8';
const CAMERA_RETRY_MS = 60000;   // 카메라 API가 없다고(404 등) 답하면 이 시간 동안은 다시 묻지 않는다
// 화면 표시용 한글 이름표 (서버 값 → 한글)
const DOMAIN_LABEL = {workroll:'작업롤', bearing:'베어링', electrical:'전기', reduction:'압하'};
const DECISION_LABEL = {normal:'정상', watch:'관찰', inspect:'점검', hold:'판정 보류 (신규 제품)'};
const STATUS_LABEL = {open:'미확인', acknowledged:'확인 완료', in_progress:'조치 중', done:'조치 완료'};
const ACTION_LABEL = {acknowledge:'확인', inspect_start:'점검 시작', replace_request:'교체 요청', resolve:'조치 완료', false_alarm:'정상·오판'};
const REPORT_LABELS = {DOMAIN_LABEL, DECISION_LABEL, STATUS_LABEL, ACTION_LABEL};
// 남은 코일 수(RUL): 서버가 판정 요약·롤 정보 중 어디에 담아도 표시
const rulOf = a => {
  const v = a?.summary?.rul ?? a?.summary?.remaining_coils ?? a?.roll?.rul ?? a?.roll?.remaining_coils;
  const n = Number(v);
  return v == null || v === '' || !Number.isFinite(n) ? null : n;
};
const ROLE_LABEL = {operator:'운전원', engineer:'분야 담당', lead:'분야 반장', manager:'공장 관리자', admin:'시스템 관리자', viewer:'조회자'};
// 탭 이름 → 페이지 제목. 주소창 해시(#st/탭이름)로 들어올 수 있는 탭도 이 목록으로 제한한다
const TAB_TITLE = {
  overview:'통합 모니터링', stands:'스탠드별 상세', alarms:'경보 및 조치 이력', approvals:'교체 요청 승인',
  quality:'데이터 품질 모니터링', rolls:'작업롤 참조 현황', camera:'설비 카메라 실시간 보기',
  reports:'분석 산출물', handover:'근무 교대 인수인계', settings:'알림 설정', accounts:'계정 관리',
};
const ALLOWED_TABS = new Set(Object.keys(TAB_TITLE));
const REMEMBER_USER_KEY = 'coldguard-remember-username';
const SESSION_BOOT_KEY = 'coldguard-session-boot';
const LOGO_MARK = import.meta.env.BASE_URL + 'steeltrust_mark.png';           // 라이트 모드용 (원본 색)
const LOGO_MARK_DARK = import.meta.env.BASE_URL + 'steeltrust_mark_dark.png'; // 다크 모드용 (밝게 보정)
const LOGO_FULL = import.meta.env.BASE_URL + 'steeltrust_l2.png';

/*
 * 서버 실행 단위 식별자.
 * vite.config.js 의 define 에 __CG_BOOT_ID__ 를 넣으면 `npm run dev` 를 새로 실행할 때마다 값이 바뀝니다.
 * 저장된 값과 다르면 이전 실행에서 만든 로그인 세션을 종료하고 로그인 화면을 보여줍니다.
 */
/* global __CG_BOOT_ID__ */
const BOOT_ID = typeof __CG_BOOT_ID__ !== 'undefined' ? String(__CG_BOOT_ID__) : null;
const readBootId = () => { try { return localStorage.getItem(SESSION_BOOT_KEY); } catch { return null; } };
const writeBootId = () => { try { if (BOOT_ID) localStorage.setItem(SESSION_BOOT_KEY, BOOT_ID); } catch {} };
const clearBootId = () => { try { localStorage.removeItem(SESSION_BOOT_KEY); } catch {} };

// 로그인 화면의 '계정 빠른 선택' 목록 (비밀번호는 .env의 SEED_USER_PASSWORD)
const DEMO_ACCOUNTS = [
  {id:'operator01', role:'operator', domain:null, label:'운전원 (전 분야 1차 확인)', group:'운전·관리'},
  {id:'workroll01', role:'engineer', domain:'workroll', label:'작업롤 담당 (롤샵)', group:'분야 담당'},
  {id:'bearing01', role:'engineer', domain:'bearing', label:'베어링 담당 (기계정비)', group:'분야 담당'},
  {id:'electrical01', role:'engineer', domain:'electrical', label:'전기 담당 (전기정비)', group:'분야 담당'},
  {id:'reduction01', role:'engineer', domain:'reduction', label:'압하 담당 (공정기술)', group:'분야 담당'},
  {id:'workroll_lead01', role:'lead', domain:'workroll', label:'작업롤 반장 (교체 승인)', group:'분야 반장'},
  {id:'bearing_lead01', role:'lead', domain:'bearing', label:'베어링 반장 (교체 승인)', group:'분야 반장'},
  {id:'electrical_lead01', role:'lead', domain:'electrical', label:'전기 반장 (교체 승인)', group:'분야 반장'},
  {id:'reduction_lead01', role:'lead', domain:'reduction', label:'압하 반장 (교체 승인)', group:'분야 반장'},
  {id:'manager01', role:'manager', domain:null, label:'공장 관리자 (전체 조회·승인)', group:'운전·관리'},
  {id:'admin01', role:'admin', domain:null, label:'시스템 관리자 (계정·재생)', group:'운전·관리'},
];

/**
 * API 호출 공통 함수. 다른 패널(ReportsPanel·ExtraPanels)에도 props로 넘겨 같이 쓴다.
 * - 세션 쿠키를 함께 보내고(credentials), 브라우저 캐시를 쓰지 않는다(항상 최신 값)
 * - 실패하면 서버의 error.message(또는 FastAPI detail)를 담은 Error를 던진다. err.status 로 HTTP 코드 확인
 */
async function api(path, options={}) {
  const {headers: suppliedHeaders, ...requestOptions} = options;
  const headers = new Headers(suppliedHeaders || {});
  if (requestOptions.body && !headers.has('Content-Type')) headers.set('Content-Type','application/json');
  const response = await fetch(`${API}${path}`, {
    ...requestOptions,
    headers,
    credentials:'include',
    cache:'no-store'
  });
  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json')
    ? await response.json().catch(()=>null)
    : await response.text().catch(()=>'');
  if (!response.ok) {
    const detail = typeof data?.detail === 'string'
      ? data.detail
      : Array.isArray(data?.detail)
        ? data.detail.map(item=>item?.msg).filter(Boolean).join(', ')
        : '';
    const message = data?.error?.message || detail || (typeof data === 'string' && data.trim()) || `요청 실패 (HTTP ${response.status})`;
    const error = new Error(message);
    error.status = response.status;
    error.code = data?.error?.code;
    throw error;
  }
  return data ?? {};
}
// 날짜·숫자 표시. toLocaleString()은 부를 때마다 포맷터를 새로 만들어 느리므로,
// 한 번 만든 Intl 포맷터를 재사용한다 (표 한 번 그릴 때 수백 번 불림). 표시 결과는 같다.
const DATE_FMT = new Intl.DateTimeFormat('ko-KR',{year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'numeric',second:'numeric'});
const NUM_FMT = new Intl.NumberFormat('ko-KR',{maximumFractionDigits:4});
const fmtDate = value => {
  if(!value)return '—';
  const date=new Date(value);
  return Number.isNaN(date.getTime())?'—':DATE_FMT.format(date);
};
const fmtNum = value => {
  if(value==null||value===''||!Number.isFinite(Number(value)))return '—';
  return NUM_FMT.format(Number(value));
};
const fmtPct = value => value==null?'—':`${(Number(value)*100).toFixed(2)}%`;   // 0.1234 → "12.34%"

/**
 * 새로 받은 경보 목록이 기존 목록과 '화면상 같은지' 비교.
 * 같으면 기존 배열을 그대로 써서, 3초마다 조회해도 바뀐 게 없으면 표·3D 요약을 다시 그리지 않게 한다.
 * (상태·최신 판정·수정 시각이 같으면 같은 경보로 본다)
 */
const sameAlarmList = (a, b) => {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x.alarm_id !== y.alarm_id || x.status !== y.status || x.updated_at !== y.updated_at
      || x.latest?.judgment_id !== y.latest?.judgment_id) return false;
  }
  return true;
};

// ---------- 권한 확인 ----------
// 서버가 사용자에게 권한 목록(permissions)을 주면 그것을 따르고, 없으면 역할(role)로 판단한다(fallback).
// 화면에서 버튼을 숨기는 용도일 뿐이며, 실제 권한 검사는 서버가 한다.
const domainsFor = user => {
  if (Array.isArray(user?.domains) && user.domains.length) return user.domains;
  if (typeof user?.domain === 'string' && user.domain) return [user.domain];
  return [];
};

const permissionsFor = user => {
  const raw = user?.permissions || user?.role_permissions || [];
  return Array.isArray(raw) ? raw : [];
};

const hasPermission = (user, permKey, fallback) => {
  const perms = permissionsFor(user);
  if (perms.length > 0) {
    return perms.includes(permKey) || perms.includes('*');
  }
  return Boolean(fallback);
};

const canReplay = user => hasPermission(
  user,
  'replay:control',
  ['operator','manager','admin'].includes(user?.role)
);

const canAct = user => hasPermission(
  user,
  'alarm:act',
  ['operator','engineer','lead','manager','admin'].includes(user?.role)
);

const canApprove = user => hasPermission(
  user,
  'replacement:approve',
  ['lead','manager'].includes(user?.role)
);

const canManageUsers = user => hasPermission(
  user,
  'user:manage',
  user?.role === 'admin'
);

const canViewCamera = user => hasPermission(
  user,
  'camera:view',
  Boolean(user?.role)
);

// 카메라 서버가 주는 상태 문자열(여러 표기)을 running / stopped / no_signal 세 가지로 맞춘다
const normalizeCameraState = raw => {
  const value = String(raw?.state || raw?.status || raw?.motion_state || '').toLowerCase();
  if (['running','active','moving','operating','on','가동 중','가동중'].includes(value)) return 'running';
  if (['stopped','idle','paused','off','정지'].includes(value)) return 'stopped';
  return 'no_signal';
};

const CAMERA_STATE_META = {
  running: {label:'가동 중', badgeClass:'ok', desc:'설비 프레임 변화 감지됨 (정상 압연 운전)'},
  stopped: {label:'정지', badgeClass:'warn', desc:'영상 수신 중 · 설비 움직임 정지 상태'},
  no_signal: {label:'신호 없음', badgeClass:'off', desc:'모의 영상 스트림 미수신 또는 대기 중'},
};

// 로고 + 제품명. 다크 모드용 로고가 없으면 라이트 로고로 대신한다
function Brand() {
  return <div className="cg-brand">
    <span className="cg-symbol" aria-hidden="true">
      <img className="cg-mark-light" src={LOGO_MARK} alt="" />
      <img className="cg-mark-dark" src={LOGO_MARK_DARK} alt="" onError={e=>{e.currentTarget.onerror=null;e.currentTarget.src=LOGO_MARK;}} />
    </span>
    <div><b>ColdGuard <em>Ai</em></b><small>SteelTrust · Predictive Maintenance</small></div>
  </div>;
}

function ThemeButton({theme, onClick}) {
  const dark = theme === 'dark';
  const label = dark ? '라이트 모드로 전환' : '다크 모드로 전환';
  return <button type="button" className="cg-theme" aria-label={label} title={label} onClick={onClick}>
    {dark ? <Sun aria-hidden="true"/> : <Moon aria-hidden="true"/>}
  </button>;
}

/**
 * 로그인 화면
 * - '아이디 기억하기'를 켜면 아이디만 localStorage에 저장 (비밀번호는 저장하지 않음)
 * - Caps Lock 감지 경고, 시연 계정 빠른 선택(역할 그룹별 탭)
 */
function Login({onLogin, theme, onTheme}) {
  const [username,setUsername]=useState(()=>{
    try{return localStorage.getItem(REMEMBER_USER_KEY)||'';}catch{return '';}
  });
  const [password,setPassword]=useState('');
  const [rememberId,setRememberId]=useState(()=>{
    try{return Boolean(localStorage.getItem(REMEMBER_USER_KEY));}catch{return true;}
  });
  const [showPassword,setShowPassword]=useState(false);
  const [capsLockOn,setCapsLockOn]=useState(false);
  const [selectedGroup,setSelectedGroup]=useState('전체');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const passwordInputRef=useRef(null);

  const filteredDemoAccounts=useMemo(
    ()=>selectedGroup==='전체'?DEMO_ACCOUNTS:DEMO_ACCOUNTS.filter(acc=>acc.group===selectedGroup),
    [selectedGroup]
  );

  const selectedAccountMeta=useMemo(
    ()=>DEMO_ACCOUNTS.find(acc=>acc.id===username.trim())||null,
    [username]
  );

  function selectDemoAccount(acc) {
    setUsername(acc.id);
    setError('');
    setTimeout(()=>passwordInputRef.current?.focus(),0);
  }

  function handlePasswordKey(e) {
    if (typeof e.getModifierState === 'function') {
      setCapsLockOn(Boolean(e.getModifierState('CapsLock')));
    }
  }

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    const trimmedUser=username.trim();
    if (!trimmedUser || !password) {
      setError('계정 아이디와 비밀번호를 모두 입력하세요.');
      return;
    }
    setBusy(true); setError('');
    try {
      const result = await api('/auth/login',{method:'POST',body:JSON.stringify({username:trimmedUser,password})});
      try {
        if (rememberId) localStorage.setItem(REMEMBER_USER_KEY, trimmedUser);
        else localStorage.removeItem(REMEMBER_USER_KEY);
      } catch {}
      writeBootId();
      onLogin(result?.user || result?.account || result);
    } catch(err) {
      if (err.status === 401) setError('아이디 또는 비밀번호가 일치하지 않습니다.');
      else if (err.status === 403) setError('접근 권한이 제한된 계정입니다.');
      else setError(err.message);
    } finally { setBusy(false); }
  }

  return <div className="mvp-login">
    <div className="cg-login-top"><Brand/><ThemeButton theme={theme} onClick={onTheme}/></div>
    <div className="mvp-login-layout">
      <form className="mvp-login-card" onSubmit={submit}>
        <span className="cg-login-eyebrow">5-STAND TANDEM COLD MILL</span>
        <h1>로그인</h1>
        <p className="cg-login-sub">통합 설비 모니터링 시스템에 접속합니다.</p>
        <label>
          <span>계정 아이디</span>
          <div className="mvp-input-group">
            <UserCheck size={16}/>
            <input
              autoComplete="username"
              value={username}
              onChange={e=>setUsername(e.target.value)}
              required
              placeholder="예: operator01, workroll01"
              disabled={busy}
            />
          </div>
        </label>

        {selectedAccountMeta&&<div className="mvp-account-preview">
          <span>계정 권한</span>
          <b>{selectedAccountMeta.label}</b>
        </div>}

        <label>
          <span>비밀번호</span>
          <div className="mvp-input-group">
            <KeyRound size={16}/>
            <input
              ref={passwordInputRef}
              type={showPassword?'text':'password'}
              autoComplete="current-password"
              value={password}
              onChange={e=>setPassword(e.target.value)}
              onKeyUp={handlePasswordKey}
              onKeyDown={handlePasswordKey}
              required
              placeholder="비밀번호 입력"
              disabled={busy}
            />
            <button
              type="button"
              className="mvp-input-addon"
              onClick={()=>setShowPassword(prev=>!prev)}
              aria-label={showPassword?'비밀번호 숨기기':'비밀번호 표시'}
              
            >
              {showPassword?<EyeOff size={15}/>:<Eye size={15}/>}
            </button>
          </div>
        </label>

        {capsLockOn&&<div className="mvp-warn-inline" role="status">Caps Lock이 켜져 있습니다. 대소문자를 확인하세요.</div>}

        <div className="mvp-login-options">
          <label className="mvp-checkbox-label">
            <input type="checkbox" checked={rememberId} onChange={e=>setRememberId(e.target.checked)}/>
            <span>아이디 기억하기</span>
          </label>
        </div>

        {error&&<div className="mvp-error" role="alert">{error}</div>}
        <button className="mvp-primary" disabled={busy}>{busy?'서버 인증 중…':'대시보드 접속'}</button>
      </form>

      <aside className="mvp-demo-panel" aria-label="계정 빠른 선택">
        <div className="mvp-demo-head">
          <div>
            <h2>계정 빠른 선택</h2>
          </div>
          <div className="mvp-demo-tabs">
            {['전체','운전·관리','분야 담당','분야 반장'].map(grp=>(
              <button
                type="button"
                key={grp}
                className={selectedGroup===grp?'active':''}
                onClick={()=>setSelectedGroup(grp)}
              >
                {grp}
              </button>
            ))}
          </div>
        </div>
        <div className="mvp-demo-grid">
          {filteredDemoAccounts.map(acc=>(
            <button
              type="button"
              key={acc.id}
              className={`mvp-demo-item ${username.trim()===acc.id?'selected':''}`}
              onClick={()=>selectDemoAccount(acc)}
            >
              <div className="mvp-demo-item-top">
                <b>{acc.id}</b>
                <span className={`mvp-role-chip role-${acc.role}`}>{ROLE_LABEL[acc.role]||acc.role}</span>
              </div>
              <small>{acc.label}</small>
            </button>
          ))}
        </div>
      </aside>
    </div>
  </div>;
}

/**
 * 설비 카메라 패널
 * - embedded: 메인 '설비 모니터링' 안에 들어가는 작은 형태 / 아니면 카메라 탭의 큰 패널
 * - 영상은 HLS(.m3u8) 주소를 <video>에 바로 연결한다 (Safari·Android는 기본 지원)
 * - '영상 재연결'은 reloadTick을 올려 아래 effect를 다시 실행시키는 방식
 */
function EquipmentCameraPanel({cameraStatus, compact=false, onOpenFull, embedded=false}) {
  const videoRef = useRef(null);
  const [streamUrl, setStreamUrl] = useState(()=>cameraStatus?.hls_url || cameraStatus?.stream_url || CAM_HLS_DEFAULT);
  const [playerError, setPlayerError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(()=>{
    const nextUrl = cameraStatus?.hls_url || cameraStatus?.stream_url;
    if (nextUrl) setStreamUrl(nextUrl);
  },[cameraStatus?.hls_url, cameraStatus?.stream_url]);

  const stateKey = normalizeCameraState(cameraStatus);
  const meta = CAMERA_STATE_META[stateKey] || CAMERA_STATE_META.no_signal;

  useEffect(()=>{
    const videoEl = videoRef.current;
    if (!videoEl || !streamUrl) return undefined;
    setPlayerError('');
    let cancelled = false;
    const handleError = () => { if (!cancelled) setPlayerError('영상 스트림 대기 중'); };

    // HLS를 기본 지원하는 브라우저는 그대로 재생하고, 아니면 프록시가 MP4 등으로 넘겨 주는 경우를 기대해 같은 주소를 연결한다.
    // (예전 코드는 두 경우를 따로 썼지만 하는 일이 같아 하나로 합침)
    videoEl.src = streamUrl;
    videoEl.addEventListener('error', handleError);
    videoEl.play().catch(()=>{});   // 자동 재생이 막혀도 오류로 보지 않음 (muted라 대부분 허용됨)
    return () => {
      cancelled = true;
      videoEl.removeEventListener('error', handleError);
    };
  },[streamUrl, reloadTick]);

  const badge = <span className={`mvp-cam-badge ${meta.badgeClass}`}>
    {stateKey==='running'?<Video size={13}/>:<VideoOff size={13}/>}
    {meta.label}
  </span>;
  const body = <div className="mvp-camera-body">
      <div className="mvp-camera-viewport">
        <video
          ref={videoRef}
          muted
          autoPlay
          playsInline
          controls={!compact&&!embedded}
          poster={LOGO_FULL}
        />
        <div className="mvp-camera-hud">
          <span>CAM-01 · 5-STAND TCM LINE</span>
          <span>{meta.label}</span>
        </div>
        {playerError&&<div className="mvp-camera-overlay">
          <Camera size={22}/>
          <b>{playerError}</b>
        </div>}
      </div>

      <div className="mvp-camera-meta">
        <div>
          <small>가동 감지 판정 (OpenCV)</small>
          <b>{meta.label}</b>
          <span>{meta.desc}</span>
        </div>
        <div>
          <small>프레임 변화 점수 / 임계값</small>
          <b>{cameraStatus?.motion_score!=null?fmtNum(cameraStatus.motion_score):'—'} {cameraStatus?.threshold!=null?`/ ${fmtNum(cameraStatus.threshold)}`:''}</b>
        </div>
        <div>
          <small>최근 상태 변경 시각</small>
          <b>{fmtDate(cameraStatus?.updated_at || cameraStatus?.changed_at)}</b>
        </div>
      </div>
    </div>;

  if (embedded) return <div className="mvp-camera-embedded">
    <div className="mvp-camera-embedded-bar">
      <span className="mvp-camera-embedded-title"><Camera size={15} aria-hidden="true"/> 설비 카메라 · CAM-01</span>
      <div className="mvp-camera-badges">
        {badge}
        <button type="button" className="mvp-text-btn" onClick={()=>setReloadTick(t=>t+1)}>영상 재연결</button>
        {onOpenFull&&<button type="button" className="mvp-text-btn" onClick={onOpenFull}>확대 보기 →</button>}
      </div>
    </div>
    {body}
  </div>;

  return <section className={`mvp-panel mvp-camera-panel ${compact?'compact':''}`}>
    <div className="mvp-panel-head">
      <div>
        <span className="mvp-eyebrow">EQUIPMENT CAMERA · LIVE MONITORING</span>
        <h2>설비 카메라 실시간 보기 및 가동 감지</h2>
      </div>
      <div className="mvp-camera-badges">
        {badge}
        <button type="button" className="mvp-text-btn" onClick={()=>setReloadTick(t=>t+1)}>영상 재연결</button>
        {compact&&onOpenFull&&<button type="button" className="mvp-text-btn" onClick={onOpenFull}>확대 보기 →</button>}
      </div>
    </div>

    {body}
  </section>;
}

/**
 * 경보 상세 모달
 * 1) /alarms/{id}       → 경보 상태·판정 점수 추이·조치 이력
 * 2) /judgments/{최신}  → 판정 근거(모델·기준값·입력 특성·같은 코일 다른 스탠드·원본 측정값)
 * 모달을 닫거나 다른 경보를 열면 진행 중인 요청을 취소한다(AbortController).
 * Esc 키 또는 바깥(배경) 클릭으로 닫힌다.
 */
const AlarmDetail=memo(function AlarmDetail({alarm,onClose}) {
  const [detail,setDetail]=useState(null);
  const [judgment,setJudgment]=useState(null);
  const [busy,setBusy]=useState(true);
  const [error,setError]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    let live=true;
    setBusy(true);
    setError('');
    setDetail(null);
    setJudgment(null);
    (async()=>{
      try {
        const d=await api(`/alarms/${alarm.alarm_id}`,{signal:controller.signal});
        if(!live)return;
        setDetail(d);
        const latestJudgmentId=d?.alarm?.latest?.judgment_id ?? alarm?.latest?.judgment_id;
        if(latestJudgmentId) {
          const j=await api(`/judgments/${latestJudgmentId}`,{signal:controller.signal});
          if(live)setJudgment(j);
        }
      } catch(e){if(live&&e.name!=='AbortError')setError(e.message);}
      finally{if(live)setBusy(false);}
    })();
    return()=>{live=false;controller.abort();};
  },[alarm.alarm_id]);
  useEffect(()=>{
    const onKeyDown=e=>{if(e.key==='Escape')onClose?.();};
    window.addEventListener('keydown',onKeyDown);
    return()=>window.removeEventListener('keydown',onKeyDown);
  },[onClose]);
  const alarmData=detail?.alarm||alarm;
  const latest=alarmData?.latest||alarm.latest;
  const first=alarmData?.first||alarm.first;
  const summary=alarmData?.summary||alarm.summary;
  const trend=useMemo(()=>Array.isArray(detail?.trend)?detail.trend:[],[detail]);
  const judgmentData=judgment?.judgment||null;
  const raw=Array.isArray(judgment?.raw)?judgment.raw:[];
  const otherStands=Array.isArray(judgment?.other_stands)?judgment.other_stands:[];
  // 판정 점수 추이를 600×120 SVG 좌표로 바꾼다 (가로: 관측 순서, 세로: 최저~최고 점수를 92px 높이에 맞춤)
  const {min,max,points}=useMemo(()=>{
    const values=trend.map(x=>Number(x.score)).filter(Number.isFinite);
    const lo=values.length?Math.min(...values):0;
    const hi=values.length?Math.max(...values):1;
    const range=hi-lo||1;
    const pts=trend.map((x,i)=>`${trend.length<2?0:i*600/(trend.length-1)},${108-((Number(x.score)-lo)/range)*92}`).join(' ');
    return {min:lo,max:hi,points:pts};
  },[trend]);
  return <div className="mvp-modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)onClose();}}>
    <section className="mvp-modal" role="dialog" aria-modal="true" aria-labelledby="mvp-alarm-detail-title">
      <header><div><span className="mvp-eyebrow">ALARM DETAIL</span><h2 id="mvp-alarm-detail-title">경보 #{alarm.alarm_id} · {DOMAIN_LABEL[alarm.domain]||alarm.domain}</h2></div><button type="button" className="mvp-icon-btn" aria-label="경보 상세 닫기" onClick={onClose}><X/></button></header>
      {busy?<p className="mvp-muted">경보 및 판정 근거 조회 중…</p>:error?<div className="mvp-error">{error}</div>:<>
        <div className="mvp-detail-grid">
          <div><small>경보 상태</small><b>{STATUS_LABEL[alarmData?.status||alarm.status]||alarm.status}</b></div>
          <div><small>판정</small><b>{DECISION_LABEL[summary?.decision]||summary?.decision||'—'}</b></div>
          <div><small>점수</small><b>{fmtNum(summary?.score)}</b></div>
          <div><small>확률</small><b>{fmtPct(summary?.prob)}</b></div>
          <div><small>모델</small><b>{summary?.model_name||'—'}</b></div>
          <div><small>규칙 버전</small><b>{summary?.rule_version||'—'}</b></div>
          <div><small>최초 발생</small><b>{fmtDate(first?.sim_time)}</b></div>
          <div><small>최근 발생</small><b>{fmtDate(latest?.sim_time)}</b></div>
          <div><small>대상</small><b>{alarmData?.roll?.roll_id?`롤 ${alarmData.roll.roll_id}`:alarmData?.stand?`S${alarmData.stand}`:alarmData?.group_key||'—'}</b></div>
          {alarmData?.roll&&<div><small>장착 후 코일</small><b>{fmtNum(alarmData.roll.coils_since_install)}</b></div>}
          {rulOf(alarmData)!=null&&<div><small>남은 코일 수 (RUL)</small><b>{fmtNum(rulOf(alarmData))}코일</b></div>}
        </div>
        {trend.length>0&&<section className="mvp-subpanel">
          <h3>경보 판정 추이 <small className="mvp-muted">({trend.length}개 관측)</small></h3>
          <div style={{width:'100%',overflow:'hidden'}}>
            <svg viewBox="0 0 600 120" role="img" aria-label="경보 판정 점수 추이" style={{width:'100%',height:150,display:'block'}}>
              <line x1="0" y1="108" x2="600" y2="108" stroke="currentColor" opacity=".2"/>
              {points&&<polyline points={points} fill="none" stroke="#36b7a0" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round"/>}
            </svg>
          </div>
          <div className="mvp-muted">최저 점수 {fmtNum(min)} · 최고 점수 {fmtNum(max)} · 마지막 Row {fmtNum(trend[trend.length-1]?.row_num)}</div>
        </section>}
        <LifecycleTimeline alarm={alarmData} actions={detail?.actions||[]} trend={trend} labels={REPORT_LABELS}/>
        {(latest?.judgment_id??judgmentData?.judgment_id)!=null&&<MethodCompare api={api} judgmentId={latest?.judgment_id??judgmentData?.judgment_id} labels={REPORT_LABELS}/>}
        {judgmentData&&<section className="mvp-subpanel">
          <h3>최근 모델 판정 근거</h3>
          <div className="mvp-detail-grid">
            <div><small>판정 ID</small><b>{fmtNum(judgmentData.judgment_id)}</b></div>
            <div><small>모델</small><b>{judgmentData.model_name||'—'}</b></div>
            <div><small>판정 방식</small><b>{judgmentData.method||'—'}</b></div>
            <div><small>판정 점수</small><b>{fmtNum(judgmentData.score)}</b></div>
            <div><small>판정 확률</small><b>{fmtPct(judgmentData.prob)}</b></div>
            <div><small>기준값</small><b>{fmtNum(judgmentData.threshold)}</b></div>
            <div><small>데이터셋 / Row</small><b>{judgmentData.data_id} / {judgmentData.row_num}</b></div>
            <div><small>가상 시각</small><b>{fmtDate(judgmentData.sim_time)}</b></div>
          </div>
          {judgmentData.cause_hint&&<div className="mvp-diagnostic-note"><b>판정 근거 요약</b><p>{judgmentData.cause_hint}</p></div>}
          {judgmentData.product_is_new===true&&<div className="mvp-diagnostic-note"><b>신규 제품 판정</b><p>신규 제품으로 표시된 판정입니다. 기존 제품과 동일한 기준으로 해석하지 않도록 확인이 필요합니다.</p></div>}
          {judgmentData.features&&typeof judgmentData.features==='object'&&Object.keys(judgmentData.features).length>0&&<><h3>판정 입력 특성</h3><div className="mvp-feature-grid">{Object.entries(judgmentData.features).slice(0,16).map(([key,value])=><div key={key}><small>{key}</small><b>{typeof value==='number'?fmtNum(value):typeof value==='string'?value:JSON.stringify(value)}</b></div>)}</div></>}
          {otherStands.length>0&&<><h3>동일 코일 스탠드 비교</h3><div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>스탠드</th><th>판정</th><th>점수</th><th>확률</th></tr></thead><tbody>{otherStands.map((x,i)=><tr key={`${x.stand}-${i}`}><td>S{x.stand}</td><td>{DECISION_LABEL[x.decision]||x.decision}</td><td>{fmtNum(x.score)}</td><td>{fmtPct(x.prob)}</td></tr>)}</tbody></table></div></>}
          {raw.length>0&&<><h3>원본 측정값</h3><div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>스탠드</th><th>롤 ID</th><th>직경</th><th>마일리지</th><th>압하율</th><th>출측 장력</th><th>속도</th><th>하중</th><th>토크</th><th>갭</th><th>전력</th></tr></thead><tbody>{raw.map((x,i)=><tr key={`${x.stand}-${i}`}><td>S{x.stand}</td><td>{fmtNum(x.roll_id)}</td><td>{fmtNum(x.work_roll_diam)}</td><td>{fmtNum(x.work_roll_mileage)}</td><td>{fmtNum(x.reduction)}</td><td>{fmtNum(x.tension_exit)}</td><td>{fmtNum(x.roll_speed)}</td><td>{fmtNum(x.force)}</td><td>{fmtNum(x.torque)}</td><td>{fmtNum(x.gap)}</td><td>{fmtNum(x.motor_power)}</td></tr>)}</tbody></table></div></>}
        </section>}
        {detail?.actions?.length>0&&<section className="mvp-subpanel"><h3>조치 이력</h3>{detail.actions.map((a,i)=><div className="mvp-history-row" key={a.action_id||i}><b>{ACTION_LABEL[a.action_type]||a.action_type}</b><span>{a.username||'—'} · {fmtDate(a.created_at)}</span><p>{a.reason||a.memo||'—'}</p></div>)}</section>}
      </>}
    </section>
  </div>;
});

/**
 * 경보 한 줄의 '조치' 칸: 지금 상태에서 할 수 있는 조치만 고를 수 있다.
 *   미확인     → 확인 / 점검 시작 / 정상·오판
 *   확인 완료  → 점검 시작 / 교체 요청 / 정상·오판
 *   조치 중    → 교체 요청 / 조치 완료 / 정상·오판
 * 오판은 사유, 조치 완료는 메모가 필수 (서버도 같은 규칙으로 한 번 더 검사)
 */
function AlarmActions({alarm,user,onDone}) {
  const [busy,setBusy]=useState(false);
  const [memo,setMemo]=useState('');
  const [reason,setReason]=useState('');
  const [message,setMessage]=useState('');
  const [action,setAction]=useState('acknowledge');
  const status=alarm.status;
  const userDomains=domainsFor(user);
  const domainAllowed=!userDomains.length || !alarm.domain || userDomains.includes(alarm.domain) || user?.role==='operator' || user?.role==='manager';

  const rawAvailable = status==='open'?['acknowledge','inspect_start','false_alarm']:status==='acknowledged'?['inspect_start','replace_request','false_alarm']:status==='in_progress'?['replace_request','resolve','false_alarm']:[];
  const available = rawAvailable.filter(act => {
    if (act === 'replace_request') return hasPermission(user, 'replacement:request', true);
    return true;
  });
  const selectedAction=available.includes(action)?action:(available[0]||'');

  async function submit(e) {
    e.preventDefault();
    if(busy)return;
    setBusy(true);setMessage('');
    try {
      await api('/actions',{method:'POST',body:JSON.stringify({alarm_id:alarm.alarm_id,action_type:selectedAction,...(reason.trim()?{reason:reason.trim()}:{}),...(memo.trim()?{memo:memo.trim()}:{})})});
      setMessage('조치가 서버에 저장됐습니다.');
      setMemo('');setReason('');onDone?.();
    } catch(e){setMessage(e.message);}
    finally{setBusy(false);}
  }
  if(!canAct(user)||!domainAllowed||!available.length)return <span className="mvp-muted">{!domainAllowed?'타 분야 경보':'가능한 조치 없음'}</span>;
  return <form className="mvp-action-form" onSubmit={submit}>
    <select value={selectedAction} onChange={e=>setAction(e.target.value)}>{available.map(a=><option key={a} value={a}>{ACTION_LABEL[a]}</option>)}</select>
    {selectedAction==='false_alarm'&&<input value={reason} onChange={e=>setReason(e.target.value)} placeholder="오판 사유 (필수)" required/>}
    {selectedAction==='resolve'&&<input value={memo} onChange={e=>setMemo(e.target.value)} placeholder="조치 완료 메모 (필수)" required/>}
    {selectedAction!=='false_alarm'&&selectedAction!=='resolve'&&<input value={memo} onChange={e=>setMemo(e.target.value)} placeholder="메모 (선택)"/>}
    <button type="submit" className="mvp-small-primary" disabled={busy}>{busy?'저장 중':'조치 저장'}</button>
    {message&&<small role="status">{message}</small>}
  </form>;
}

/**
 * 대시보드 최상위 컴포넌트: 로그인 상태, 주기 조회, 알림 센터, 탭 전환을 모두 관리한다.
 * 상태가 많으므로 아래 순서로 읽으면 편하다.
 *   1) 상태 선언  2) 탭 ↔ 주소창 동기화  3) 로그인 복원·로그아웃
 *   4) 3초 주기 조회(refresh) · 1초 재생 위치 조회  5) 파생 값(useMemo)  6) 화면
 */
export default function MvpDashboard() {
  const [theme,setTheme]=useState(()=>{try{return localStorage.getItem('coldguard-theme')||'dark';}catch{return 'dark';}});
  const [user,setUser]=useState(null);
  const [authChecking,setAuthChecking]=useState(true);
  const readTabFromHash=()=>{const candidate=window.location.hash.replace(/^#st\//,'');return ALLOWED_TABS.has(candidate)?candidate:'overview';};
  const [tab,setTabState]=useState(readTabFromHash);
  const [lastApiSuccess,setLastApiSuccess]=useState(null);
  const [lastApiError,setLastApiError]=useState('');
  const loadMoreController=useRef(null);
  const refreshInFlight=useRef(false);          // 이전 조회가 끝나기 전에 다음 조회가 겹치지 않게
  const alarmFilterKeyRef=useRef('all|all');    // 필터가 바뀌면 목록을 새로 시작하기 위한 기준값
  const domainInitializedRef=useRef(false);     // 로그인 직후 담당 분야 자동 필터를 한 번만 적용
  const cameraSkipUntil=useRef(0);              // 카메라 API가 없을 때 다음 조회 시각 (그 전엔 요청 안 보냄)
  const [selectedStand,setSelectedStand]=useState('S1');
  const [health,setHealth]=useState(null);
  const [replay,setReplay]=useState(null);
  // 재생 위치는 1초마다 따로 조회 (DB가 1초에 1코일씩 진행하므로 화면도 1씩 올라가게).
  // 늦게 도착한 이전 응답이 최신 값을 덮어쓰지 않도록 요청 순번으로 거름.
  const replaySeq=useRef(0), replayApplied=useRef(0);
  const applyReplay=useCallback((value,seq)=>{
    if(seq<replayApplied.current)return;
    replayApplied.current=seq;
    setReplay(value);
  },[]);
  const [cameraStatus,setCameraStatus]=useState({state:'no_signal'});
  const [alarms,setAlarms]=useState([]);
  const [nextBefore,setNextBefore]=useState(null);
  const [loadingMore,setLoadingMore]=useState(false);
  const [approvals,setApprovals]=useState([]);
  const [filterStatus,setFilterStatus]=useState('all');
  const [filterDomain,setFilterDomain]=useState('all');
  const [search,setSearch]=useState('');
  const [selectedAlarm,setSelectedAlarm]=useState(null);
  const [busy,setBusy]=useState(false);
  // 시스템 알림: 본문에 고정하지 않고 오른쪽 위에 잠깐 띄운 뒤, 종 아이콘의 '시스템' 탭에 쌓는다
  const [sysNotices,setSysNotices]=useState([]);
  const [flash,setFlash]=useState(null);
  const [readSysAt,setReadSysAt]=useState(0);
  const [notifTab,setNotifTab]=useState('alarms');
  const flashTimer=useRef(null);
  const lastFlashRef=useRef({key:'',at:0});
  const apiErrorRef=useRef('');
  const showFlash=useCallback((kind,text)=>{
    clearTimeout(flashTimer.current);
    setFlash({kind,text,id:Date.now()});
    flashTimer.current=setTimeout(()=>setFlash(null),kind==='error'?6000:3500);
  },[]);
  const pushNotice=useCallback((kind,text)=>{
    if(!text)return;
    const now=Date.now(), key=`${kind}|${text}`;
    setSysNotices(old=>old[0]?.key===key
      ? [{...old[0],at:now,count:old[0].count+1},...old.slice(1)]   // 같은 알림이 이어지면 한 줄로 묶고 횟수만 올림
      : [{id:`${now}-${Math.random()}`,key,kind,text,at:now,count:1},...old].slice(0,50));
    const prev=lastFlashRef.current;
    if(prev.key!==key||now-prev.at>30000){showFlash(kind,text);lastFlashRef.current={key,at:now};}   // 반복 오류는 30초에 한 번만 팝업
  },[showFlash]);
  useEffect(()=>()=>clearTimeout(flashTimer.current),[]);
  const [seekRow,setSeekRow]=useState('2000');
  const [speed,setSpeed]=useState(1);
  const [approvalReason,setApprovalReason]=useState({});
  // 메인 화면 설비 패널 보기 방식: 'both'(3D + 카메라) · '3d' · 'camera' — 기기별로 기억
  const [equipView,setEquipView]=useState(()=>{try{const v=localStorage.getItem('cg-equip-view');return ['both','3d','camera'].includes(v)?v:'both';}catch{return 'both';}});
  const changeEquipView=useCallback(v=>{setEquipView(v);try{localStorage.setItem('cg-equip-view',v);}catch{}},[]);
  // 경보음: 로그인 후 새로 들어온 미완료 경보만 울림 (기존 경보로 로그인 즉시 울리지 않도록 첫 조회는 기준선으로만 기록)
  const seenAlarmIdsRef=useRef(null);
  const [ringingIds,setRingingIds]=useState([]);
  // 알림 센터: 이번 로그인 동안 새로 감지된 경보 (최신순, 최대 30건)
  const [notifIds,setNotifIds]=useState([]);
  const [readNotifIds,setReadNotifIds]=useState(()=>new Set());
  const [notifOpen,setNotifOpen]=useState(false);
  const notifWrapRef=useRef(null);

  const applyTheme=useCallback(next=>{setTheme(next);try{localStorage.setItem('coldguard-theme',next);}catch{}},[]);
  useEffect(()=>{document.documentElement.dataset.theme=theme;},[theme]);
  // ---- 탭 ↔ 주소창(#st/탭이름) 동기화: 브라우저 뒤로 가기로 이전 탭에 돌아갈 수 있게 ----
  const setTab=useCallback(nextTab=>{
    const safeTab=ALLOWED_TABS.has(nextTab)?nextTab:'overview';
    if(tab===safeTab)return;
    window.history.pushState({steeltrustTab:safeTab},'',`#st/${safeTab}`);
    setTabState(safeTab);
  },[tab]);
  useEffect(()=>{
    const syncFromHistory=()=>setTabState(readTabFromHash());
    window.addEventListener('popstate',syncFromHistory);
    window.addEventListener('hashchange',syncFromHistory);
    const normalized=readTabFromHash();
    if(window.location.hash!==`#st/${normalized}`){
      window.history.replaceState({steeltrustTab:normalized},'',`#st/${normalized}`);
    }
    return()=>{
      window.removeEventListener('popstate',syncFromHistory);
      window.removeEventListener('hashchange',syncFromHistory);
    };
  },[]);

  // 역할×담당 분야 계정 로그인 시 담당 분야 자동 필터 적용 (11/29 기획안 v1.2 반영)
  useEffect(()=>{
    if(!user) {
      domainInitializedRef.current = false;
      setFilterDomain('all');
      return;
    }
    if(domainInitializedRef.current) return;
    domainInitializedRef.current = true;
    const assigned = domainsFor(user);
    if(['engineer','lead'].includes(user.role) && assigned.length === 1) {
      setFilterDomain(assigned[0]);
    } else {
      setFilterDomain('all');
    }
  },[user]);

  const logout=useCallback(async()=>{
    try{await api('/auth/logout',{method:'POST'});}catch{}
    clearBootId();
    seenAlarmIdsRef.current=null;setRingingIds([]);setNotifIds([]);setReadNotifIds(new Set());setNotifOpen(false);
    setSysNotices([]);setFlash(null);apiErrorRef.current='';
    setUser(null);setReplay(null);setAlarms([]);setApprovals([]);setTab('overview');
  },[setTab]);

  // ---- 화면을 새로 열었을 때: 세션 쿠키가 살아 있으면 로그인 상태를 복원 ----
  useEffect(()=>{
    const controller=new AbortController();
    let live=true;
    (async()=>{
      try{
        const me=await api('/auth/me',{signal:controller.signal});
        const restored=me?.user||me;
        // 개발 서버(또는 빌드)가 새로 시작됐으면 이전 세션을 이어 쓰지 않고 다시 로그인하게 합니다.
        if(restored&&BOOT_ID&&readBootId()!==BOOT_ID){
          try{await api('/auth/logout',{method:'POST'});}catch{}
          clearBootId();
          if(live)setUser(null);
        }else if(live)setUser(restored);
      }
      catch(e){if(live&&e.name!=='AbortError'&&e.status!==401)pushNotice('error',`로그인 상태 확인 실패: ${e.message}`);}
      finally{if(live)setAuthChecking(false);}
    })();
    return()=>{live=false;controller.abort();};
  },[]);

  /*
   * 3초마다 부르는 주기 조회: 서버 상태 · 경보 목록(최신 100건) · 카메라 상태 · (반장) 승인 대기
   * - 세 요청을 동시에 보내고(allSettled), 하나가 실패해도 나머지는 반영한다
   * - 경보 목록에서 '처음 보는 미완료 경보'를 찾아 경보음·알림 센터에 올린다
   *   (로그인 직후·필터 변경 직후 첫 조회는 기준선으로만 기록 → 기존 경보로 갑자기 울리지 않음)
   */
  const refresh=useCallback(async({signal}={})=>{
    if(!user||signal?.aborted||refreshInFlight.current)return;
    refreshInFlight.current=true;
    try {
    const alarmQuery=new URLSearchParams({limit:'100'});
    if(filterDomain!=='all')alarmQuery.set('domain',filterDomain);
    if(filterStatus!=='all')alarmQuery.set('status',filterStatus);
    // 카메라 API가 없는 서버(지금 백엔드)에 3초마다 404를 보내지 않도록, 한 번 없다고 하면 1분 쉬었다가 다시 묻는다
    const askCamera=Date.now()>=cameraSkipUntil.current;
    const results=await Promise.allSettled([
      api('/health',{signal}),
      api(`/alarms?${alarmQuery.toString()}`,{signal}),
      askCamera?api('/camera/status',{signal}):Promise.resolve(undefined)
    ]);
    if(signal?.aborted)return;
    if(results[0].status==='fulfilled')setHealth(results[0].value);
    if(results[1].status==='fulfilled'){
      const v=results[1].value;
      const rows=Array.isArray(v.items)?v.items:Array.isArray(v.alarms)?v.alarms:[];
      const filterKey=`${filterStatus}|${filterDomain}`;
      const isBaseline=!seenAlarmIdsRef.current||alarmFilterKeyRef.current!==filterKey;
      if(!seenAlarmIdsRef.current)seenAlarmIdsRef.current=new Set();
      const freshAlarmIds=[];
      for(const item of rows){
        if(item?.alarm_id==null||seenAlarmIdsRef.current.has(item.alarm_id))continue;
        seenAlarmIdsRef.current.add(item.alarm_id);
        if(!isBaseline&&item.status!=='done')freshAlarmIds.push(item.alarm_id);
      }
      if(freshAlarmIds.length){
        setRingingIds(old=>[...new Set([...old,...freshAlarmIds])]);
        setNotifIds(old=>[...freshAlarmIds.slice().reverse(),...old.filter(id=>!freshAlarmIds.includes(id))].slice(0,30));
      }
      setAlarms(old=>{
        if(alarmFilterKeyRef.current!==filterKey){
          alarmFilterKeyRef.current=filterKey;
          return rows;
        }
        // 새로 받은 100건 + 그보다 오래돼서 이번 응답에 없는 기존 경보('더 보기'로 불러온 것)를 이어 붙인다
        const freshIds=new Set(rows.map(item=>item.alarm_id));
        const merged=[...rows,...old.filter(item=>!freshIds.has(item.alarm_id))];
        return sameAlarmList(old,merged)?old:merged;   // 바뀐 게 없으면 기존 배열 유지 → 표 다시 그리지 않음
      });
      setNextBefore(v.next_before??null);
    }
    if(askCamera){
      if(results[2].status==='fulfilled'){
        setCameraStatus(results[2].value || {state:'no_signal'});
      }else{
        // 카메라 API가 아직 없는 서버(404)이거나 일시 오류여도 경보 화면에는 영향을 주지 않음 → '신호 없음'으로만 표시
        if([404,405,501].includes(results[2].reason?.status))cameraSkipUntil.current=Date.now()+CAMERA_RETRY_MS;
        setCameraStatus(old=>old?.state==='no_signal'&&Object.keys(old).length===1?old:{state:'no_signal'});
      }
    }
    const coreFailed=results.slice(0,2).find(x=>x.status==='rejected');
    if(coreFailed){
      const e=coreFailed.reason;
      const msg=e?.status===404?'서버에 해당 API가 없습니다 (404). 백엔드 버전을 확인하세요.':e?.message||'서버 응답 없음';
      setLastApiError(msg);
      apiErrorRef.current=msg;
      pushNotice('error',`서버 조회 실패: ${msg}`);
    }else{
      if(apiErrorRef.current){apiErrorRef.current='';pushNotice('info','서버 연결이 복구됐습니다.');}
      setLastApiError('');
      setLastApiSuccess(Date.now());
    }
    if(canApprove(user)){
      try{
        const p=await api('/approvals/pending',{signal});
        if(!signal?.aborted)setApprovals(Array.isArray(p.items)?p.items:Array.isArray(p.approvals)?p.approvals:[]);
      }catch(e){if(e.name!=='AbortError'&&!signal?.aborted)pushNotice('error',`승인 대기 조회 실패: ${e.message}`);}
    }
    } finally {
      refreshInFlight.current=false;
    }
  },[user,filterStatus,filterDomain,pushNotice]);

  // ---- 1초 주기: 재생 위치만 조회 ----
  // setInterval 대신 '응답이 온 뒤 다음 예약'(setTimeout 연쇄)이라 서버가 느려도 요청이 쌓이지 않는다.
  useEffect(()=>{
    if(!user)return undefined;
    let active=true, timer=null, controller=null;
    const tick=async()=>{
      if(!active)return;
      if(document.visibilityState==='hidden'){timer=setTimeout(tick,1000);return;} // 백그라운드 탭에서는 쉬기
      const started=Date.now(), seq=++replaySeq.current;
      controller=new AbortController();
      try{const r=await api('/replay',{signal:controller.signal});if(active)applyReplay(r,seq);}
      catch{/* 연결 오류는 3초 주기 조회의 상태 표시가 담당 */}
      finally{if(active)timer=setTimeout(tick,Math.max(200,1000-(Date.now()-started)));}
    };
    const onVisible=()=>{if(document.visibilityState==='visible'&&active){clearTimeout(timer);tick();}};
    document.addEventListener('visibilitychange',onVisible);
    tick();
    return()=>{active=false;clearTimeout(timer);controller?.abort();document.removeEventListener('visibilitychange',onVisible);};
  },[user,applyReplay]);

  // ---- 3초 주기: refresh() ----
  // 탭이 숨겨져도 계속 돈다 (다른 창을 보고 있어도 새 경보 경보음이 울려야 하므로)
  useEffect(()=>{
    if(!user)return undefined;
    let active=true;
    let timer=null;
    let controller=null;
    const tick=async()=>{
      if(!active)return;
      controller=new AbortController();
      try{await refresh({signal:controller.signal});}
      finally{
        if(active)timer=setTimeout(tick,3000);
      }
    };
    tick();
    return()=>{
      active=false;
      if(timer)clearTimeout(timer);
      controller?.abort();
      loadMoreController.current?.abort();
    };
  },[user,refresh]);

  // 권한 없는 탭(주소창으로 직접 들어온 경우 등)에 있으면 메인으로 돌려보낸다
  useEffect(()=>{
    if(user&&!canApprove(user)&&tab==='approvals')setTab('overview');
    if(user&&!canViewCamera(user)&&tab==='camera')setTab('overview');
    if(user&&!canManageUsers(user)&&tab==='accounts')setTab('overview');
  },[user,tab,setTab]);

  // ---- 파생 값: alarms가 바뀔 때만 다시 계산 (1초마다 재생 위치가 바뀌어도 재계산하지 않음) ----
  // 경보 탭의 검색: 경보 번호·대상·분야·모델 이름에 검색어가 들어 있으면 표시
  const visibleAlarms=useMemo(()=>{
    const q=search.toLowerCase();   // 검색어 소문자 변환은 한 번만
    return alarms.filter(a=>
      (filterDomain==='all'||a.domain===filterDomain) &&
      (!q||`${a.alarm_id} ${a.group_key||''} ${a.stand||''} ${a.domain||''} ${a.summary?.model_name||''}`.toLowerCase().includes(q)));
  },[alarms,filterDomain,search]);

  // 분야별 미종결(조치 완료 전) 경보 수 + 전체 미종결 수 — 한 번 훑어서 같이 센다
  const {domainCounts,openTotal}=useMemo(()=>{
    const counts={workroll:0,bearing:0,electrical:0,reduction:0};
    let total=0;
    for(const a of alarms){
      if(a.status==='done')continue;
      total+=1;
      if(counts[a.domain]!=null) counts[a.domain]+=1;
    }
    return {domainCounts:counts,openTotal:total};
  },[alarms]);

  // 스탠드 S1~S5 요약 (3D 설비·스탠드 띠·스탠드 상세 탭에서 사용).
  // 예전에는 매 렌더(1초마다)마다 경보 목록을 스탠드 수만큼 훑었는데, 이제 경보가 바뀔 때 한 번만 묶는다.
  // 결과 배열이 그대로 유지되므로 3D 장면(StandScene3D)도 불필요하게 다시 그려지지 않는다.
  const {standSummaries,alarmsByStand}=useMemo(()=>{
    const groups=[[],[],[],[],[]];
    for(const a of alarms){
      const n=Number(a.stand);
      if(n>=1&&n<=5)groups[n-1].push(a);   // alarms는 최신순이므로 각 묶음의 [0]이 그 스탠드의 최근 경보
    }
    const summaries=groups.map((related,i)=>{
      const latest=related[0];
      const activeCount=related.filter(a=>a.status!=='done').length;
      return {id:`S${i+1}`,roll:latest?.roll?.roll_id||null,status:activeCount?'warning':'pending',
        speed:null,prob:latest?.summary?.prob??null,rul:rulOf(latest),test_active:false,
        alarmCount:related.length,activeAlarmCount:activeCount,latestAlarm:latest||null};
    });
    return {standSummaries:summaries,alarmsByStand:groups};
  },[alarms]);
  const recentAlarms=useMemo(()=>alarms.slice(0,8),[alarms]);   // 메인 '최근 경보' 표

  const workRollReferences=useMemo(()=>{
    const byRoll=new Map();
    for(const alarm of alarms){
      const rollId=alarm?.roll?.roll_id;
      if(rollId==null)continue;
      const standKey=alarm?.stand==null?'unknown':String(alarm.stand);
      const key=`${standKey}:${String(rollId)}`;
      const current=byRoll.get(key)||{rollId:String(rollId),alarms:[],coilsSinceInstall:null,stand:alarm?.stand??null,latestAt:null};
      current.alarms.push(alarm);
      if(current.coilsSinceInstall==null&&alarm?.roll?.coils_since_install!=null)current.coilsSinceInstall=alarm.roll.coils_since_install;
      if(current.stand==null&&alarm?.stand!=null)current.stand=alarm.stand;
      const at=alarm?.latest?.sim_time||alarm?.created_at;
      if(!current.latestAt||String(at||'')>String(current.latestAt))current.latestAt=at;
      byRoll.set(key,current);
    }
    return [...byRoll.values()].sort((a,b)=>String(b.latestAt||'').localeCompare(String(a.latestAt||'')));
  },[alarms]);

  async function loadMoreAlarms() {
    if(!nextBefore||loadingMore)return;
    loadMoreController.current?.abort();
    const controller=new AbortController();
    loadMoreController.current=controller;
    setLoadingMore(true);
    try {
      const q=new URLSearchParams({limit:'100',before:String(nextBefore)});
      if(filterStatus!=='all')q.set('status',filterStatus);
      if(filterDomain!=='all')q.set('domain',filterDomain);
      const v=await api(`/alarms?${q.toString()}`,{signal:controller.signal});
      if(controller.signal.aborted)return;
      const rows=Array.isArray(v.items)?v.items:[];
      setAlarms(old=>{
        const ids=new Set(old.map(x=>x.alarm_id));
        return [...old,...rows.filter(a=>!ids.has(a.alarm_id))];
      });
      setNextBefore(v.next_before??null);
    }catch(e){if(e.name!=='AbortError')pushNotice('error',`이전 경보 조회 실패: ${e.message}`);}
    finally{if(loadMoreController.current===controller){loadMoreController.current=null;setLoadingMore(false);}}
  }

  async function replayCommand(command,extra={}) {
    if(!canReplay(user)||busy)return;
    setBusy(true);
    try{const r=await api('/replay',{method:'POST',body:JSON.stringify({command,...extra})});applyReplay(r,++replaySeq.current);pushNotice('info','공통 재생 상태가 변경됐습니다.');}
    catch(e){pushNotice('error',`재생 조작 실패: ${e.message}`);}
    finally{setBusy(false);}
  }
  async function approve(actionId,result) {
    setBusy(true);
    try{
      await api(`/actions/${actionId}/approval`,{method:'POST',body:JSON.stringify({result,...(approvalReason[actionId]?.trim()?{reason:approvalReason[actionId].trim()}:{})})});
      pushNotice('info',result==='approved'?'교체 요청을 승인했습니다.':'교체 요청을 반려했습니다.');
      await refresh();
    }catch(e){pushNotice('error',`승인 처리 실패: ${e.message}`);}
    finally{setBusy(false);}
  }

  // 울리는 경보: 새로 감지됐고 아직 '미확인' 상태인 경보. 확인/조치하거나 '경보음 끄기'를 누르면 멈춤
  const ringingAlarms=useMemo(()=>{
    if(!ringingIds.length)return [];
    const byId=new Map(alarms.map(a=>[a.alarm_id,a]));
    return ringingIds.map(id=>byId.get(id)).filter(a=>a&&(a.status==='open'||a.status==null));
  },[ringingIds,alarms]);
  const sound=useAlarmSound(user,ringingAlarms.length>0);
  // 모바일 푸시 알림을 누르고 앱이 열리면 경보 및 조치 이력으로 이동
  usePushRoute(user,()=>setTab('alarms'));
  const soundRef=useRef(sound);
  soundRef.current=sound;
  const userName=user?.username||user?.id||null;
  // 세션 복원 등으로 자동 재생이 막혔을 때, 화면을 처음 클릭/터치하는 순간 재생 권한을 얻음
  useEffect(()=>{
    if(!user||!sound.blocked)return undefined;
    const onGesture=()=>soundRef.current.unlock(userName);
    window.addEventListener('pointerdown',onGesture,{once:true});
    window.addEventListener('keydown',onGesture,{once:true});
    return()=>{window.removeEventListener('pointerdown',onGesture);window.removeEventListener('keydown',onGesture);};
  },[user,userName,sound.blocked]);
  const silenceAlarms=()=>{setRingingIds([]);sound.stop();};
  const notifications=useMemo(()=>{
    const byId=new Map(alarms.map(a=>[a.alarm_id,a]));
    return notifIds.map(id=>byId.get(id)).filter(Boolean);
  },[notifIds,alarms]);
  const ringingIdSet=useMemo(()=>new Set(ringingAlarms.map(a=>a.alarm_id)),[ringingAlarms]);
  const unreadCount=notifications.filter(a=>!readNotifIds.has(a.alarm_id)).length;
  const sysUnread=sysNotices.filter(n=>n.kind==='error'&&n.at>readSysAt).length;
  const badgeCount=unreadCount+sysUnread;
  useEffect(()=>{if(notifOpen&&notifTab==='system')setReadSysAt(Date.now());},[notifOpen,notifTab,sysNotices]);
  const markNotifRead=ids=>setReadNotifIds(old=>{const next=new Set(old);ids.forEach(id=>next.add(id));return next;});
  const openNotification=a=>{markNotifRead([a.alarm_id]);setNotifOpen(false);setSelectedAlarm(a);};
  // 알림 패널: 바깥 클릭 또는 Esc로 닫기
  useEffect(()=>{
    if(!notifOpen)return undefined;
    const onDown=e=>{if(notifWrapRef.current&&!notifWrapRef.current.contains(e.target))setNotifOpen(false);};
    const onKey=e=>{if(e.key==='Escape')setNotifOpen(false);};
    document.addEventListener('pointerdown',onDown);
    document.addEventListener('keydown',onKey);
    return()=>{document.removeEventListener('pointerdown',onDown);document.removeEventListener('keydown',onKey);};
  },[notifOpen]);

  const closeDetail=useCallback(()=>setSelectedAlarm(null),[]);   // 고정 함수 → 상세 모달이 1초마다 다시 그려지지 않음

  // ---- 여기부터 화면. (주의) 이 아래에는 Hook(useState/useMemo 등)을 두면 안 된다: 위의 조기 return 때문 ----
  if(authChecking)return <div className="mvp-loading">서버 인증 확인 중…</div>;
  if(!user)return <Login onLogin={u=>{sound.unlock(u?.username||u?.id||null);setUser(u);if(u?.must_change_password)setTab('settings');}} theme={theme} onTheme={()=>applyTheme(theme==='dark'?'light':'dark')}/>;

  const userDomains=domainsFor(user);
  const selectableDomains=userDomains.length?userDomains:Object.keys(DOMAIN_LABEL);
  const alarmCount=alarms.length;
  const row=replay?.row_num??replay?.rowNo??'—';
  const state=replay?.state||'—';
  const isPlaying=['playing','running','play'].includes(String(state).toLowerCase());
  const camMeta=CAMERA_STATE_META[normalizeCameraState(cameraStatus)]||CAMERA_STATE_META.no_signal;
  const title=TAB_TITLE[tab]||TAB_TITLE.stands;

  const selectedStandIndex=Math.max(0,standSummaries.findIndex(x=>x.id===selectedStand));
  const selectedStandSummary=standSummaries[selectedStandIndex];

  return <div className="mvp-shell">
    <header className="mvp-header">
      <Brand/>
      <div className="mvp-header-status">
        <i className={health?.status==='ok'||health?.db==='ok'?'ok':''}/>
        <span>{health?'API 연결 정상':'API 확인 중'}</span>
        <span className="mvp-divider">|</span>
        <span>파일 5 재생 · Row {row}</span>
        <span className="mvp-divider">|</span>
        <span>카메라: {camMeta.label}</span>
      </div>
      <div className="mvp-header-actions">
        <select
          className="mvp-header-domain-select"
          aria-label="담당 분야 필터"
          value={filterDomain}
          onChange={e=>setFilterDomain(e.target.value)}
        >
          <option value="all">전체 분야 ({openTotal})</option>
          {selectableDomains.map(d=>(
            <option key={d} value={d}>
              {DOMAIN_LABEL[d]||d} ({domainCounts[d]??0})
            </option>
          ))}
        </select>
        <div className="mvp-notif" ref={notifWrapRef}>
          <button
            type="button"
            className={'mvp-icon-btn mvp-notif-btn'+(ringingAlarms.length?' ringing':'')}
            aria-label={`알림: 경보 ${unreadCount}건, 시스템 오류 ${sysUnread}건 미확인`}
            aria-haspopup="dialog"
            aria-expanded={notifOpen}
            onClick={()=>setNotifOpen(v=>!v)}
          >
            {ringingAlarms.length?<BellRing size={18}/>:<Bell size={18}/>}
            {badgeCount>0&&<span className={'mvp-notif-badge'+(!unreadCount?' sys':'')}>{badgeCount>99?'99+':badgeCount}</span>}
            {sound.blocked&&sound.enabled&&!badgeCount&&<span className="mvp-notif-dot" aria-hidden="true"/>}
          </button>
          {notifOpen&&<div className="mvp-notif-panel" role="dialog" aria-label="알림">
            <div className="mvp-notif-head">
              <strong>알림</strong>
              <div>
                {ringingAlarms.length>0&&<button type="button" onClick={silenceAlarms}><VolumeX size={14}/> 경보음 끄기</button>}
                {notifTab==='alarms'&&unreadCount>0&&<button type="button" onClick={()=>markNotifRead(notifications.map(a=>a.alarm_id))}>모두 읽음</button>}
                {notifTab==='system'&&sysNotices.length>0&&<button type="button" onClick={()=>setSysNotices([])}>모두 지우기</button>}
              </div>
            </div>
            <div className="mvp-notif-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={notifTab==='alarms'} className={notifTab==='alarms'?'active':''} onClick={()=>setNotifTab('alarms')}>불량 경보{unreadCount>0&&<em>{unreadCount}</em>}</button>
              <button type="button" role="tab" aria-selected={notifTab==='system'} className={notifTab==='system'?'active':''} onClick={()=>setNotifTab('system')}>시스템{sysUnread>0&&<em className="err">{sysUnread}</em>}</button>
            </div>
            {notifTab==='system'?(!sysNotices.length?<p className="mvp-notif-empty">시스템 알림이 없습니다.</p>:
            <ul className="mvp-notif-list">
              {sysNotices.map(n=><li key={n.id}>
                <div className={`mvp-notif-item sys ${n.kind}`}>
                  {n.kind==='error'?<AlertTriangle size={16}/>:<Bell size={16}/>}
                  <span className="mvp-notif-body">
                    <b>{n.text}</b>
                    <small>{new Date(n.at).toLocaleTimeString('ko-KR')}{n.count>1?` · ${n.count}회 반복`:''}</small>
                  </span>
                </div>
              </li>)}
            </ul>):<>
            {sound.blocked&&sound.enabled&&<div className="mvp-notif-blocked">
              <span>브라우저가 경보음 자동 재생을 막았습니다.</span>
              <button type="button" onClick={()=>sound.unlock(userName)}><Volume2 size={14}/> 경보음 재생 허용</button>
            </div>}
            {!notifications.length?<p className="mvp-notif-empty">새로 감지된 불량 경보가 없습니다.</p>:
            <ul className="mvp-notif-list">
              {notifications.map(a=>{
                const unread=!readNotifIds.has(a.alarm_id);
                const ringing=ringingIdSet.has(a.alarm_id);
                return <li key={a.alarm_id}>
                  <button type="button" className={'mvp-notif-item'+(unread?' unread':'')+(ringing?' ringing':'')} onClick={()=>openNotification(a)}>
                    <AlertTriangle size={16}/>
                    <span className="mvp-notif-body">
                      <b>{ringing?'신규 불량 경보':'불량 경보'} · {alarmTarget(a)} {DOMAIN_LABEL[a.domain]||a.domain||''}</b>
                      <small>{fmtDate(a.latest?.sim_time||a.created_at)} · {STATUS_LABEL[a.status]||a.status||'—'}{a.summary?.decision?` · ${DECISION_LABEL[a.summary.decision]||a.summary.decision}`:''}</small>
                    </span>
                    <span className="mvp-notif-go">상세</span>
                  </button>
                </li>;
              })}
            </ul>}
            </>}
          </div>}
        </div>
        <ThemeButton theme={theme} onClick={()=>applyTheme(theme==='dark'?'light':'dark')}/>
        <button type="button" className="mvp-logout" onClick={logout} aria-label="로그아웃" title="로그아웃"><LogOut size={16} aria-hidden="true"/><span className="mvp-logout-label">로그아웃</span></button>
      </div>
    </header>
    <div className="mvp-body">
      <aside className="mvp-sidebar">
        <div className="mvp-side-label">MONITORING</div>
        <button type="button" className={tab==='overview'?'active':''} onClick={()=>setTab('overview')}><Activity/>통합 모니터링</button>
        <button type="button" className={tab==='stands'?'active':''} onClick={()=>setTab('stands')}><Wrench/>스탠드별 상세</button>
        {canViewCamera(user)&&<button type="button" className={tab==='camera'?'active':''} onClick={()=>setTab('camera')}><Camera/>설비 카메라 <em>{camMeta.label}</em></button>}
        <button type="button" className={tab==='quality'?'active':''} onClick={()=>setTab('quality')}><Activity/>데이터 품질</button>
        <button type="button" className={tab==='rolls'?'active':''} onClick={()=>setTab('rolls')}><Database/>작업롤 참조 현황</button>
        <button type="button" className={tab==='alarms'?'active':''} onClick={()=>setTab('alarms')}><AlertTriangle/>경보 및 조치 이력 <em>{alarmCount}</em></button>
        <div className="mvp-side-label">ANALYSIS</div>
        <button type="button" className={tab==='reports'?'active':''} onClick={()=>setTab('reports')}><BarChart3/>분석 산출물</button>
        <div className="mvp-side-label">WORKFLOW</div>
        <button type="button" className={tab==='handover'?'active':''} onClick={()=>setTab('handover')}><ClipboardList/>근무 인수인계</button>
        {canApprove(user)&&<button type="button" className={tab==='approvals'?'active':''} onClick={()=>setTab('approvals')}><ShieldCheck/>교체 요청 승인 <em>{approvals.length}</em></button>}
        <div className="mvp-side-label">SETTINGS</div>
        <button type="button" className={tab==='settings'?'active':''} onClick={()=>setTab('settings')}><Settings/>알림 설정</button>
        {canManageUsers(user)&&<button type="button" className={tab==='accounts'?'active':''} onClick={()=>setTab('accounts')}><Users/>계정 관리</button>}
        <div className="mvp-side-user">
          <b>{ROLE_LABEL[user.role]||user.role}</b>
          <span>{user.username}</span>
          <small>{userDomains.length?userDomains.map(d=>DOMAIN_LABEL[d]||d).join(' · '):'전 분야 권한'}</small>
        </div>
      </aside>
      <main className="mvp-main">
        <div className="mvp-page-head">
          <div>
            <span className="mvp-eyebrow">OPERATIONAL OVERVIEW · {filterDomain==='all'?'ALL DOMAINS':(DOMAIN_LABEL[filterDomain]||filterDomain)}</span>
            <h1>{title}</h1>
          </div>
          <button type="button" className="mvp-refresh" onClick={()=>refresh()} aria-label="새로고침" title="새로고침"><RefreshCw size={16} aria-hidden="true"/><span className="mvp-refresh-label">새로고침</span></button>
        </div>

        {tab==='overview'&&<>
          <section className="mvp-kpis">
            <article><small>API · DB 상태</small><strong>{health?'정상':'확인 중'}</strong><span>{health?.db==='ok'?'DB 연결 정상':health?.db_status||health?.database||'DB 상태 확인'}</span></article>
            <article><small>재생 상태 · 위치</small><strong>{isPlaying?'재생 중':state==='—'?'—':'일시정지'}</strong><span>Row {fmtNum(row)} / {fmtNum(replay?.last_row)}</span></article>
            <article><small>설비 카메라 가동 감지</small><strong>{camMeta.label}</strong><span>{camMeta.desc.split(' (')[0]}</span></article>
            <article><small>조회된 경보 ({filterDomain==='all'?'전체':DOMAIN_LABEL[filterDomain]||filterDomain})</small><strong>{alarmCount.toLocaleString('ko-KR')}</strong><span>현재 필터 기준 · 최신순</span></article>
          </section>

          <section className="mvp-domain-strip" aria-label="이상 4종 분야별 요약">
            {Object.entries(DOMAIN_LABEL).map(([key,label])=>(
              <button
                type="button"
                key={key}
                className={filterDomain===key?'active':''}
                onClick={()=>setFilterDomain(prev=>prev===key?'all':key)}
              >
                <span>{label}</span>
                <b>미종결 {domainCounts[key]??0}건</b>
              </button>
            ))}
          </section>

          <EquipmentMonitorPanel
            view={canViewCamera(user)?equipView:'3d'}
            onViewChange={changeEquipView}
            showCamera={canViewCamera(user)}
            camMeta={camMeta}
            scene={<StandScene3D stands={standSummaries} selected={selectedStand} onSelect={setSelectedStand} running={isPlaying} connected={Boolean(health?.status==='ok'||health?.db==='ok')}/>}
            camera={<EquipmentCameraPanel cameraStatus={cameraStatus} embedded onOpenFull={()=>setTab('camera')}/>}
            stands={standSummaries}
            selectedStand={selectedStand}
            onSelectStand={setSelectedStand}
            onOpenStand={()=>setTab('stands')}
          />

          <ReplayPanel
            replay={replay}
            isPlaying={isPlaying}
            speed={speed}
            seekRow={seekRow}
            onSeekRowChange={setSeekRow}
            canControl={canReplay(user)}
            busy={busy}
            onCommand={(command,extra)=>{if(command==='speed')setSpeed(extra.value);replayCommand(command,extra);}}
          />
          <section className="mvp-panel">
            <div className="mvp-panel-head"><div><span className="mvp-eyebrow">LATEST ALARMS</span><h2>최근 경보</h2></div><button className="mvp-text-btn" onClick={()=>setTab('alarms')}>전체 경보 보기 →</button></div>
            <AlarmTable alarms={recentAlarms} onDetail={setSelectedAlarm} compact/>
          </section>
        </>}

        {tab==='camera'&&canViewCamera(user)&&<EquipmentCameraPanel cameraStatus={cameraStatus}/>}
        {tab==='reports'&&<ReportsPanel api={api} user={user} replay={replay} labels={REPORT_LABELS}/>}

        {tab==='stands'&&<section className="mvp-panel">
          <div className="mvp-panel-head"><div><span className="mvp-eyebrow">STAND DETAIL</span><h2>{selectedStand} 상세 상태</h2></div><select value={selectedStand} onChange={e=>setSelectedStand(e.target.value)}>{standSummaries.map(x=><option key={x.id} value={x.id}>{x.id}</option>)}</select></div>
          <div className="mvp-kpis">
            <article><small>스탠드</small><strong>{selectedStand}</strong><span>5-Stand Tandem Cold Mill</span></article>
            <article><small>관련 경보</small><strong>{selectedStandSummary?.alarmCount||0}</strong><span>현재 재생 위치 기준</span></article>
            <article><small>최근 판정</small><strong>{selectedStandSummary?.latestAlarm?.summary?.decision||'—'}</strong><span>{selectedStandSummary?.latestAlarm?.summary?.model_name||'판정 데이터 없음'}</span></article>
            <article><small>작업롤 ID</small><strong>{selectedStandSummary?.roll||'—'}</strong><span>최근 경보 기준</span></article>
            <article><small>남은 코일 수 (RUL)</small><strong>{selectedStandSummary?.rul!=null?`${fmtNum(selectedStandSummary.rul)}코일`:'—'}</strong><span>{selectedStandSummary?.rul!=null?'롤숍 교체 계획 참고':'판정 결과에 RUL 값 없음'}</span></article>
          </div>
          {selectedStandSummary?.latestAlarm?<AlarmTable alarms={alarmsByStand[selectedStandIndex]} onDetail={setSelectedAlarm} onRefresh={refresh} user={user}/>:<p className="mvp-empty">현재 재생 위치까지 이 스탠드에 연결된 경보가 없습니다.</p>}
          <button className="mvp-text-btn" onClick={()=>setTab('overview')}>← 통합 모니터링으로 돌아가기</button>
        </section>}

        {tab==='quality'&&<section className="mvp-panel">
          <div className="mvp-panel-head"><div><span className="mvp-eyebrow">DATA QUALITY MONITORING</span><h2>데이터 수신 및 품질 상태</h2></div><span className="mvp-state"><i className={lastApiError?'':lastApiSuccess?'ok':''}/>{lastApiError?'확인 필요':lastApiSuccess?'API 응답 정상':'확인 중'}</span></div>
          <div className="mvp-kpis">
            <article><small>API 상태</small><strong>{health?.status==='ok'?'정상':health?'응답 확인':'미확인'}</strong><span>{lastApiError||'최근 상태 조회 기준'}</span></article>
            <article><small>DB 상태</small><strong>{health?.db==='ok'?'정상':health?.db||'미확인'}</strong><span>PM /health 응답</span></article>
            <article><small>누적 판정 건수</small><strong>{health?.judgments==null?'—':fmtNum(health.judgments)}</strong><span>PM 서버 누적</span></article>
            <article><small>재생 위치 범위</small><strong>{replay?.row_num!=null&&replay?.start_row!=null&&replay?.last_row!=null&&Number(replay.row_num)>=Number(replay.start_row)&&Number(replay.row_num)<=Number(replay.last_row)?'범위 내':'확인 필요'}</strong><span>{fmtNum(replay?.start_row)} ~ {fmtNum(replay?.last_row)}</span></article>
          </div>
          <div className="mvp-subpanel">
            <h3>연결 및 수신 상태</h3>
            <div className="mvp-quality-list">
              <div><span>마지막 정상 API 응답</span><b>{lastApiSuccess?fmtDate(lastApiSuccess):'아직 없음'}</b></div>
              <div><span>현재 재생 행</span><b>{fmtNum(replay?.row_num)}</b></div>
              <div><span>가상 시각</span><b>{fmtDate(replay?.sim_time)}</b></div>
              <div><span>재생 상태</span><b>{replay?.state||'—'}</b></div>
              <div><span>설비 카메라 상태</span><b>{camMeta.label}</b></div>
              <div><span>응답 수신 방식</span><b>3초 간격 자동 조회</b></div>
            </div>
          </div>
          <div className="mvp-equipment-actions"><button type="button" className="mvp-small-primary" onClick={()=>refresh()}>지금 다시 확인</button></div>
        </section>}

        {tab==='rolls'&&<section className="mvp-panel">
          <div className="mvp-panel-head"><div><span className="mvp-eyebrow">WORK ROLL REFERENCES</span><h2>경보에 연결된 작업롤 참조 현황</h2></div><span className="mvp-muted">{workRollReferences.length}개 식별</span></div>
          {!workRollReferences.length?<p className="mvp-empty">현재 조회된 경보에서 작업롤 식별 정보를 찾지 못했습니다.</p>:<div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>작업롤 ID</th><th>스탠드</th><th>장착 후 코일</th><th>연결 경보</th><th>최근 가상 시각</th><th>최근 경보</th></tr></thead><tbody>{workRollReferences.map(roll=><tr key={`${roll.stand ?? "unknown"}-${roll.rollId}`}><td>{roll.rollId}</td><td>{roll.stand==null?'—':`S${roll.stand}`}</td><td>{fmtNum(roll.coilsSinceInstall)}</td><td>{roll.alarms.length}</td><td>{fmtDate(roll.latestAt)}</td><td><button type="button" className="mvp-text-btn" onClick={()=>setSelectedAlarm(roll.alarms[0])}>경보 상세</button></td></tr>)}</tbody></table></div>}
        </section>}

        {tab==='alarms'&&<section className="mvp-panel">
          <div className="mvp-panel-head"><div><span className="mvp-eyebrow">ALARM MANAGEMENT</span><h2>경보 목록</h2></div><span className="mvp-muted">내 권한 분야 · 재생 위치까지</span></div>
          <div className="mvp-filters">
            <label><Search size={16}/><input value={search} onChange={e=>setSearch(e.target.value)} placeholder="경보·모델 검색"/></label>
            <select value={filterStatus} onChange={e=>setFilterStatus(e.target.value)}><option value="all">전체 상태</option><option value="open">미확인</option><option value="acknowledged">확인 완료</option><option value="in_progress">조치 중</option><option value="done">조치 완료</option></select>
            <select value={filterDomain} onChange={e=>setFilterDomain(e.target.value)}><option value="all">전체 분야</option>{selectableDomains.map(d=><option key={d} value={d}>{DOMAIN_LABEL[d]||d}</option>)}</select>
          </div>
          <AlarmTable alarms={visibleAlarms} onDetail={setSelectedAlarm} onRefresh={refresh} user={user}/>
          {nextBefore&&<div className="mvp-load-more"><button disabled={loadingMore} onClick={loadMoreAlarms}>{loadingMore?'불러오는 중…':'이전 경보 더 보기'}</button></div>}
        </section>}

                {tab==='approvals'&&canApprove(user)&&<section className="mvp-panel">
          <div className="mvp-panel-head"><div><span className="mvp-eyebrow">REPLACEMENT APPROVAL</span><h2>승인 대기 교체 요청</h2></div><span className="mvp-muted">{approvals.length}건</span></div>
          {!approvals.length?<p className="mvp-empty">승인 대기 중인 교체 요청이 없습니다.</p>:approvals.map(a=><article className="mvp-approval" key={a.action_id}><div><b>경보 #{a.alarm_id} · {DOMAIN_LABEL[a.domain]||a.domain}</b><span>{a.requested_by||a.username||'요청자 미상'} · {fmtDate(a.created_at)}</span><p>{a.reason||a.memo||'요청 사유 없음'}</p></div><div className="mvp-approval-actions"><input value={approvalReason[a.action_id]||''} onChange={e=>setApprovalReason(old=>({...old,[a.action_id]:e.target.value}))} placeholder="승인·반려 사유 (선택)"/><button disabled={busy} onClick={()=>approve(a.action_id,'approved')}>승인</button><button className="danger" disabled={busy} onClick={()=>approve(a.action_id,'rejected')}>반려</button></div></article>)}
        </section>}
        {tab==='approvals'&&canApprove(user)&&<ApprovalHistory api={api} labels={REPORT_LABELS}/>}
        {tab==='handover'&&<HandoverPanel api={api} user={user} labels={REPORT_LABELS} onOpenAlarm={setSelectedAlarm}/>}
        {tab==='settings'&&<SettingsPanel sound={sound} user={user} api={api} mustChangePassword={Boolean(user?.must_change_password)} onPasswordChanged={()=>setUser(u=>u&&({...u,must_change_password:false}))}/>}
        {tab==='accounts'&&canManageUsers(user)&&<AccountsPanel api={api} labels={REPORT_LABELS} roleLabels={ROLE_LABEL}/>}
        <footer className="mvp-footer">SteelTrust · ColdGuard Ai v1.2</footer>
      </main>
    </div>
    {flash&&<div className={`mvp-flash ${flash.kind}`} role={flash.kind==='error'?'alert':'status'} key={flash.id}>
      {flash.kind==='error'?<AlertTriangle size={16} aria-hidden="true"/>:<Bell size={16} aria-hidden="true"/>}
      <span>{flash.text}</span>
      <button type="button" aria-label="알림 닫기" onClick={()=>setFlash(null)}><X size={14}/></button>
    </div>}
    {selectedAlarm&&<AlarmDetail alarm={selectedAlarm} onClose={closeDetail}/>}
  </div>;
}

// 메인 설비 패널 보기 방식: [키, 버튼 글자]
const EQUIP_VIEWS=[['both','함께 보기'],['3d','3D 설비'],['camera','카메라']];

/**
 * 메인 '설비 모니터링' 패널: 3D 디지털 트윈(scene)과 카메라(camera)를 보기 방식에 따라 배치하고,
 * 아래에 S1~S5 스탠드 띠(경보 수·RUL)를 보여 준다. 카메라 권한이 없으면 3D만.
 */
function EquipmentMonitorPanel({view,onViewChange,showCamera,camMeta,scene,camera,stands,selectedStand,onSelectStand,onOpenStand}) {
  const show3d=view!=='camera';
  const showCam=showCamera&&view!=='3d';
  return <section className={`mvp-panel mvp-main-equipment mvp-equip view-${view}`}>
    <div className="mvp-panel-head">
      <div><span className="mvp-eyebrow">5-STAND DIGITAL TWIN · LIVE CAMERA</span><h2>설비 모니터링</h2></div>
      <div className="mvp-equip-tools">
        {showCamera&&<div className="mvp-replay-segment mvp-equip-switch" role="group" aria-label="설비 보기 방식">
          {EQUIP_VIEWS.map(([key,label])=><button type="button" key={key} className={view===key?'active':''} aria-pressed={view===key} onClick={()=>onViewChange(key)}>{label}</button>)}
        </div>}
        <span className="mvp-state"><i className="ok"/>공통 재생 연동</span>
        {showCamera&&view==='3d'&&<span className="mvp-equip-cam-hint">카메라 · {camMeta.label}</span>}
      </div>
    </div>
    <div className="mvp-equip-body">
      {show3d&&<div className="mvp-equip-scene cg-scene-zoom">{scene}</div>}
      {showCam&&<div className="mvp-equip-camera">{camera}</div>}
    </div>
    <div className="mvp-stand-strip">{stands.map(stand=><button type="button" key={stand.id} className={selectedStand===stand.id?'active':''} aria-pressed={selectedStand===stand.id} onClick={()=>onSelectStand(stand.id)}><b>{stand.id}</b><span>{stand.alarmCount?`경보 ${stand.alarmCount}건`:'경보 데이터 없음'}{stand.rul!=null?` · RUL ${stand.rul}코일`:''}</span></button>)}</div>
    <div className="mvp-equipment-actions"><button type="button" className="mvp-text-btn" onClick={onOpenStand}>선택 스탠드 상세 보기 →</button></div>
  </section>;
}

const REPLAY_SPEEDS=[1,2,5,10,20];   // 배속 버튼 (초당 코일 수)
// 서버 재생 상태 문자열 → 화면 글자·색 (예전 서버 표기까지 받아 준다)
const REPLAY_STATE_META={
  playing:{label:'재생 중',tone:'ok'},running:{label:'재생 중',tone:'ok'},play:{label:'재생 중',tone:'ok'},
  paused:{label:'일시정지',tone:'warn'},pause:{label:'일시정지',tone:'warn'},
  stopped:{label:'정지',tone:'idle'},idle:{label:'대기',tone:'idle'},ended:{label:'재생 완료',tone:'idle'},finished:{label:'재생 완료',tone:'idle'}
};

/**
 * 공통 데이터 재생 패널: 모든 사용자가 같은 재생 위치를 본다.
 * 진행 막대(시작~끝 행 중 현재 위치), 재생/일시정지, 배속, +100코일, Row 이동, 시연 구간 바로가기.
 * 조작 권한이 없는 계정은 보기만 가능.
 */
function ReplayPanel({replay,isPlaying,speed,seekRow,onSeekRowChange,canControl,busy,onCommand}) {
  const rawState=String(replay?.state||'').toLowerCase();
  const stateMeta=REPLAY_STATE_META[rawState]||{label:replay?.state||'확인 중',tone:'idle'};
  const row=Number(replay?.row_num??replay?.rowNo);
  const startRow=Number(replay?.start_row);
  const lastRow=Number(replay?.last_row);
  const hasRange=Number.isFinite(startRow)&&Number.isFinite(lastRow)&&lastRow>startRow;
  const percent=hasRange&&Number.isFinite(row)?Math.min(100,Math.max(0,((row-startRow)/(lastRow-startRow))*100)):null;
  const currentSpeed=Number(replay?.speed??speed);
  const seekNum=Number(seekRow);
  const seekValid=/^\d+$/.test(String(seekRow))&&(!hasRange||(seekNum>=startRow&&seekNum<=lastRow));
  const disabled=busy||!canControl;
  const submitSeek=e=>{e.preventDefault();if(!disabled&&seekValid)onCommand('seek',{row_num:seekNum});};
  return <section className="mvp-panel mvp-replay">
    <div className="mvp-panel-head">
      <div><span className="mvp-eyebrow">SHARED REPLAY CONTROL</span><h2>공통 데이터 재생</h2></div>
      <span className={`mvp-replay-badge ${stateMeta.tone}`}><i aria-hidden="true"/>{stateMeta.label}</span>
    </div>

    <div className="mvp-replay-progress">
      <div className="mvp-replay-progress-top">
        <div><small>현재 Row</small><b>{fmtNum(replay?.row_num??replay?.rowNo)}</b></div>
        <div className="mvp-replay-progress-meta"><span title="데이터 기준 가상 시각">가상 시각 {fmtDate(replay?.sim_time)}</span>{percent!=null&&<strong>{percent.toFixed(1)}%</strong>}</div>
      </div>
      <div className="mvp-replay-track" role="progressbar" aria-label="재생 진행률" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent==null?undefined:Math.round(percent)}>
        <span style={{width:`${percent??0}%`}}/>
      </div>
      <div className="mvp-replay-range"><span>{fmtNum(replay?.start_row)}</span><span>재생 구간 · {Number.isFinite(currentSpeed)?`${fmtNum(currentSpeed)} 코일/초`:'—'}</span><span>{fmtNum(replay?.last_row)}</span></div>
    </div>

    <div className="mvp-replay-toolbar">
      <button
        type="button"
        className={'mvp-replay-primary'+(isPlaying?' is-playing':'')}
        disabled={disabled}
        onClick={()=>onCommand(isPlaying?'pause':'play')}
      >
        {isPlaying?<CirclePause size={18} aria-hidden="true"/>:<CirclePlay size={18} aria-hidden="true"/>}
        {isPlaying?'일시정지':'재생'}
      </button>

      <div className="mvp-replay-group" role="group" aria-label="재생 배속 (코일/초)">
        <span className="mvp-replay-group-label">배속</span>
        <div className="mvp-replay-segment">
          {REPLAY_SPEEDS.map(v=><button
            type="button"
            key={v}
            className={currentSpeed===v?'active':''}
            aria-pressed={currentSpeed===v}
            disabled={disabled}
            onClick={()=>{if(currentSpeed!==v)onCommand('speed',{value:v});}}
          >{v}×</button>)}
        </div>
      </div>

      <button type="button" className="mvp-replay-btn" disabled={disabled} onClick={()=>onCommand('step',{value:100})}>+100 코일</button>

      <form className={'mvp-replay-seek'+(seekRow&&!seekValid?' invalid':'')} onSubmit={submitSeek}>
        <label htmlFor="mvp-replay-seek-input">Row 이동</label>
        <input
          id="mvp-replay-seek-input"
          value={seekRow}
          onChange={e=>onSeekRowChange(e.target.value.replace(/[^\d]/g,''))}
          inputMode="numeric"
          placeholder={hasRange?`${startRow}~${lastRow}`:'Row 번호'}
          aria-invalid={Boolean(seekRow)&&!seekValid}
          disabled={!canControl}
        />
        <button type="submit" disabled={disabled||!seekValid}>이동</button>
      </form>
    </div>
    {!canControl&&<p className="mvp-replay-note">조회 전용 계정입니다. 재생 제어는 관리자 권한이 필요합니다.</p>}
    {canControl&&<DemoScenarios replay={replay} canControl={canControl} busy={busy} onSeek={row=>{onSeekRowChange(String(row));onCommand('seek',{row_num:row});}}/>}
    {canControl&&seekRow&&!seekValid&&hasRange&&<p className="mvp-replay-note warn">이동할 Row는 {fmtNum(startRow)} ~ {fmtNum(lastRow)} 범위로 입력하세요.</p>}
  </section>;
}

// 경보 대상 표시: 롤 번호 > 스탠드(S1~S5) > 묶음 키 순으로 있는 것을 쓴다
function alarmTarget(a) {
  if(a?.roll?.roll_id)return `롤 ${a.roll.roll_id}`;
  if(a?.stand!=null&&a.stand!=='')return String(a.stand).toUpperCase().startsWith('S')?String(a.stand):`S${a.stand}`;
  return a?.group_key||'대상 미상';
}

/**
 * 경보 표. compact면 '조치' 칸을 뺀 요약형(메인 최근 경보).
 * memo: 같은 경보 배열이 들어오면 다시 그리지 않는다 (재생 위치가 1초마다 바뀌어도 표는 그대로).
 */
const AlarmTable=memo(function AlarmTable({alarms,onDetail,onRefresh,user,compact=false}) {
  if(!alarms.length)return <p className="mvp-empty">표시할 경보가 없습니다.</p>;
  return <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>발생 시각</th><th>분야</th><th>대상</th><th>판정</th><th>점수</th><th>상태</th><th>근거</th>{!compact&&<th>조치</th>}</tr></thead><tbody>{alarms.map(a=><tr key={a.alarm_id}><td>{fmtDate(a.latest?.sim_time||a.created_at)}</td><td>{DOMAIN_LABEL[a.domain]||a.domain}</td><td>{a.roll?.roll_id|| (a.stand?`S${a.stand}`:a.group_key||'—')}</td><td><span className={`mvp-decision ${a.summary?.decision||''}`}>{DECISION_LABEL[a.summary?.decision]||a.summary?.decision||'—'}</span></td><td>{fmtNum(a.summary?.score)}</td><td><span className={`mvp-status ${a.status}`}>{STATUS_LABEL[a.status]||a.status}</span></td><td><button className="mvp-text-btn" onClick={()=>onDetail(a)}>상세 보기</button></td>{!compact&&<td><AlarmActions alarm={a} user={user} onDone={onRefresh}/></td>}</tr>)}</tbody></table></div>;
});
