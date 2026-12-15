// ColdGuard AI 대시보드 본체 (로그인 뒤 모든 탭)
// 파일 구성 (위에서 아래 순서)
//   1. 상수·라벨·권한 도우미, api() 호출 함수
//   2. 로그인 화면 (Login)
//   3. 설비 카메라: 실제 HLS(LiveCameraPanel) / 시뮬레이션 영상 5대(SimCameraPanel·SimCamTile·SimCamZoom) / AI 사진 검사
//   4. 경보 상세·조치 버튼·스탠드 옆 패널
//   5. MvpDashboard(): 상태·주기 조회(재생 1초, 경보 등 3초)·탭 이동·화면 조립
//   6. 화면 조각: 설비 패널, 재생 패널, 승인 카드, 경보 표
// 서버 데이터는 모두 '재생 위치까지'만 온다 (미래 차단). 화면은 서버 값을 보여 주기만 하고 판정을 만들지 않는다.
import React, {Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {Activity, AlertTriangle, ArrowRight, ChevronLeft, ChevronRight, BarChart3, Bell, Check, ClipboardList, Clock3, Cpu, MessageSquareText, Settings, Users, BellRing, Camera, CirclePause, CirclePlay, Database, Eye, EyeOff, ImageUp, KeyRound, LogOut, Maximize2, Moon, RefreshCw, Search, ShieldCheck, Smartphone, Sun, UserCheck, Video, VideoOff, Volume2, VolumeX, Wrench, X} from 'lucide-react';
import { useAlarmSound } from './useAlarmSound.js';
import {AccountsPanel, ApprovalHistory, DemoScenarios, HandoverPanel, LifecycleTimeline, MethodCompare, ModelsPanel, SettingsPanel} from './ExtraPanels.jsx';
import {usePushRoute} from './PushSettings.jsx';
import './apiMvp.css';
// 무거운 화면은 처음 쓸 때 따로 내려받는다 (코드 분할): 3D 설비(three.js ≈ 600KB)와 분석 리포트.
// 로그인 화면·첫 화면이 이 코드를 기다리지 않아 앱 첫 로딩이 빨라진다
const StandScene3D = lazy(() => import('./StandScene3D.jsx'));
const ReportsPanel = lazy(() => import('./ReportsPanel.jsx'));
const LazyFallback = ({text}) => <div className="mvp-lazy-loading" role="status">{text}</div>;
import SidebarStatus from './SidebarStatus.jsx';
import CamAiVideo from './CamAiVideo.jsx';
import './industrialUI.css';
import './coldguard.css';
import './shellLayout.css';

const API = '/api';
const CAM_HLS_DEFAULT = '/cam/index.m3u8';
// 카메라 API(/api/camera/status)가 없는 서버에서는 CR7-DET로 만든 표면검사 시뮬레이션 영상을 보여 준다
// (cam/surface/make_cr7_inspection_video.py 로 생성 → web/public/media/)
// 스탠드마다 출측 표면검사 카메라 1대: CAM-01(S1) ~ CAM-05(S5). 파일은 web/public/media/cam0N_surface.mp4·_events.json
// 어떤 스탠드 영상이 없으면 CAM-01 영상을 offset 초만큼 어긋나게 틀어 대신 보여 준다
// 영상은 브라우저가 7일 캐시한다(nginx /media/). 영상을 바꾸면 이 값을 올려야 새 파일을 받는다
const SIM_MEDIA_VER = '20261211';
const SIM_CAMS = [1, 2, 3, 4, 5].map(n => ({
  stand: `S${n}`, id: `CAM-0${n}`,
  url: `/media/cam0${n}_surface.mp4?v=${SIM_MEDIA_VER}`, events: `/media/cam0${n}_surface_events.json`,
  offset: (n - 1) * 11.7,
}));
const simCamOf = stand => SIM_CAMS.find(c => c.stand === stand) || SIM_CAMS[0];
// 스탠드 사이 시차: 같은 강판 구간이 S1을 먼저 지나고 S5를 마지막에 지난다.
// 영상 파일은 '같은 시각 = 같은 구간'으로 맞춰져 있으므로, 화면에서는 앞 스탠드를 이만큼씩 앞당겨 튼다
// (S1 = S5보다 4×값 앞). 판정기·DB는 그대로이고, 노란 띠는 가로 위치만 쓰므로 어긋나지 않는다
const CAM_LEAD_SEC = 1.0;
const camLeadOf = cam => (5 - (Number(String(cam?.stand || '').slice(1)) || 5)) * CAM_LEAD_SEC;
const simCamEventsCache = new Map();
const loadSimCamEvents = url => {
  if (!simCamEventsCache.has(url)) simCamEventsCache.set(url, fetch(url, {cache: 'no-cache'})
    .then(r => (r.ok && (r.headers.get('content-type') || '').includes('json') ? r.json() : null)).catch(() => null));
  return simCamEventsCache.get(url);
};
const fmtClock = t => `${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(1).padStart(4, '0')}`;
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
const ALLOWED_TABS = new Set(['overview','stands','alarms','approvals','quality','rolls','camera','reports','handover','settings','accounts','models']);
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

const DEMO_ACCOUNTS = [
  {id:'operator01', role:'operator', domain:null, label:'운전원 (전 분야 1차 확인)', group:'운전·관리'},
  {id:'workroll01', role:'engineer', domain:'workroll', label:'작업롤 담당 (롤샵)', group:'분야 담당'},
  {id:'bearing01', role:'engineer', domain:'bearing', label:'베어링 담당 (기계정비)', group:'분야 담당'},
  {id:'electrical01', role:'engineer', domain:'electrical', label:'전기 담당 (전기정비)', group:'분야 담당'},
  {id:'reduction01', role:'engineer', domain:'reduction', label:'압하 담당 (공정기술)', group:'분야 담당'},
  {id:'workroll_lead', role:'lead', domain:'workroll', label:'작업롤 반장 (교체 승인)', group:'분야 반장'},
  {id:'bearing_lead', role:'lead', domain:'bearing', label:'베어링 반장 (교체 승인)', group:'분야 반장'},
  {id:'electrical_lead', role:'lead', domain:'electrical', label:'전기 반장 (교체 승인)', group:'분야 반장'},
  {id:'reduction_lead', role:'lead', domain:'reduction', label:'압하 반장 (교체 승인)', group:'분야 반장'},
  {id:'manager01', role:'manager', domain:null, label:'공장 관리자 (전체 조회·승인 현황)', group:'운전·관리'},
  {id:'admin01', role:'admin', domain:null, label:'시스템 관리자 (계정·재생)', group:'운전·관리'},
];

// 로그인 화면 '계정 빠른 선택': 서버의 실제 계정 목록(/api/auth/accounts)으로만 만든다.
// 관리자가 아이디·역할·분야를 바꾸거나 계정을 추가·중지하면 그대로 반영된다.
// 서버가 목록을 주지 않으면(LOGIN_ACCOUNT_LIST=off) 고정 목록을 보여 주지 않는다: 고정 목록은 바뀐 아이디를 모르기 때문.
// 위 DEMO_ACCOUNTS 는 기본 계정의 설명 문구를 붙이는 데만 쓴다.
const ACCOUNT_GROUP = {operator:'운전·관리', manager:'운전·관리', admin:'운전·관리', viewer:'운전·관리', engineer:'분야 담당', lead:'분야 반장'};
const GROUP_ORDER = ['운전·관리','분야 담당','분야 반장'];
function accountLabel(role, domains) {
  const list = (domains||[]).includes('all') ? [] : (domains||[]).filter(d => d in DOMAIN_LABEL);
  const names = list.map(d => DOMAIN_LABEL[d]).join('·');
  switch (role) {
    case 'operator': return '운전원 (전 분야 1차 확인)';
    case 'engineer': return names ? `${names} 담당` : '분야 담당 (전 분야)';
    case 'lead': return names ? `${names} 반장 (교체 승인)` : '분야 반장 (전 분야 교체 승인)';
    case 'manager': return '공장 관리자 (전체 조회·승인 현황)';
    case 'admin': return '시스템 관리자 (계정·재생)';
    case 'viewer': return '조회 전용';
    default: return ROLE_LABEL[role] || role;
  }
}
function toQuickAccounts(items) {
  return items.map(u => {
    const domains = Array.isArray(u.domains) ? u.domains : [];
    const known = DEMO_ACCOUNTS.find(a => a.id === u.username && a.role === u.role &&
      (a.domain ? domains.length === 1 && domains[0] === a.domain : domains.includes('all')));
    return {id: u.username, role: u.role, domain: domains.length === 1 && domains[0] !== 'all' ? domains[0] : null,
            label: known ? known.label : accountLabel(u.role, domains), group: ACCOUNT_GROUP[u.role] || '운전·관리'};
  });
}
// 계정 빠른 선택 정렬: 위 탭 순서(운전·관리 → 분야 담당 → 분야 반장), 같은 탭 안에서는 아이디 순
// (영문 a→z 먼저, 한글 아이디는 그 뒤 가나다 순, 숫자는 크기 순: user2 → user10, 대소문자 구분 없음)
const isHangulId = id => /^[\uac00-\ud7a3\u3131-\u318e]/.test(id);
const sortQuickAccounts = list => [...list].sort((a, b) =>
  GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group)
  || Number(isHangulId(a.id)) - Number(isHangulId(b.id))
  || a.id.localeCompare(b.id, 'ko', {numeric: true, sensitivity: 'base'}));

// ========== 1. 서버 호출 · 표시 도우미 ==========
// API 호출: 세션 쿠키 포함·캐시 안 함. 실패하면 서버 오류 형식({error:{code,message}})의 메시지를 담은 Error를 던진다
// (error.status = HTTP 코드, error.code = 서버 오류 코드 — 401이면 로그인 화면으로, duplicate면 목록에서 빼기 등에 씀)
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
const fmtDate = value => {
  if(!value)return '—';
  const date=new Date(value);
  return Number.isNaN(date.getTime())?'—':date.toLocaleString('ko-KR');
};
const fmtNum = value => {
  if(value==null||value===''||!Number.isFinite(Number(value)))return '—';
  return Number(value).toLocaleString('ko-KR',{maximumFractionDigits:4});
};

// 담당 분야 목록. 서버는 전 분야 권한을 'all'로 주므로(api/app/main.py) 'all'이 있으면 빈 배열(= 전 분야)로 바꾼다.
// 이렇게 해야 분야 필터에 'all (0)' 같은 가짜 항목이 생기지 않고, 관리자도 모든 분야 경보에 조치할 수 있다.
const domainsFor = user => {
  const raw = Array.isArray(user?.domains) && user.domains.length ? user.domains
    : typeof user?.domain === 'string' && user.domain ? [user.domain] : [];
  if (raw.includes('all')) return [];
  return raw.filter(d => d in DOMAIN_LABEL);
};

// ---------- 권한 ----------
// 서버가 권한 목록(permissions)을 주면 그것을, 아니면 역할(role) 기준 기본값을 쓴다.
// 화면 버튼을 숨기는 용도일 뿐이고, 실제 허용 여부는 API·DB 규칙이 다시 검사한다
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

// 공통 데이터 재생(시연용 시간 조작)은 시스템 관리자(admin)만 보고 조작한다.
// 다른 역할에는 재생 패널·재생 바로가기 자체를 그리지 않는다 (서버도 POST /api/replay를 admin만 허용).
const canReplay = user => user?.role === 'admin';

const canAct = user => hasPermission(
  user,
  'alarm:act',
  ['operator','engineer','lead','manager','admin'].includes(user?.role)
);

// 교체 요청 승인·반려는 DB 규칙(db/05_logic.sql ④)상 '같은 분야를 맡은 반장(lead)'만 할 수 있다.
// 공장 관리자는 승인 대기·이력을 볼 수만 있다 (버튼을 보여 주면 누를 때마다 서버가 거부함).
const canApprove = user => hasPermission(
  user,
  'replacement:approve',
  user?.role === 'lead'
);
const canViewApprovals = user => canApprove(user) || user?.role === 'manager';

// 모델 관리: 조회는 시스템 관리자·공장 관리자, 승인·되돌리기는 시스템 관리자만 (API /api/models 와 같은 기준)
const canViewModels = user => user?.role === 'admin' || user?.role === 'manager';
const canSwitchModels = user => user?.role === 'admin';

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

// 좌측 상단 프로젝트명 배너. onClick 을 주면 버튼이 된다 (대시보드: 누르면 통합 모니터링으로)
function Brand({onClick, title}) {
  const inner = <>
    <span className="cg-symbol" aria-hidden="true">
      <img className="cg-mark-light" src={LOGO_MARK} alt="" />
      <img className="cg-mark-dark" src={LOGO_MARK_DARK} alt="" onError={e=>{e.currentTarget.onerror=null;e.currentTarget.src=LOGO_MARK;}} />
    </span>
    <div><b>ColdGuard <em>Ai</em></b><small>SteelTrust · Predictive Maintenance</small></div>
  </>;
  if (!onClick) return <div className="cg-brand">{inner}</div>;
  return <button type="button" className="cg-brand cg-brand-link" onClick={onClick} title={title} aria-label={title}>{inner}</button>;
}

function ThemeButton({theme, onClick}) {
  const dark = theme === 'dark';
  const label = dark ? '라이트 모드로 전환' : '다크 모드로 전환';
  return <button type="button" className="cg-theme" aria-label={label} title={label} onClick={onClick}>
    {dark ? <Sun aria-hidden="true"/> : <Moon aria-hidden="true"/>}
  </button>;
}

// ========== 2. 로그인 화면 ==========
// 계정 빠른 선택(/api/auth/accounts, 서버 .env LOGIN_ACCOUNT_LIST=off면 목록 숨김) · 아이디 기억(localStorage)
function Login({onLogin, theme, onTheme, notice}) {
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
  const [quickAccounts,setQuickAccounts]=useState([]);
  const [quickState,setQuickState]=useState('loading');   // loading | ok | off(서버가 목록 비공개) | error
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const passwordInputRef=useRef(null);

  // 계정 목록은 로그인 화면을 열 때마다, 그리고 창으로 다시 돌아올 때마다 서버에서 새로 받는다
  // (다른 창·기기에서 관리자가 아이디를 바꿔도 로그인 화면을 새로 고치지 않고 반영)
  useEffect(()=>{
    let controller=null;
    const load=()=>{
      controller?.abort();
      const c=new AbortController();
      controller=c;
      api('/auth/accounts',{signal:c.signal})
        .then(v=>{
          if(c.signal.aborted)return;
          const items=Array.isArray(v?.items)?v.items:[];
          const list=sortQuickAccounts(toQuickAccounts(items));
          setQuickAccounts(list);
          setQuickState('ok');
          // 저장해 둔 아이디가 더 이상 없으면(관리자가 바꿈) 입력칸·저장값을 비운다
          setUsername(prev=>{
            const name=prev.trim();
            let saved='';
            try{saved=localStorage.getItem(REMEMBER_USER_KEY)||'';}catch{}
            if(!name||name!==saved||list.some(acc=>acc.id===name))return prev;
            try{localStorage.removeItem(REMEMBER_USER_KEY);}catch{}
            return '';
          });
        })
        .catch(e=>{
          if(e?.name==='AbortError'||c.signal.aborted)return;
          setQuickAccounts([]);
          setQuickState(e?.status===404?'off':'error');
        });
    };
    load();
    const onVisible=()=>{if(document.visibilityState==='visible')load();};
    window.addEventListener('focus',load);
    document.addEventListener('visibilitychange',onVisible);
    return()=>{
      controller?.abort();
      window.removeEventListener('focus',load);
      document.removeEventListener('visibilitychange',onVisible);
    };
  },[]);

  const filteredDemoAccounts=useMemo(
    ()=>selectedGroup==='전체'?quickAccounts:quickAccounts.filter(acc=>acc.group===selectedGroup),
    [selectedGroup,quickAccounts]
  );

  const selectedAccountMeta=useMemo(
    ()=>quickAccounts.find(acc=>acc.id===username.trim())||null,
    [username,quickAccounts]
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
              placeholder="아이디 입력"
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

        {notice&&!error&&<div className="mvp-warn-inline" role="status">{notice}</div>}
        {error&&<div className="mvp-error" role="alert">{error}</div>}
        <button className="mvp-primary" disabled={busy}>{busy?'서버 인증 중…':'대시보드 접속'}</button>
        {/* 앱 안(Capacitor)에서는 숨김: 웹으로 들어온 사람에게만 Android 앱 설치 안내 */}
        {!window.Capacitor?.isNativePlatform?.()&&<a className="cg-app-download" href="/app/">
          <Smartphone size={15}/><span>휴대폰 앱 설치 (Android)</span><ArrowRight size={14}/>
        </a>}
      </form>

      <aside className="mvp-demo-panel" aria-label="계정 빠른 선택">
        <div className="mvp-demo-head">
          <div>
            <h2>계정 빠른 선택</h2>
          </div>
          {quickState==='ok'&&<div className="mvp-demo-tabs">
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
          </div>}
        </div>
        {quickState!=='ok'&&<p className="mvp-demo-empty">{
          quickState==='loading'?'계정 목록을 불러오는 중…'
          :quickState==='off'?'이 서버는 로그인 화면에 계정 목록을 공개하지 않습니다. 아이디를 직접 입력하세요.'
          :'계정 목록을 불러오지 못했습니다. 아이디를 직접 입력하세요.'}</p>}
        {quickState==='ok'&&!filteredDemoAccounts.length&&<p className="mvp-demo-empty">이 분류에 사용 중인 계정이 없습니다.</p>}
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

// 설비 카메라 패널. 실제 카메라(HLS)면 한 화면, 시뮬레이션이면 스탠드별 표면검사 카메라 5대(S1~S5)
function EquipmentCameraPanel(props) {
  if (props.cameraStatus?.simulated) return <SimCameraPanel {...props}/>;
  return <LiveCameraPanel {...props}/>;
}

// ========== 3. 설비 카메라 ==========
// 실제 카메라(HLS 스트림)가 있으면 LiveCameraPanel, 서버에 카메라 API가 없으면 시뮬레이션 영상 5대(SimCameraPanel)
function LiveCameraPanel({cameraStatus, compact=false, onOpenFull, embedded=false}) {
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
    const handleNativeError = () => { if (!cancelled) setPlayerError('영상 스트림 대기 중'); };
    videoEl.loop = false;
    videoEl.src = streamUrl;
    videoEl.addEventListener('error', handleNativeError);
    videoEl.play().catch(()=>{});
    return () => {
      cancelled = true;
      videoEl.removeEventListener('error', handleNativeError);
    };
  },[streamUrl, reloadTick]);

  const badge = <CamStateBadge stateKey={stateKey} meta={meta}/>;
  const body = <div className="mvp-camera-body">
      <div className="mvp-camera-viewport">
        <video ref={videoRef} muted autoPlay playsInline preload="auto" controls={!compact&&!embedded} poster={LOGO_FULL}/>
        <div className="mvp-camera-hud">
          <span>CAM-01 · 5-STAND TCM LINE</span>
          <span>{meta.label}</span>
        </div>
        {playerError&&<div className="mvp-camera-overlay"><Camera size={22}/><b>{playerError}</b></div>}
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
        <button type="button" className="cg-btn sm icon" onClick={()=>setReloadTick(t=>t+1)} aria-label="영상 재연결" title="영상 재연결"><RefreshCw size={15} aria-hidden="true"/></button>
        {onOpenFull&&<button type="button" className="cg-btn sm icon" onClick={onOpenFull} aria-label="카메라 화면 크게 보기" title="크게 보기"><Maximize2 size={15} aria-hidden="true"/></button>}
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
        <button type="button" className="cg-btn sm" onClick={()=>setReloadTick(t=>t+1)}><RefreshCw size={14} aria-hidden="true"/>영상 재연결</button>
        {compact&&onOpenFull&&<button type="button" className="cg-btn sm" onClick={onOpenFull}><Maximize2 size={14} aria-hidden="true"/>확대 보기</button>}
      </div>
    </div>
    {body}
    {!compact&&<CamAiUpload/>}
  </section>;
}

function CamStateBadge({stateKey, meta}) {
  return <span className={`mvp-cam-badge ${meta.badgeClass}`}>
    {stateKey==='running'?<Video size={13}/>:<VideoOff size={13}/>}
    {meta.label}
  </span>;
}

// 표면 판정기(cv-worker)가 DB에 남긴 판정: /api/surface/coils. 판정이 하나라도 있으면 영상 시각·AI 상자·원인 스탠드를 DB 기준으로 보여 준다
// (없거나 권한이 없으면 null → 기존 영상 json 방식 그대로)
function useSurfaceDb(enabled=true) {
  const [db, setDb] = useState(null);
  useEffect(()=>{
    if (!enabled) { setDb(null); return undefined; }
    let live = true, timer = null;
    const tick = async () => {
      try {
        const d = await api('/surface/coils?limit=30');
        if (live) setDb(Array.isArray(d?.items) && d.items.length ? d : null);
      } catch { if (live) setDb(null); }
      if (live) timer = setTimeout(tick, 2000);
    };
    tick();
    return () => { live = false; clearTimeout(timer); };
  },[enabled]);
  return db;
}
const SURFACE_SRC_W = 1280;   // cams_meta.json size[0]
const standNo = s => Number(String(s).replace(/\D/g, ''));
// 최신 코일에서 이 스탠드 판정 (원인 스탠드인지 포함)
function surfaceAt(db, stand) {
  const coil = db?.items?.[0];
  if (!coil) return null;
  const n = standNo(stand);
  return {coil, st: coil.stands.find(x => x.stand === n) || null, origin: (coil.origin_stands || []).includes(n)};
}

// 시뮬레이션 카메라 한 대의 영상·이벤트. 그 스탠드 영상 파일이 없으면 CAM-01 영상을 시간을 어긋나게 틀어 대신 보여 준다
function useSimCamVideo(cam, running, reloadTick, syncT=null, startAt=0) {
  const videoRef = useRef(null);
  const runningRef = useRef(running);
  runningRef.current = running;
  const startAtRef = useRef(startAt);   // 확대 보기: 작은 화면이 재생하던 위치부터 이어서
  const [fallback, setFallback] = useState(false);
  const [info, setInfo] = useState(null);
  const [time, setTime] = useState(0);
  const [error, setError] = useState('');
  const src = fallback ? SIM_CAMS[0] : cam;
  const lead = camLeadOf(cam);
  const syncRef = useRef(syncT);
  syncRef.current = syncT == null ? null : syncT + lead;

  useEffect(()=>{ setFallback(false); },[cam.url]);

  useEffect(()=>{
    let live = true;
    setInfo(null);
    loadSimCamEvents(src.events).then(v => { if (live) setInfo(v); });
    return () => { live = false; };
  },[src.events]);

  useEffect(()=>{
    const videoEl = videoRef.current;
    if (!videoEl) return undefined;
    setError(''); setTime(0);
    let cancelled = false;
    const offset = fallback ? cam.offset : 0;
    const onError = () => {
      if (cancelled) return;
      if (!fallback && cam.url !== SIM_CAMS[0].url) setFallback(true);
      else setError('시뮬레이션 영상 파일을 찾지 못했습니다');
    };
    const onTime = () => setTime(videoEl.currentTime || 0);
    // 정지 상태로 열면 첫 프레임이 안 그려져 검은 화면이 되므로 살짝 넘긴다. 대신 트는 영상은 카메라마다 다른 위치부터
    const onLoaded = () => {
      const d = videoEl.duration;
      // DB 모드: 처음부터 판정기 시각으로 바로 간다 (0초부터 받다가 다시 옮기면 처음 화면이 늦게 뜬다)
      // 그 밖에는 확대 보기로 열 때 칸이 보던 위치(startAt)부터
      const from = startAtRef.current;
      startAtRef.current = 0;
      if (!fallback && syncRef.current != null && Number.isFinite(d) && d > 0) videoEl.currentTime = syncRef.current % d;
      else if (from > 0 && Number.isFinite(d) && d > 0) videoEl.currentTime = from % d;
      else if (offset && Number.isFinite(d) && d > 0) videoEl.currentTime = offset % d;
      else if (videoEl.currentTime === 0) videoEl.currentTime = 0.05;
    };
    videoEl.loop = true;
    videoEl.src = src.url;
    videoEl.addEventListener('loadedmetadata', onLoaded);
    videoEl.addEventListener('error', onError);
    videoEl.addEventListener('timeupdate', onTime);
    if (runningRef.current) videoEl.play().catch(()=>{});
    return () => {
      cancelled = true;
      videoEl.removeEventListener('loadedmetadata', onLoaded);
      videoEl.removeEventListener('error', onError);
      videoEl.removeEventListener('timeupdate', onTime);
    };
  },[src.url, reloadTick, fallback, cam.offset, cam.url]);

  // 공통 재생이 돌면 영상도 돌고, 멈추면 영상도 멈춘다 (가동/정지 상태와 일치)
  useEffect(()=>{
    const videoEl = videoRef.current;
    if (!videoEl) return;
    if (running) videoEl.play().catch(()=>{});
    else videoEl.pause();
  },[running]);

  // DB 모드: 판정기가 본 영상 시각(t)에 맞춘다. 1.5초 넘게 어긋날 때만 옮겨서 영상이 덜 튄다
  useEffect(()=>{
    const videoEl = videoRef.current;
    if (!videoEl || syncT == null || fallback) return;
    const d = videoEl.duration;
    const t = syncT + lead;
    const target = Number.isFinite(d) && d > 0 ? t % d : t;
    if (Math.abs((videoEl.currentTime || 0) - target) > 1.5) videoEl.currentTime = target;
  },[syncT, fallback, lead]);

  return {videoRef, info, time, error, fallback};
}

// 지금 재생 위치까지 검사선을 지난 결함·AI 감지
function simCamProgress(info, time) {
  const events = info?.events || [];
  const passed = events.filter(e => e.t <= time);
  const ai = info?.ai || null;
  const aiEvents = ai?.events || [];
  const aiPassed = aiEvents.filter(e => e.t <= time);
  return {events, passed, ai, aiEvents, aiPassed};
}

// 카메라 한 대 화면 (영상 + 위 글자). 여러 대를 한꺼번에 보여 줄 때 칸 하나
function SimCamTile({cam, running, reloadTick, selected, onSelect, onReport, size='tile', db=null, startAt=0, timesRef}) {
  const at = surfaceAt(db, cam.stand);
  const {videoRef, info, time, error, fallback} = useSimCamVideo(cam, running, reloadTick, at?.coil?.t ?? null, startAt);
  if (timesRef) timesRef.current[cam.stand] = time;   // 확대 보기를 열 때 이 위치부터 이어서 재생
  const dbBoxes = at?.st && at.st.decision !== 'normal' ? at.st.boxes || [] : [];
  const vw = SURFACE_SRC_W;   // 판정기 상자 좌표는 원본 영상(1280px) 기준. 웹용 영상을 줄여도 비율로 그린다
  const {passed, ai, aiPassed} = simCamProgress(info, time);
  const last = passed[passed.length - 1] || null;
  const aiLast = aiPassed[aiPassed.length - 1] || null;
  useEffect(()=>{ if (onReport) onReport({info, time, error, fallback}); },[onReport, info, time, error, fallback]);
  const hot = db ? dbBoxes.length > 0 : aiLast && time - aiLast.t < 2;
  const select = onSelect ? () => onSelect(cam.stand) : undefined;
  return <div
    className={`cg-camwall-tile ${size}${selected?' selected':''}${hot?' ai-hot':''}${at?.origin?' origin':''}`}
    {...(select?{role:'button', tabIndex:0, 'aria-pressed':Boolean(selected), 'aria-label':`${cam.stand} 표면검사 카메라 ${cam.id} 크게 보기`, title:'누르면 크게 보기',
      onClick:select, onKeyDown:e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();select();}}}:{})}
  >
    <div className="mvp-camera-viewport">
      <video ref={videoRef} muted playsInline loop preload="metadata" poster={LOGO_FULL}/>
      {dbBoxes.map((b,i)=><span key={i} className="cg-surf-box" aria-hidden="true"
        style={{left:`${(b.x1/vw)*100}%`, width:`${Math.max((b.x2-b.x1)/vw*100, 1)}%`}}/>)}
      <div className="mvp-camera-hud">
        {size==='tile'?<span>{cam.id} · {cam.stand} 출측</span>:<i/>}
        {db
          ? (at?.origin?<span className="cg-surf-origin">원인 스탠드</span>:dbBoxes.length?<span className="cg-camwall-ai">긁힘 보임</span>:null)
          : ai&&<span className="cg-camwall-ai">AI {aiPassed.length}건</span>}
      </div>
      {size==='tile'&&select&&<span className="cg-camwall-zoom" aria-hidden="true"><Maximize2 size={14}/></span>}
      {!running&&!error&&size==='main'&&<div className="cg-cam-paused"><CirclePause size={16} aria-hidden="true"/>라인 정지 · 공통 재생이 멈춰 있습니다</div>}
      {error&&<div className="mvp-camera-overlay">
        <Camera size={22}/>
        <b>{error}</b>
        {size==='main'&&<small>web/public/media/{cam.url.split('?')[0].split('/').pop()} 가 있는지 확인하세요.</small>}
      </div>}
    </div>
    {size==='tile'&&<div className="cg-camwall-foot">
      <b>{cam.stand}</b>
      <span>{db
        ? (at?.st?`코일 #${at.coil.row_num} · ${at.origin?'원인':DECISION_LABEL[at.st.decision]||at.st.decision}`:`코일 #${at?.coil?.row_num??'—'} · 검사 안 함`)
        : last?`${last.cls_ko} · ${fmtClock(last.t)}`:'결함 없음'}</span>
      {fallback&&<em title={`${cam.url.split('?')[0].split('/').pop()} 이 없어 CAM-01 영상을 대신 보여 줍니다`}>대체 영상</em>}
    </div>}
  </div>;
}

// 선택한 카메라의 최근 감지 결함 · AI 감지 목록
function SimCamMeta({info, time, running, meta, embedded, cam, db=null}) {
  const {events, passed, ai: jsonAi, aiEvents, aiPassed} = simCamProgress(info, time);
  const ai = db ? null : jsonAi;   // DB 모드에서는 영상에 구운 AI(json) 대신 DB 판정만
  // 이번 바퀴에 지난 것 전부를 최신순으로. 목록 칸은 높이가 고정(5줄)이고 넘치면 칸 안에서 스크롤 → 경보가 늘어도 화면 크기가 변하지 않음
  const recent = [...passed].reverse();
  const lastEvent = passed[passed.length - 1] || null;
  const aiRecent = [...aiPassed].reverse();
  const aiLast = aiPassed[aiPassed.length - 1] || null;
  const colorOf = id => info?.classes?.find(c => c.id === id)?.color || 'var(--mvp-accent)';
  return <div className={'mvp-camera-meta cg-cam-meta'+(ai?' has-ai':'')}>
    <div className="cg-cam-status">
      <small>{cam.stand} 출측 카메라 · {cam.id}</small>
      <b><i className={running?'on':''} aria-hidden="true"/>{meta.label}</b>
      <span>{running?'재생 중 · 강판이 검사선을 지나는 중':'재생을 누르면 라인이 다시 움직입니다'}</span>
      <dl className="cg-cam-stats">
        {db
          ? (()=>{const n=standNo(cam.stand); const st=db.items.map(c=>({c,s:c.stands.find(x=>x.stand===n)})).filter(r=>r.s&&r.s.decision!=='normal');
              return <><div className="ai"><dt>긁힘 보임</dt><dd>{st.length}<small>/{db.items.length}코일</small></dd></div>
                <div><dt>원인 판정</dt><dd>{st.filter(r=>(r.c.origin_stands||[]).includes(n)).length}</dd></div></>;})()
          : <div><dt>감지 결함</dt><dd>{passed.length}<small>/{events.length}</small></dd></div>}
        {ai&&<div className="ai"><dt>AI 감지</dt><dd>{aiPassed.length}<small>/{aiEvents.length}</small></dd></div>}
      </dl>
    </div>
    {!db&&<div className="cg-cam-list">
      <div className="cg-cam-list-head"><small>최근 감지 결함</small><em className="cg-cam-count">이번 바퀴 {passed.length} / {events.length}건</em></div>
      <div className="cg-cam-list-body">
        {recent.length?<ul className="cg-cam-events">
          {recent.map((e,i)=><li key={`${e.t}-${i}`} className={i===0&&lastEvent&&time-lastEvent.t<2?'fresh':''}>
            <i style={{background:colorOf(e.cls)}} aria-hidden="true"/>
            <b>{e.cls_ko}</b>
            <span>{fmtClock(e.t)}{e.boxes>1?` · ${e.boxes}곳`:''}</span>
          </li>)}
        </ul>:<p className="cg-cam-list-empty">아직 검사선을 지난 결함이 없습니다.</p>}
      </div>
    </div>}
    {db&&<SurfaceDbList db={db} stand={cam.stand}/>}
    {!db&&ai&&<div className="cg-cam-list cg-cam-ai">
      <div className="cg-cam-list-head"><small>AI 감지 · {ai.target_ko||'선형 긁힘'}</small><em className="cg-cam-count">이번 바퀴 {aiPassed.length} / {aiEvents.length}건</em></div>
      <div className="cg-cam-list-body">
        {aiRecent.length?<ul className="cg-cam-events">
          {aiRecent.map((e,i)=><li key={`ai-${e.t}-${i}`} className={i===0&&aiLast&&time-aiLast.t<2?'fresh ai':'ai'}>
            <i aria-hidden="true"/>
            <b>{Math.round(e.score*100)}% {e.label_match?<span className="cg-ai-ok">라벨 일치</span>:<span className="cg-ai-ng">라벨 없음</span>}</b>
            <span>{fmtClock(e.t)}</span>
          </li>)}
        </ul>:<p className="cg-cam-list-empty">아직 AI가 확정한 긁힘이 없습니다.</p>}
      </div>
    </div>}
    {!embedded&&<p className="cg-cam-src">
      {db?'표면 판정기(YOLO, 기준값 0.20)가 DB에 남긴 판정. 원인 스탠드 = 긁힘이 처음 보인 카메라. 원인 스탠드는 시뮬레이션(코일 데이터와 무관). '
      :ai
        ?`CR7-DET 냉연 강판 표면 결함 사진으로 만든 시뮬레이션 (스탠드마다 사진 순서 다름). 색 상자 = 데이터셋 라벨, 노란 굵은 상자 = AI(${ai.model}) 판정, AI는 선형 긁힘만 찾음.`
        :'CR7-DET 냉연 강판 표면 결함 사진·라벨로 만든 시뮬레이션. 상자는 데이터셋 라벨이며 모델 판정이 아님.'}
      {ai?.summary&&` 영상 전체: 라벨 긁힘 ${ai.summary.label_boxes}개 중 ${ai.summary.label_found}개 감지 · AI ${ai.summary.ai_events}건 중 ${ai.summary.ai_match}건 라벨 일치.`}
    </p>}
  </div>;
}

// DB 표면 판정 목록: 이 스탠드에서 긁힘이 보인 코일 (최신순, 칸 높이 고정)
function SurfaceDbList({db, stand}) {
  const n = standNo(stand);
  const rows = (db?.items || []).map(c => ({c, st: c.stands.find(x => x.stand === n)}))
    .filter(r => r.st && r.st.decision !== 'normal');
  return <div className="cg-cam-list cg-cam-ai">
    <div className="cg-cam-list-head"><small>AI 판정 · DB (최근 {db.items.length}코일)</small><em className="cg-cam-count">{stand} 긁힘 {rows.length}건</em></div>
    <div className="cg-cam-list-body">
      {rows.length?<ul className="cg-cam-events">
        {rows.map(({c,st},i)=><li key={st.judgment_id} className={i===0&&c===db.items[0]?'fresh ai':'ai'}>
          <i aria-hidden="true"/>
          <b>{Math.round((st.score||0)*100)}% {(c.origin_stands||[]).includes(n)?<span className="cg-ai-ng">원인</span>:<span className="cg-ai-ok">{DECISION_LABEL[st.decision]||st.decision}</span>}</b>
          <span>코일 #{c.row_num}</span>
        </li>)}
      </ul>:<p className="cg-cam-list-empty">최근 코일에서 이 스탠드에 긁힘이 없습니다.</p>}
    </div>
  </div>;
}

// 시뮬레이션 표면검사 카메라: 스탠드마다 1대씩 5대.
// wall: 5대를 한꺼번에 보여 주고 고른 카메라의 결함 목록을 아래에. 아니면 고른 스탠드 1대만 크게 (통합 모니터링 '함께 보기')
function SimCameraPanel({cameraStatus, compact=false, onOpenFull, embedded=false, stand, onSelectStand, wall=!embedded}) {
  const [reloadTick, setReloadTick] = useState(0);
  const [localStand, setLocalStand] = useState('S1');
  const selected = SIM_CAMS.some(c => c.stand === stand) ? stand : localStand;
  const select = s => { setLocalStand(s); onSelectStand?.(s); };
  const cam = simCamOf(selected);
  const stateKey = normalizeCameraState(cameraStatus);
  const meta = CAMERA_STATE_META[stateKey] || CAMERA_STATE_META.no_signal;
  const running = stateKey === 'running';
  const [report, setReport] = useState(null);
  const onReport = useCallback(r => setReport(r), []);
  // 5화면 중 하나를 누르면 그 스탠드를 고르고 확대 보기 창을 연다
  const [zoom, setZoom] = useState(null);
  const tileTimes = useRef({});
  const openZoom = s => { select(s); setZoom(s); };
  useEffect(()=>{ setReport(null); },[selected]);
  const db = useSurfaceDb();
  const ai = db ? null : report?.info?.ai || null;

  const badges = <>
    <span className="cg-sim-badge" title="실제 카메라 대신 CR7-DET 사진·라벨로 만든 영상입니다">시뮬레이션</span>
    {db&&<span className="cg-ai-badge" title="표면 판정기가 DB에 남긴 판정 (2장 연속 같은 자리 확정)">AI YOLO · DB</span>}
    {ai&&<span className="cg-ai-badge" title={`${ai.model} · 기준값 ${ai.conf} · 같은 자리 연속 ${ai.min_hits}회 감지 시 확정`}>AI {ai.model}</span>}
    <CamStateBadge stateKey={stateKey} meta={meta}/>
  </>;
  const standPicker = <div className="mvp-replay-segment cg-camwall-picker" role="group" aria-label="카메라 스탠드 선택">
    {SIM_CAMS.map(c=><button type="button" key={c.stand} className={c.stand===selected?'active':''} aria-pressed={c.stand===selected} onClick={()=>select(c.stand)}>{c.stand}</button>)}
  </div>;
  const metaEl = <SimCamMeta info={report?.info} time={report?.time||0} running={running} meta={meta} embedded={embedded} cam={cam} db={db}/>;

  const zoomEl = wall && zoom && <SimCamZoom stand={zoom} running={running} meta={meta} reloadTick={reloadTick} db={db}
    startAt={tileTimes.current[zoom] || 0}
    onChange={s => { select(s); setZoom(s); }} onClose={() => setZoom(null)}/>;
  const body = wall
    ? <div className="cg-camwall">
        <div className="cg-camwall-grid">
          {SIM_CAMS.map(c=><SimCamTile key={c.stand} cam={c} running={running} reloadTick={reloadTick}
            selected={c.stand===selected} onSelect={openZoom} onReport={c.stand===selected?onReport:undefined} db={db} timesRef={tileTimes}/>)}
        </div>
        {metaEl}
      </div>
    : <div className="mvp-camera-body cg-cam-sim">
        <SimCamTile key={cam.stand} cam={cam} running={running} reloadTick={reloadTick} onReport={onReport} size="main" db={db}/>
        {metaEl}
      </div>;

  if (embedded) return <div className="mvp-camera-embedded">
    <div className="mvp-camera-embedded-bar">
      <span className="mvp-camera-embedded-title"><Camera size={15} aria-hidden="true"/> {wall?'스탠드별 표면검사 카메라 S1~S5':`${cam.id} · ${cam.stand} 출측 표면검사`}</span>
      <div className="mvp-camera-badges">
        {badges}
        <button type="button" className="cg-btn sm icon" onClick={()=>setReloadTick(t=>t+1)} aria-label="영상 재연결" title="영상 재연결"><RefreshCw size={15} aria-hidden="true"/></button>
        {onOpenFull&&<button type="button" className="cg-btn sm icon" onClick={onOpenFull} aria-label="카메라 화면 크게 보기" title="크게 보기"><Maximize2 size={15} aria-hidden="true"/></button>}
      </div>
    </div>
    {!wall&&standPicker}
    {body}
    {zoomEl}
  </div>;

  return <section className={`mvp-panel mvp-camera-panel ${compact?'compact':''}`}>
    <div className="mvp-panel-head">
      <div>
        <span className="mvp-eyebrow">SURFACE INSPECTION CAMERA · SIMULATION · 5 STANDS</span>
        <h2>스탠드별 출측 표면검사 카메라 (S1~S5)</h2>
      </div>
      <div className="mvp-camera-badges">
        {badges}
        <button type="button" className="cg-btn sm" onClick={()=>setReloadTick(t=>t+1)}><RefreshCw size={14} aria-hidden="true"/>영상 재연결</button>
        {compact&&onOpenFull&&<button type="button" className="cg-btn sm" onClick={onOpenFull}><Maximize2 size={14} aria-hidden="true"/>확대 보기</button>}
      </div>
    </div>
    {body}
    {zoomEl}
    {!compact&&<CamAiUpload/>}
  </section>;
}

// 카메라 확대 보기: 큰 영상 + 그 스탠드의 결함·AI 감지 목록. ←/→ 로 스탠드 이동, Esc·바깥 클릭으로 닫기
function SimCamZoom({stand, running, meta, reloadTick, startAt, onChange, onClose, db=null}) {
  const cam = simCamOf(stand);
  const idx = SIM_CAMS.findIndex(c => c.stand === cam.stand);
  const go = d => onChange(SIM_CAMS[(idx + d + SIM_CAMS.length) % SIM_CAMS.length].stand);
  const [report, setReport] = useState(null);
  const onReport = useCallback(r => setReport(r), []);
  const closeRef = useRef(null);
  const keyRef = useRef(null);
  keyRef.current = e => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
  };
  useEffect(() => {
    const onKey = e => keyRef.current(e);
    window.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = prevOverflow; };
  }, []);
  useEffect(() => { setReport(null); }, [stand]);
  const ai = db ? null : report?.info?.ai || null;
  const host = document.querySelector('.mvp-shell') || document.body;
  return createPortal(<div className="cg-camzoom-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <section className="cg-camzoom" role="dialog" aria-modal="true" aria-label={`${cam.id} · ${cam.stand} 출측 표면검사 확대 보기`}>
      <header className="cg-camzoom-head">
        <div>
          <span className="mvp-eyebrow">SURFACE INSPECTION CAMERA · {cam.id}</span>
          <h2>{cam.stand} 출측 표면검사</h2>
        </div>
        <div className="cg-camzoom-tools">
          <div className="mvp-replay-segment cg-camwall-picker" role="group" aria-label="카메라 스탠드 선택">
            {SIM_CAMS.map(c => <button type="button" key={c.stand} className={c.stand === cam.stand ? 'active' : ''} aria-pressed={c.stand === cam.stand} onClick={() => onChange(c.stand)}>{c.stand}</button>)}
          </div>
          <span className="cg-sim-badge">시뮬레이션</span>
          {db && <span className="cg-ai-badge" title="표면 판정기가 DB에 남긴 판정">AI YOLO · DB</span>}
          {ai && <span className="cg-ai-badge">AI {ai.model}</span>}
          <CamStateBadge stateKey={running ? 'running' : 'stopped'} meta={meta}/>
          <button type="button" ref={closeRef} className="mvp-icon-btn" onClick={onClose} aria-label="확대 보기 닫기" title="닫기 (Esc)"><X/></button>
        </div>
      </header>
      <div className="cg-camzoom-body">
        <div className="cg-camzoom-stage">
          <SimCamTile key={cam.stand} cam={cam} running={running} reloadTick={reloadTick} onReport={onReport} size="main" startAt={startAt} db={db}/>
          <button type="button" className="cg-camzoom-nav prev" onClick={() => go(-1)} aria-label="이전 스탠드" title="이전 스탠드 (←)"><ChevronLeft/></button>
          <button type="button" className="cg-camzoom-nav next" onClick={() => go(1)} aria-label="다음 스탠드" title="다음 스탠드 (→)"><ChevronRight/></button>
        </div>
        <SimCamMeta info={report?.info} time={report?.time || 0} running={running} meta={meta} embedded cam={cam} db={db}/>
      </div>
    </section>
  </div>, host);
}

// 사진으로 AI 검사: CAM-AI 컨테이너(/api/cam-ai, compose 프로필 cam)에 사진 1장을 보내 선형 긁힘 상자를 받는다
function CamAiUpload() {
  const [health, setHealth] = useState(null);       // null=확인 중, false=꺼짐
  const [result, setResult] = useState(null);
  const [preview, setPreview] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(()=>{
    const controller = new AbortController();
    fetch(`${API}/cam-ai/health`, {credentials:'include', cache:'no-store', signal:controller.signal})
      .then(r => (r.ok ? r.json() : false)).then(v => setHealth(v && v.ready ? v : false))
      .catch(e => { if (e.name !== 'AbortError') setHealth(false); });
    return () => controller.abort();
  },[]);
  useEffect(()=>() => { if (preview) URL.revokeObjectURL(preview); },[preview]);
  async function onFile(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setPreview(URL.createObjectURL(file)); setResult(null); setError(''); setBusy(true);
    try {
      const fd = new FormData();
      fd.append('image', file);
      const r = await fetch(`${API}/cam-ai/detect`, {method:'POST', body:fd, credentials:'include', cache:'no-store'});
      const v = await r.json().catch(()=>null);
      if (!r.ok) throw new Error(v?.detail || `요청 실패 (HTTP ${r.status})`);
      setResult(v);
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  return <><div className="cg-camai">
    <div className="cg-camai-head">
      <div>
        <b>사진으로 AI 검사 · 선형 긁힘</b>
        <small>{health===null?'AI 서버 확인 중…':health?`${health.model} · 기준값 ${health.conf} · 강판 표면 사진 1장 → 긁힘 위치`:'AI 서버가 꺼져 있습니다 (docker compose --profile cam up -d)'}</small>
      </div>
      <label className={'cg-btn sm'+(health&&!busy?'':' disabled')}>
        <ImageUp size={14} aria-hidden="true"/>{busy?'검사 중…':'사진 선택'}
        <input type="file" accept="image/*" hidden disabled={!health||busy} onChange={onFile}/>
      </label>
    </div>
    {error&&<div className="mvp-error" role="alert">{error}</div>}
    {preview&&<div className="cg-camai-body">
      <div className="cg-camai-img">
        <img src={preview} alt="검사한 사진"/>
        {result&&result.boxes.map((b,i)=><span key={i} className="cg-camai-box" style={{
          left:`${b.x1/result.width*100}%`, top:`${b.y1/result.height*100}%`,
          width:`${(b.x2-b.x1)/result.width*100}%`, height:`${(b.y2-b.y1)/result.height*100}%`}}>
          <em>{Math.round(b.score*100)}%</em>
        </span>)}
      </div>
      {result&&<div className="cg-camai-sum">
        <b>{result.boxes.length?`선형 긁힘 ${result.boxes.length}곳`:'선형 긁힘 없음'}</b>
        <span>{result.model} · {result.width}×{result.height} · {result.ms}ms</span>
        <span>세로(압연 방향) 긁힘으로 학습한 모델입니다. 다른 결함 종류는 찾지 않습니다.</span>
      </div>}
    </div>}
  </div>
  <CamAiVideo ready={Boolean(health)}/>
  </>;
}

// ========== 4. 경보 상세 · 조치 · 스탠드 패널 ==========
// 경보 상세: /api/alarms/{id}(추이·조치 이력)와 /api/judgments/{id}(근거 점수·원본 측정값)를 같이 불러 보여 준다
function AlarmDetail({alarm,onClose,onNavigate,canReplay=false}) {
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
  const trend=Array.isArray(detail?.trend)?detail.trend:[];
  const judgmentData=judgment?.judgment||null;
  const raw=Array.isArray(judgment?.raw)?judgment.raw:[];
  const otherStands=Array.isArray(judgment?.other_stands)?judgment.other_stands:[];
  const trendValues=trend.map(x=>Number(x.score)).filter(Number.isFinite);
  const min=trendValues.length?Math.min(...trendValues):0;
  const max=trendValues.length?Math.max(...trendValues):1;
  const range=max-min||1;
  const points=trend.map((x,i)=>`${trend.length<2?0:i*600/(trend.length-1)},${108-((Number(x.score)-min)/range)*92}`).join(' ');
  return <div className="mvp-modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)onClose();}}>
    <section className="mvp-modal" role="dialog" aria-modal="true" aria-labelledby="mvp-alarm-detail-title">
      <header><div><span className="mvp-eyebrow">ALARM DETAIL</span><h2 id="mvp-alarm-detail-title">경보 #{alarm.alarm_id} · {DOMAIN_LABEL[alarm.domain]||alarm.domain}</h2></div><button type="button" className="mvp-icon-btn" aria-label="경보 상세 닫기" onClick={onClose}><X/></button></header>
      {busy?<p className="mvp-muted">경보 및 판정 근거 조회 중…</p>:error?<div className="mvp-error">{error}</div>:<>
        <div className="mvp-detail-grid">
          <div><small>경보 상태</small><b>{STATUS_LABEL[alarmData?.status||alarm.status]||alarm.status}</b></div>
          <div><small>판정</small><b>{DECISION_LABEL[summary?.decision]||summary?.decision||'—'}</b></div>
          <div><small>점수</small><b>{fmtNum(summary?.score)}</b></div>
          <div><small>확률</small><b>{summary?.prob==null?'—':`${(Number(summary.prob)*100).toFixed(2)}%`}</b></div>
          <div><small>모델</small><b>{summary?.model_name||'—'}</b></div>
          <div><small>규칙 버전</small><b>{summary?.rule_version||'—'}</b></div>
          <div><small>최초 발생</small><b>{fmtDate(first?.sim_time)}</b></div>
          <div><small>최근 발생</small><b>{fmtDate(latest?.sim_time)}</b></div>
          <div><small>대상</small><b>{alarmData?.roll?.roll_id?`롤 ${alarmData.roll.roll_id}`:alarmData?.stand?`S${alarmData.stand}`:alarmData?.group_key||'—'}</b></div>
          {alarmData?.roll&&<div><small>장착 후 코일</small><b>{fmtNum(alarmData.roll.coils_since_install)}</b></div>}
          {rulOf(alarmData)!=null&&<div><small>남은 코일 수 (RUL)</small><b>{fmtNum(rulOf(alarmData))}코일</b></div>}
        </div>
        {onNavigate&&<AlarmRelatedLinks alarm={alarmData} rowNum={canReplay?alarmRowNum(judgmentData,latest,first):null} onNavigate={onNavigate}/>}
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
            <div><small>판정 확률</small><b>{judgmentData.prob==null?'—':`${(Number(judgmentData.prob)*100).toFixed(2)}%`}</b></div>
            <div><small>기준값</small><b>{fmtNum(judgmentData.threshold)}</b></div>
            <div><small>데이터셋 / Row</small><b>{judgmentData.data_id} / {judgmentData.row_num}</b></div>
            <div><small>가상 시각</small><b>{fmtDate(judgmentData.sim_time)}</b></div>
          </div>
          {judgmentData.cause_hint&&<div className="mvp-diagnostic-note"><b>판정 근거 요약</b><p>{judgmentData.cause_hint}</p></div>}
          {judgmentData.product_is_new===true&&<div className="mvp-diagnostic-note"><b>신규 제품 판정</b><p>신규 제품으로 표시된 판정입니다. 기존 제품과 동일한 기준으로 해석하지 않도록 확인이 필요합니다.</p></div>}
          {judgmentData.features&&typeof judgmentData.features==='object'&&Object.keys(judgmentData.features).length>0&&<><h3>판정 입력 특성</h3><div className="mvp-feature-grid">{Object.entries(judgmentData.features).slice(0,16).map(([key,value])=><div key={key}><small>{key}</small><b>{typeof value==='number'?fmtNum(value):typeof value==='string'?value:JSON.stringify(value)}</b></div>)}</div></>}
          {otherStands.length>0&&<><h3>동일 코일 스탠드 비교</h3><div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>스탠드</th><th>판정</th><th>점수</th><th>확률</th></tr></thead><tbody>{otherStands.map((x,i)=><tr key={`${x.stand}-${i}`}><td>S{x.stand}</td><td>{DECISION_LABEL[x.decision]||x.decision}</td><td>{fmtNum(x.score)}</td><td>{x.prob==null?'—':`${(Number(x.prob)*100).toFixed(2)}%`}</td></tr>)}</tbody></table></div></>}
          {raw.length>0&&<><h3>원본 측정값</h3><div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>스탠드</th><th>롤 ID</th><th>직경</th><th>마일리지</th><th>압하율</th><th>출측 장력</th><th>속도</th><th>하중</th><th>토크</th><th>갭</th><th>전력</th></tr></thead><tbody>{raw.map((x,i)=><tr key={`${x.stand}-${i}`}><td>S{x.stand}</td><td>{fmtNum(x.roll_id)}</td><td>{fmtNum(x.work_roll_diam)}</td><td>{fmtNum(x.work_roll_mileage)}</td><td>{fmtNum(x.reduction)}</td><td>{fmtNum(x.tension_exit)}</td><td>{fmtNum(x.roll_speed)}</td><td>{fmtNum(x.force)}</td><td>{fmtNum(x.torque)}</td><td>{fmtNum(x.gap)}</td><td>{fmtNum(x.motor_power)}</td></tr>)}</tbody></table></div></>}
        </section>}
        {detail?.actions?.length>0&&<section className="mvp-subpanel"><h3>조치 이력</h3>{detail.actions.map((a,i)=><div className="mvp-history-row" key={a.action_id||i}><b>{ACTION_LABEL[a.action_type]||a.action_type}</b><span>{a.username||'—'} · {fmtDate(a.created_at)}</span><p>{a.reason||a.memo||'—'}</p></div>)}</section>}
      </>}
    </section>
  </div>;
}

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

// 3D 스탠드를 눌렀을 때 오른쪽에서 열리는 패널: 요약 + 판정 점수 추이 + 최근 경보·바로 조치
const QUICK_ACTIONS=['acknowledge','inspect_start','replace_request'];
const STAND_STATUS_TEXT={normal:'정상',pending:'수신 대기',warning:'이상 경보'};
function quickActionsFor(alarm,user){
  if(!canAct(user))return [];
  const userDomains=domainsFor(user);
  const domainAllowed=!userDomains.length||!alarm.domain||userDomains.includes(alarm.domain)||user?.role==='operator'||user?.role==='manager';
  if(!domainAllowed)return [];
  const status=alarm.status||'open';
  const raw=status==='open'?['acknowledge','inspect_start']:status==='acknowledged'?['inspect_start','replace_request']:status==='in_progress'?['replace_request']:[];
  return raw.filter(a=>QUICK_ACTIONS.includes(a)&&(a!=='replace_request'||hasPermission(user,'replacement:request',true)));
}
function MiniTrend({trend}) {
  const values=trend.map(x=>Number(x.score)).filter(Number.isFinite);
  if(values.length<2)return <p className="mvp-muted">추이를 그릴 판정 기록이 부족합니다.</p>;
  const W=340,H=120,P=8;
  const min=Math.min(...values),max=Math.max(...values),range=max-min||1;
  const pts=values.map((v,i)=>[P+i*(W-P*2)/(values.length-1),H-P-((v-min)/range)*(H-P*2)]);
  const line=pts.map(([x,y],i)=>`${i?'L':'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('');
  const peak=values.indexOf(max);
  return <div className="mvp-drawer-trend">
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="최근 경보의 판정 점수 추이">
      <defs><linearGradient id="mvp-drawer-grad" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="#4c9dff" stopOpacity=".35"/><stop offset="1" stopColor="#4c9dff" stopOpacity="0"/></linearGradient></defs>
      <path d={`${line}L${pts[pts.length-1][0]} ${H-P}L${pts[0][0]} ${H-P}Z`} fill="url(#mvp-drawer-grad)"/>
      <path d={line} fill="none" stroke="#4c9dff" strokeWidth="2.2" strokeLinejoin="round" strokeLinecap="round"/>
      <circle cx={pts[peak][0]} cy={pts[peak][1]} r="4" fill="#ff6b70"/>
      <circle cx={pts[pts.length-1][0]} cy={pts[pts.length-1][1]} r="4" fill="#4c9dff" stroke="#fff" strokeWidth="1.5"/>
    </svg>
    <div className="mvp-drawer-trend-stats">
      <span>최저 <b>{fmtNum(min)}</b></span>
      <span>최고 <b className="hi">{fmtNum(max)}</b></span>
      <span>최근 <b>{fmtNum(values[values.length-1])}</b></span>
      <span>관측 <b>{values.length}</b></span>
    </div>
  </div>;
}
function alarmRowNum(judgmentData,latest,first){
  const v=judgmentData?.row_num??latest?.row_num??first?.row_num;
  return v==null||v===''?null:Number(v);
}

// 경보 상세 → 관련 화면 바로가기. 모두 화면 이동만 하고 서버 상태는 바꾸지 않는다.
function AlarmRelatedLinks({alarm,rowNum,onNavigate}) {
  const stand=alarm?.stand!=null&&alarm.stand!==''?Number(alarm.stand):null;
  const rollId=alarm?.roll?.roll_id??null;
  const domain=alarm?.domain||null;
  return <nav className="cg-related" aria-label="관련 화면 바로가기">
    <span className="cg-related-label">관련 화면</span>
    {stand!=null&&<button type="button" onClick={()=>onNavigate('stand',{stand})}><Wrench size={14} aria-hidden="true"/>S{stand} 스탠드 상세</button>}
    {rollId!=null&&<button type="button" onClick={()=>onNavigate('roll',{roll:rollId,stand})}><Database size={14} aria-hidden="true"/>작업롤 {rollId} 현황</button>}
    {domain&&<button type="button" onClick={()=>onNavigate('alarms',{domain,stand})}><AlertTriangle size={14} aria-hidden="true"/>같은 {DOMAIN_LABEL[domain]||domain}{stand!=null?` · S${stand}`:''} 경보 목록</button>}
    {domain&&<button type="button" onClick={()=>onNavigate('reports',{domain,stand})}><BarChart3 size={14} aria-hidden="true"/>분석 리포트에서 보기</button>}
    {rowNum!=null&&<button type="button" onClick={()=>onNavigate('replay',{row:rowNum})} title="재생 패널의 이동 칸에 이 Row를 넣어 둡니다. 실제 이동은 재생 패널에서 직접 누르세요."><CirclePlay size={14} aria-hidden="true"/>Row {fmtNum(rowNum)} 재생 위치로</button>}
  </nav>;
}

function StandSidePanel({stand,alarms,user,connected,onClose,onOpenAlarm,onOpenStandPage,onOpenAlarms,onActed}) {
  const [trend,setTrend]=useState(null);
  const [trendError,setTrendError]=useState('');
  const [busyKey,setBusyKey]=useState('');
  const [message,setMessage]=useState(null);
  const latest=alarms[0]||null;
  useEffect(()=>{
    if(!latest){setTrend([]);setTrendError('');return undefined;}
    const controller=new AbortController();
    let live=true;
    setTrend(null);setTrendError('');
    api(`/alarms/${latest.alarm_id}`,{signal:controller.signal})
      .then(d=>{if(live)setTrend(Array.isArray(d?.trend)?d.trend:[]);})
      .catch(e=>{if(live&&e.name!=='AbortError'){setTrendError(e.message);setTrend([]);}});
    return()=>{live=false;controller.abort();};
  },[latest?.alarm_id]);
  useEffect(()=>{
    const onKey=e=>{if(e.key==='Escape')onClose();};
    window.addEventListener('keydown',onKey);
    return()=>window.removeEventListener('keydown',onKey);
  },[onClose]);
  useEffect(()=>{setMessage(null);},[stand?.id]);
  async function act(alarm,type){
    const key=`${alarm.alarm_id}:${type}`;
    if(busyKey)return;
    setBusyKey(key);setMessage(null);
    try{
      await api('/actions',{method:'POST',body:JSON.stringify({alarm_id:alarm.alarm_id,action_type:type})});
      setMessage({ok:true,text:`경보 #${alarm.alarm_id} · ${ACTION_LABEL[type]} 저장됨`});
      onActed?.();
    }catch(e){setMessage({ok:false,text:`경보 #${alarm.alarm_id} 조치 실패: ${e.message}`});}
    finally{setBusyKey('');}
  }
  if(!stand)return null;
  const status=!connected?'pending':stand.status||'pending';
  const openCount=alarms.filter(a=>!a.status||a.status==='open').length;
  const prob=latest?.summary?.prob??stand.prob;
  const rul=stand?.rul??rulOf(latest);
  const decision=latest?.summary?.decision;
  return <>
    <div className="mvp-drawer-backdrop" onMouseDown={onClose} aria-hidden="true"/>
    <aside className={`mvp-stand-drawer status-${status}`} role="dialog" aria-modal="false" aria-labelledby="mvp-stand-drawer-title">
      <header>
        <div>
          <span className="mvp-eyebrow">STAND DETAIL · 5-STAND TCM</span>
          <h2 id="mvp-stand-drawer-title">{stand.id} <em className={`mvp-drawer-status ${status}`}><i/>{STAND_STATUS_TEXT[status]}</em></h2>
        </div>
        <button type="button" className="mvp-icon-btn" aria-label="스탠드 정보 닫기" onClick={onClose}><X size={18}/></button>
      </header>
      <div className="mvp-drawer-body">
        <section className="mvp-drawer-summary" aria-label="스탠드 요약">
          <div><small>작업롤 ID</small><b>{stand.roll??latest?.roll?.roll_id??'—'}</b></div>
          <div><small>이상 확률</small><b className={prob!=null&&prob>=0.5?'hi':''}>{prob==null?'—':`${(Number(prob)*100).toFixed(1)}%`}</b></div>
          <div><small>최근 판정</small><b>{decision?DECISION_LABEL[decision]||decision:'—'}</b></div>
          <div><small>남은 코일 (RUL)</small><b>{rul==null?'—':`${fmtNum(rul)}코일`}</b></div>
          <div className="wide"><small>미확인 경보</small><b className={openCount?'hi':''}>{openCount}건</b><span>전체 {alarms.length}건</span></div>
        </section>

        <section className="mvp-drawer-section">
          <h3>판정 점수 추이 {latest&&<small>경보 #{latest.alarm_id} 기준</small>}</h3>
          {!latest?<p className="mvp-muted">이 스탠드에 조회된 경보가 없습니다.</p>
            :trend===null?<p className="mvp-muted">추이 불러오는 중…</p>
            :trendError?<p className="mvp-muted">추이 조회 실패: {trendError}</p>
            :<MiniTrend trend={trend}/>}
        </section>

        <section className="mvp-drawer-section">
          <h3>최근 경보 <small>{Math.min(alarms.length,5)} / {alarms.length}건</small></h3>
          {message&&<p className={`mvp-drawer-msg ${message.ok?'ok':'err'}`} role="status">{message.text}</p>}
          {!alarms.length?<p className="mvp-muted">현재 재생 위치까지 이 스탠드의 경보가 없습니다.</p>:
          <ul className="mvp-drawer-alarms">
            {alarms.slice(0,5).map(a=>{
              const actions=quickActionsFor(a,user);
              return <li key={a.alarm_id} className={a.status==='open'||!a.status?'open':''}>
                <div className="mvp-drawer-alarm-head">
                  <b>#{a.alarm_id} · {DOMAIN_LABEL[a.domain]||a.domain}</b>
                  <span className={`mvp-drawer-chip ${a.status||'open'}`}>{STATUS_LABEL[a.status]||'미확인'}</span>
                </div>
                <p>{fmtDate(a.latest?.sim_time||a.created_at)} · {DECISION_LABEL[a.summary?.decision]||a.summary?.decision||'—'} · 점수 {fmtNum(a.summary?.score)}</p>
                <div className="mvp-drawer-actions">
                  {actions.map(t=><button type="button" key={t} className={t==='replace_request'?'warn':''} disabled={Boolean(busyKey)} onClick={()=>act(a,t)}>{busyKey===`${a.alarm_id}:${t}`?'저장 중…':ACTION_LABEL[t]}</button>)}
                  <button type="button" className="ghost" onClick={()=>onOpenAlarm(a)}>상세</button>
                </div>
              </li>;
            })}
          </ul>}
        </section>
      </div>
      <footer className="cg-drawer-foot">
        {latest&&<button type="button" className="cg-drawer-primary" onClick={()=>onOpenAlarm(latest)}>
          <AlertTriangle size={16} aria-hidden="true"/><span>최근 경보 상세 열기</span><small>#{latest.alarm_id}</small>
        </button>}
        <div className="cg-drawer-links">
          {onOpenAlarms&&<button type="button" onClick={onOpenAlarms} title={`${stand.id} 경보만 경보 목록에서 보기`}>
            <ClipboardList size={15} aria-hidden="true"/><span>경보 목록</span>{alarms.length>0&&<em>{alarms.length}</em>}
          </button>}
          <button type="button" onClick={onOpenStandPage} title={`${stand.id} 스탠드 상세 화면으로`}>
            <Wrench size={15} aria-hidden="true"/><span>스탠드 상세</span>
          </button>
        </div>
      </footer>
    </aside>
  </>;
}

// ========== 5. 대시보드 본체 ==========
// 상태는 여기 한 곳에 모으고 아래 화면 조각에 props로 내려 준다.
// 주기 조회: 재생 위치 1초(/replay), 나머지 3초(refresh). 브라우저 탭이 숨겨지면 재생 조회는 쉰다
export default function MvpDashboard() {
  const [theme,setTheme]=useState(()=>{try{return localStorage.getItem('coldguard-theme')||'dark';}catch{return 'dark';}});
  const [user,setUser]=useState(null);
  const [authChecking,setAuthChecking]=useState(true);
  const readTabFromHash=()=>{const candidate=window.location.hash.replace(/^#st\//,'').split('?')[0];// 분석 리포트 공유 링크는 #st/reports?d=..처럼 조건이 붙는다
    return ALLOWED_TABS.has(candidate)?candidate:'overview';};
  const [tab,setTabState]=useState(readTabFromHash);
  const [lastApiSuccess,setLastApiSuccess]=useState(null);
  const [lastApiError,setLastApiError]=useState('');
  const loadMoreController=useRef(null);
  const refreshInFlight=useRef(false);
  const alarmFilterKeyRef=useRef('all|all');
  const domainInitializedRef=useRef(false);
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
  // 스탠드별 지금 장착된 작업롤·RUL (/api/rolls/current). 경보와 상관없이 재생 위치 기준으로 항상 채워진다
  const [rollNow,setRollNow]=useState({});
  const [nextBefore,setNextBefore]=useState(null);
  const [loadingMore,setLoadingMore]=useState(false);
  const [approvals,setApprovals]=useState([]);
  const [approvalPending,setApprovalPending]=useState(null);
  const [filterStatus,setFilterStatus]=useState('all');
  const [filterDomain,setFilterDomain]=useState('all');
  // 화면 전체가 같이 쓰는 스탠드('all' | '1'~'5')·작업롤 필터. 경보·작업롤·분석 리포트 탭에 함께 적용된다.
  const [filterStand,setFilterStand]=useState('all');
  const [rollFocus,setRollFocus]=useState(null);
  const [search,setSearch]=useState('');
  const [selectedAlarm,setSelectedAlarm]=useState(null);
  const [standPanelId,setStandPanelId]=useState(null);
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
    if(window.location.hash.split('?')[0]!==`#st/${normalized}`){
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
    seenAlarmIdsRef.current=null;setRollNow({});setStandPanelId(null);setRingingIds([]);setNotifIds([]);setReadNotifIds(new Set());setNotifOpen(false);
    setSysNotices([]);setFlash(null);apiErrorRef.current='';
    setUser(null);setReplay(null);setAlarms([]);setApprovals([]);setTab('overview');
  },[setTab]);
  // 관리자가 계정을 사용 중지했거나 비밀번호를 바꿔 서버가 로그인을 끊은 경우
  const [loginNotice,setLoginNotice]=useState('');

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

  // ---------- 주기 조회 (3초) ----------
  // 순서: ① /auth/me로 계정 변경·로그인 끊김 확인 → ② 경보·카메라·롤 상태·승인 대기를 한꺼번에(병렬) 조회.
  // /health(누적 판정 수 count 포함, DB에 무거움)는 5번에 1번(약 15초)만 부른다. 화면의 DB 연결 표시는
  // 경보 조회 성공 여부로도 바로 바뀌므로(lastApiError) 늦게 알아채는 일은 없다.
  const HEALTH_EVERY=5;
  const refreshTickRef=useRef(0);
  const sessionEndedRef=useRef(()=>{});
  sessionEndedRef.current=message=>{setLoginNotice(message||'다시 로그인하세요.');logout();};
  const refresh=useCallback(async({signal}={})=>{
    if(!user||signal?.aborted||refreshInFlight.current)return;
    refreshInFlight.current=true;
    try {
    const alarmQuery=new URLSearchParams({limit:'100'});
    if(filterDomain!=='all')alarmQuery.set('domain',filterDomain);
    if(filterStatus!=='all')alarmQuery.set('status',filterStatus);
    // 관리자가 내 계정을 바꿨으면(역할·분야·아이디) 화면도 맞춘다. 사용 중지·비밀번호 변경이면 서버가 401 → 로그인 화면으로
    try{
      const me=await api('/auth/me',{signal});
      if(signal?.aborted)return;
      const changed=me&&(me.username!==user.username||me.role!==user.role||(me.domains||[]).join(',')!==(user.domains||[]).join(','));
      if(changed){
        setUser(old=>old&&({...old,...me}));
        pushNotice('info','관리자가 내 계정 정보를 변경해 화면에 반영했습니다.');
        return;
      }
    }catch(e){
      if(e.name==='AbortError'||signal?.aborted)return;
      if(e.status===401){sessionEndedRef.current(e.message);return;}
    }
    const withHealth=refreshTickRef.current++%HEALTH_EVERY===0;
    const results=await Promise.allSettled([
      withHealth?api('/health',{signal}):Promise.resolve(null),
      api(`/alarms?${alarmQuery.toString()}`,{signal}),
      api('/camera/status',{signal}),
      api('/rolls/current',{signal}),
      canViewApprovals(user)?api('/approvals/pending',{signal}):Promise.resolve(null)
    ]);
    if(signal?.aborted)return;
    if(withHealth&&results[0].status==='fulfilled')setHealth(results[0].value);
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
        const freshIds=new Set(rows.map(item=>item.alarm_id));
        return [...rows,...old.filter(item=>!freshIds.has(item.alarm_id))];
      });
      setNextBefore(v.next_before??null);
    }
    if(results[3].status==='fulfilled'){
      // 예전 서버(404)면 그대로 두고 경보의 롤 정보로 대신한다
      const byStand={};
      for(const r of results[3].value?.items||[])if(r?.stand!=null)byStand[`S${r.stand}`]=r;
      setRollNow(byStand);
    }
    if(results[2].status==='fulfilled'){
      setCameraStatus(results[2].value || {state:'no_signal'});
    }else{
      // 카메라 API가 아직 없는 서버(404)이거나 일시 오류여도 경보 화면에는 영향을 주지 않음 → '신호 없음'으로만 표시
      setCameraStatus({state:'no_signal',unavailable:true});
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
    if(canViewApprovals(user)){
      const p=results[4];
      if(p.status==='fulfilled')setApprovals(Array.isArray(p.value?.items)?p.value.items:Array.isArray(p.value?.approvals)?p.value.approvals:[]);
      else if(p.reason?.name!=='AbortError')pushNotice('error',`승인 대기 조회 실패: ${p.reason?.message}`);
    }
    } finally {
      refreshInFlight.current=false;
    }
  },[user,filterStatus,filterDomain,pushNotice]);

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

  useEffect(()=>{
    if(!user)return undefined;
    refreshTickRef.current=0;          // 로그인·필터 변경 직후 첫 조회는 /health도 함께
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

  useEffect(()=>{
    if(user&&!canViewApprovals(user)&&tab==='approvals')setTab('overview');
    if(user&&!canViewCamera(user)&&tab==='camera')setTab('overview');
    if(user&&!canManageUsers(user)&&tab==='accounts')setTab('overview');
    if(user&&!canViewModels(user)&&tab==='models')setTab('overview');
  },[user,tab,setTab]);

  const visibleAlarms=useMemo(()=>alarms.filter(a=>
    (filterDomain==='all'||a.domain===filterDomain) &&
    (filterStand==='all'||String(a.stand??'')===filterStand) &&
    (rollFocus==null||String(a.roll?.roll_id??'')===String(rollFocus)) &&
    (!search||`${a.alarm_id} ${a.group_key||''} ${a.stand||''} ${a.roll?.roll_id??''} ${a.domain||''} ${a.summary?.model_name||''}`.toLowerCase().includes(search.toLowerCase()))
  ),[alarms,filterDomain,filterStand,rollFocus,search]);

  const domainCounts=useMemo(()=>{
    const counts={workroll:0,bearing:0,electrical:0,reduction:0};
    for(const a of alarms){
      if(a.status!=='done' && counts[a.domain]!=null) counts[a.domain]+=1;
    }
    return counts;
  },[alarms]);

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
  // 작업롤 현황은 공유 스탠드 필터를 따른다 (롤 필터는 거르지 않고 해당 줄을 강조만 함)
  const visibleRolls=useMemo(()=>filterStand==='all'?workRollReferences:workRollReferences.filter(r=>String(r.stand??'')===filterStand),[workRollReferences,filterStand]);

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
    setBusy(true);setApprovalPending(`${actionId}:${result}`);
    try{
      await api(`/actions/${actionId}/approval`,{method:'POST',body:JSON.stringify({result,...(approvalReason[actionId]?.trim()?{reason:approvalReason[actionId].trim()}:{})})});
      pushNotice('info',result==='approved'?'교체 요청을 승인했습니다.':'교체 요청을 반려했습니다.');
      setApprovalReason(old=>{const n={...old};delete n[actionId];return n;});
      // 3초 주기 조회가 진행 중이면 refresh()가 건너뛰므로, 처리한 요청은 바로 목록에서 뺀다 (다시 눌러 409 나는 것 방지)
      setApprovals(old=>old.filter(x=>x.action_id!==actionId));
      await refresh();
    }catch(e){
      pushNotice('error',`승인 처리 실패: ${e.message}`);
      // 이미 다른 반장이 결정한 요청이면 목록에서 뺀다
      if(e.code==='duplicate')setApprovals(old=>old.filter(x=>x.action_id!==actionId));
    }
    finally{setBusy(false);setApprovalPending(null);}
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
  // 개별 끄기: 해당 경보만 울림 목록에서 빼고, 남은 울리는 경보가 없으면 useAlarmSound 가 자동으로 소리를 멈춤
  const silenceAlarm=id=>setRingingIds(old=>old.filter(x=>x!==id));
  // 일괄 끄기: 울리는 경보 전부의 경보음을 끄고 알림도 읽음 처리 (경보 자체의 상태·조치는 그대로)
  const silenceAllAlarms=()=>{setRingingIds([]);soundRef.current?.stop?.();markNotifRead(notifications.map(a=>a.alarm_id));};
  const notifications=useMemo(()=>{
    const byId=new Map(alarms.map(a=>[a.alarm_id,a]));
    return notifIds.map(id=>byId.get(id)).filter(Boolean);
  },[notifIds,alarms]);
  const ringingIdSet=new Set(ringingAlarms.map(a=>a.alarm_id));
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

  // 스탠드 S1~S5 요약 (3D 설비·스탠드 띠·상세 탭이 같이 씀). 재생 위치가 1초마다 바뀌어 화면이 자주 다시 그려지므로
  // 경보·롤 상태가 바뀔 때만 다시 계산한다. 훅이라 아래 로그인 화면 return보다 앞에 둔다
  const standSummaries=useMemo(()=>Array.from({length:5},(_,i)=>{
    const id=`S${i+1}`;
    const related=alarms.filter(a=>Number(a.stand)===i+1);
    const latest=related[0];
    // RUL·작업롤은 작업롤 경보에만 있다. 가장 최근 경보가 베어링·전기·표면이면 RUL이 사라지지 않게, 롤 정보가 있는 가장 최근 경보에서 읽는다
    // 서버가 주는 현재 롤 상태(/api/rolls/current)를 먼저 쓴다: 작업롤 경보가 없거나 최근 목록 밖으로 밀린 스탠드도 RUL이 나온다
    const withRoll=related.find(a=>a?.roll?.roll_id!=null||rulOf(a)!=null);
    const now=rollNow[id];
    const nowRul=now?.rul==null?null:Number(now.rul);
    const activeCount=related.filter(a=>a.status!=='done').length;
    return {id,roll:now?.roll_id??withRoll?.roll?.roll_id??null,status:activeCount?'warning':'pending',
      speed:null,prob:latest?.summary?.prob??null,rul:Number.isFinite(nowRul)?nowRul:rulOf(withRoll),
      coilsSinceInstall:now?.coils_since_install??null,mileageKm:now?.mileage_km??null,rulLive:now!=null,test_active:false,
      alarmCount:related.length,activeAlarmCount:activeCount,latestAlarm:latest||null};
  }),[alarms,rollNow]);

  if(authChecking)return <div className="mvp-loading">서버 인증 확인 중…</div>;
  if(!user)return <Login notice={loginNotice} onLogin={u=>{setLoginNotice('');sound.unlock(u?.username||u?.id||null);setUser(u);if(u?.must_change_password)setTab('settings');}} theme={theme} onTheme={()=>applyTheme(theme==='dark'?'light':'dark')}/>;

  const userDomains=domainsFor(user);
  const selectableDomains=userDomains.length?userDomains:Object.keys(DOMAIN_LABEL);
  const alarmCount=alarms.length;
  // 사이드바 배지는 아직 처리할 경보(조치 완료가 아닌 것)만 센다. 모두 조치 완료면 배지가 사라진다.
  const pendingAlarmCount=alarms.filter(a=>a.status!=='done').length;
  const row=replay?.row_num??replay?.rowNo??'—';
  const state=replay?.state||'—';
  const isPlaying=['playing','running','play'].includes(String(state).toLowerCase());
  // 카메라 API가 없으면 시뮬레이션 영상으로 대신하고, 가동/정지는 공통 재생 상태를 따른다
  const camStatus=cameraStatus?.unavailable
    ?{state:isPlaying?'running':'stopped',stream_url:SIM_CAMS[0].url,simulated:true}
    :cameraStatus;
  const camMeta=CAMERA_STATE_META[normalizeCameraState(camStatus)]||CAMERA_STATE_META.no_signal;
  const title=tab==='overview'?'통합 모니터링':tab==='alarms'?'경보 및 조치 이력':tab==='approvals'?'교체 요청 승인':tab==='quality'?'데이터 품질 모니터링':tab==='rolls'?'작업롤 참조 현황':tab==='camera'?'설비 카메라 실시간 보기':tab==='reports'?'분석 리포트':tab==='handover'?'근무 교대 인수인계':tab==='settings'?'알림 설정':tab==='accounts'?'계정 관리':tab==='models'?'모델 관리':'스탠드별 상세';

  const selectedStandSummary=standSummaries.find(x=>x.id===selectedStand)||standSummaries[0];

  // ---------- 탭 간 이동 ----------
  // 다른 탭으로 갈 때 분야·스탠드·작업롤 필터를 함께 넘긴다. 열려 있는 경보 상세·스탠드 패널·알림창은 닫는다.
  const goTo=(nextTab,{domain,stand,roll,status}={})=>{
    if(domain!==undefined){
      const d=domain||'all';
      if(d==='all'||selectableDomains.includes(d))setFilterDomain(d);
    }
    if(stand!==undefined){
      const st=stand==null||stand==='all'?'all':String(stand).replace(/^s/i,'');
      setFilterStand(st);
      if(st!=='all')setSelectedStand(`S${st}`);
    }
    if(roll!==undefined)setRollFocus(roll==null?null:roll);
    if(status!==undefined)setFilterStatus(status);
    setSelectedAlarm(null);setStandPanelId(null);setNotifOpen(false);
    setTab(nextTab);
    try{window.scrollTo({top:0,behavior:'smooth'});}catch{window.scrollTo(0,0);}
  };
  const openStand=stand=>goTo('stands',{stand});
  const openRoll=(roll,stand)=>goTo('rolls',{roll,stand:stand??undefined});
  const openStandAlarms=stand=>goTo('alarms',{stand,roll:null});
  // 경보 상세의 "관련 화면" 버튼
  const navigateFromAlarm=(kind,{stand,roll,domain,row}={})=>{
    if(kind==='stand')return openStand(stand);
    if(kind==='roll')return openRoll(roll,stand);
    if(kind==='alarms')return goTo('alarms',{domain,stand:stand??'all',roll:null});
    if(kind==='reports')return goTo('reports',{domain,stand:stand??'all'});
    if(kind==='replay'){
      if(!canReplay(user))return;
      setSeekRow(String(row));
      goTo('overview');
      setTimeout(()=>document.getElementById('mvp-replay-panel')?.scrollIntoView({behavior:'smooth',block:'center'}),120);
    }
  };
  const openAlarmById=a=>setSelectedAlarm(alarms.find(x=>x.alarm_id===a.alarm_id)||a);
  const kpiLink=fn=>({role:'button',tabIndex:0,className:'cg-kpi-link',onClick:fn,onKeyDown:e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();fn();}}});

  return <div className="mvp-shell">
    <header className="mvp-header">
      <Brand onClick={()=>goTo('overview')} title="통합 모니터링으로 이동"/>
      <div className="mvp-header-actions">
        {selectableDomains.length>1&&<select
          className="mvp-header-domain-select"
          aria-label="담당 분야 필터"
          value={filterDomain}
          onChange={e=>setFilterDomain(e.target.value)}
        >
          <option value="all">전체 분야 · 미처리 {pendingAlarmCount}</option>
          {selectableDomains.map(d=>(
            <option key={d} value={d}>
              {DOMAIN_LABEL[d]||d} · 미처리 {domainCounts[d]??0}
            </option>
          ))}
        </select>}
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
                {notifTab==='alarms'&&notifications.length>0&&<button type="button" className="mvp-notif-muteall" onClick={silenceAllAlarms} disabled={!ringingAlarms.length&&!unreadCount} title="울리는 경보음을 모두 끄고 경보 알림을 모두 읽음 처리 (경보 상태·조치는 그대로)"><VolumeX size={14} aria-hidden="true"/>경보 모두 끄기{ringingAlarms.length?` (${ringingAlarms.length})`:''}</button>}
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
                <button type="button" className={`mvp-notif-item sys ${n.kind}`} onClick={()=>goTo('quality')} title="데이터 품질 화면에서 연결 상태 확인">
                  {n.kind==='error'?<AlertTriangle size={16}/>:<Bell size={16}/>}
                  <span className="mvp-notif-body">
                    <b>{n.text}</b>
                    <small>{new Date(n.at).toLocaleTimeString('ko-KR')}{n.count>1?` · ${n.count}회 반복`:''}</small>
                  </span>
                  <span className="mvp-notif-go">상태</span>
                </button>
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
                return <li key={a.alarm_id} className={'mvp-notif-row'+(ringing?' ringing':'')}>
                  <button type="button" className={'mvp-notif-item'+(unread?' unread':'')+(ringing?' ringing':'')} onClick={()=>openNotification(a)}>
                    <AlertTriangle size={16}/>
                    <span className="mvp-notif-body">
                      <b>{ringing?'신규 불량 경보':'불량 경보'} · {alarmTarget(a)} {DOMAIN_LABEL[a.domain]||a.domain||''}</b>
                      <small>{fmtDate(a.latest?.sim_time||a.created_at)} · {STATUS_LABEL[a.status]||a.status||'—'}{a.summary?.decision?` · ${DECISION_LABEL[a.summary.decision]||a.summary.decision}`:''}</small>
                    </span>
                    <span className="mvp-notif-go">상세</span>
                  </button>
                  {ringing&&<button type="button" className="mvp-notif-mute" onClick={()=>silenceAlarm(a.alarm_id)} aria-label={`${alarmTarget(a)} 경보음 끄기`} title="이 경보의 경보음 끄기"><VolumeX size={14}/><span>끄기</span></button>}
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
        <button type="button" className={tab==='alarms'?'active':''} onClick={()=>setTab('alarms')}><AlertTriangle/>경보 및 조치 이력 {pendingAlarmCount > 0 && <em title="조치 완료가 아닌 경보">{pendingAlarmCount}</em>}</button>
        <div className="mvp-side-label">ANALYSIS</div>
        <button type="button" className={tab==='reports'?'active':''} onClick={()=>setTab('reports')}><BarChart3/>분석 리포트</button>
        <div className="mvp-side-label">WORKFLOW</div>
        <button type="button" className={tab==='handover'?'active':''} onClick={()=>setTab('handover')}><ClipboardList/>근무 인수인계</button>
        {canViewApprovals(user)&&<button type="button" className={tab==='approvals'?'active':''} onClick={()=>setTab('approvals')}><ShieldCheck/>교체 요청 승인 <em>{approvals.length}</em></button>}
        <div className="mvp-side-label">SETTINGS</div>
        <button type="button" className={tab==='settings'?'active':''} onClick={()=>setTab('settings')}><Settings/>알림 설정</button>
        {canManageUsers(user)&&<button type="button" className={tab==='accounts'?'active':''} onClick={()=>setTab('accounts')}><Users/>계정 관리</button>}
        {canViewModels(user)&&<button type="button" className={tab==='models'?'active':''} onClick={()=>setTab('models')}><Cpu/>모델 관리</button>}
        <SidebarStatus
          user={user}
          roleLabel={ROLE_LABEL[user.role]||user.role}
          domainsText={userDomains.length?userDomains.map(d=>DOMAIN_LABEL[d]||d).join(' · '):'전 분야 권한'}
          health={health}
          lastApiError={lastApiError}
          lastApiSuccess={lastApiSuccess}
          row={row}
          isPlaying={isPlaying}
          camLabel={camMeta.label}
          camTone={camMeta.badgeClass}
          onOpenStatus={()=>goTo('quality')}
          onOpenAccount={()=>goTo('settings')}
        />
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
            <article {...kpiLink(()=>goTo('quality'))} title="데이터 품질 화면으로"><small>API · DB 상태</small><strong>{health?'정상':'확인 중'}</strong><span>{health?.db==='ok'?'DB 연결 정상':health?.db_status||health?.database||'DB 상태 확인'}</span></article>
            <article {...(canReplay(user)?{...kpiLink(()=>document.getElementById('mvp-replay-panel')?.scrollIntoView({behavior:'smooth',block:'center'})),title:'재생 패널로'}:{})}><small>재생 상태 · 위치</small><strong>{isPlaying?'재생 중':state==='—'?'—':'일시정지'}</strong><span>Row {fmtNum(row)} / {fmtNum(replay?.last_row)}</span></article>
            <article {...kpiLink(()=>canViewCamera(user)?goTo('camera'):goTo('quality'))} title={canViewCamera(user)?'설비 카메라 화면으로':'데이터 품질 화면으로'}><small>설비 카메라 가동 감지</small><strong>{camMeta.label}</strong><span>{camMeta.desc.split(' (')[0]}</span></article>
            <article {...kpiLink(()=>goTo('alarms'))} title="경보 및 조치 이력으로"><small>조회된 경보 ({filterDomain==='all'?'전체':DOMAIN_LABEL[filterDomain]||filterDomain})</small><strong>{alarmCount.toLocaleString('ko-KR')}</strong><span>현재 필터 기준 · 최신순</span></article>
          </section>

          <section className="mvp-domain-strip" aria-label="이상 4종 분야별 요약" title="누르면 이 분야로 화면 전체를 거릅니다">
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
          {filterDomain!=='all'&&<div className="cg-domain-next" role="status">
            <span className="cg-filter-chip"><small>분야 필터</small>{DOMAIN_LABEL[filterDomain]||filterDomain}<button type="button" aria-label="분야 필터 해제" title="분야 필터 해제" onClick={()=>setFilterDomain('all')}><X size={12}/></button></span>
            <span className="cg-domain-next-text">화면 전체가 이 분야 기준으로 바뀌었습니다</span>
            <div className="cg-domain-next-actions">
              <button type="button" className="cg-btn sm" onClick={()=>goTo('alarms')}><AlertTriangle size={15} aria-hidden="true"/>{DOMAIN_LABEL[filterDomain]||filterDomain} 경보 목록</button>
              <button type="button" className="cg-btn sm" onClick={()=>goTo('reports')}><BarChart3 size={15} aria-hidden="true"/>{DOMAIN_LABEL[filterDomain]||filterDomain} 분석 리포트</button>
            </div>
          </div>}

          <EquipmentMonitorPanel
            view={canViewCamera(user)?equipView:'3d'}
            onViewChange={changeEquipView}
            showCamera={canViewCamera(user)}
            camMeta={camMeta}
            scene={<Suspense fallback={<LazyFallback text="3D 설비 불러오는 중…"/>}><StandScene3D stands={standSummaries} selected={selectedStand} onSelect={setSelectedStand} onOpen={setStandPanelId} running={isPlaying} playSpeed={Number(replay?.speed??speed)||1} connected={Boolean(health?.status==='ok'||health?.db==='ok')}/></Suspense>}
            camera={<EquipmentCameraPanel cameraStatus={camStatus} embedded wall={equipView==='camera'} stand={selectedStand} onSelectStand={setSelectedStand} onOpenFull={()=>setTab('camera')}/>}
            stands={standSummaries}
            selectedStand={selectedStand}
            onSelectStand={setSelectedStand}
            onOpenStand={()=>openStand(selectedStand.slice(1))}
          />

          {canReplay(user)&&<ReplayPanel
            replay={replay}
            isPlaying={isPlaying}
            speed={speed}
            seekRow={seekRow}
            onSeekRowChange={setSeekRow}
            canControl={canReplay(user)}
            busy={busy}
            onCommand={(command,extra)=>{if(command==='speed')setSpeed(extra.value);replayCommand(command,extra);}}
          />}
          <section className="mvp-panel">
            <div className="mvp-panel-head"><div><span className="mvp-eyebrow">LATEST ALARMS</span><h2>최근 경보</h2></div><button type="button" className="cg-btn sm" onClick={()=>goTo('alarms',{stand:'all',roll:null})}><AlertTriangle size={14} aria-hidden="true"/>전체 경보 보기<ArrowRight size={14} aria-hidden="true"/></button></div>
            <AlarmTable alarms={alarms.slice(0,8)} onDetail={setSelectedAlarm} compact onOpenStand={openStand} onOpenRoll={openRoll}/>
          </section>
        </>}

        {tab==='camera'&&canViewCamera(user)&&<EquipmentCameraPanel cameraStatus={camStatus} stand={selectedStand} onSelectStand={setSelectedStand}/>}
        {tab==='reports'&&<>
          <FilterContext domain={filterDomain} stand={filterStand} onClearDomain={()=>setFilterDomain('all')} onClearStand={()=>setFilterStand('all')} note="분석 리포트은 '데이터 불러오기'를 눌러야 바뀐 필터로 다시 집계됩니다."/>
          <Suspense fallback={<LazyFallback text="분석 리포트 불러오는 중…"/>}>
          <ReportsPanel api={api} user={user} replay={replay} labels={REPORT_LABELS}
            domain={filterDomain} onDomainChange={d=>{if(d==='all'||selectableDomains.includes(d))setFilterDomain(d);}}
            stand={filterStand} onStandChange={setFilterStand}
            onOpenAlarm={openAlarmById}/>
          </Suspense>
        </>}

        {tab==='stands'&&<section className="mvp-panel">
          <div className="mvp-panel-head"><div><span className="mvp-eyebrow">STAND DETAIL</span><h2>{selectedStand} 상세 상태</h2></div><select value={selectedStand} onChange={e=>{setSelectedStand(e.target.value);setFilterStand(e.target.value.slice(1));}}>{standSummaries.map(x=><option key={x.id} value={x.id}>{x.id}</option>)}</select></div>
          <div className="mvp-kpis">
            <article><small>스탠드</small><strong>{selectedStand}</strong><span>5-Stand Tandem Cold Mill</span></article>
            <article {...kpiLink(()=>openStandAlarms(selectedStand.slice(1)))} title="이 스탠드 경보 목록으로"><small>관련 경보</small><strong>{selectedStandSummary?.alarmCount||0}</strong><span>현재 재생 위치 기준 · 목록 보기 →</span></article>
            <article><small>최근 판정</small><strong>{selectedStandSummary?.latestAlarm?.summary?.decision||'—'}</strong><span>{selectedStandSummary?.latestAlarm?.summary?.model_name||'판정 데이터 없음'}</span></article>
            {selectedStandSummary?.roll
              ?<article {...kpiLink(()=>openRoll(selectedStandSummary.roll,selectedStand.slice(1)))} title="작업롤 현황으로"><small>작업롤 ID</small><strong>{selectedStandSummary.roll}</strong><span>{selectedStandSummary.rulLive?'현재 장착 롤':'최근 경보 기준'} · 롤 현황 →</span></article>
              :<article><small>작업롤 ID</small><strong>—</strong><span>최근 경보 기준</span></article>}
            <article><small>남은 코일 수 (RUL)</small><strong>{selectedStandSummary?.rul!=null?`${fmtNum(selectedStandSummary.rul)}코일`:'—'}</strong><span>{selectedStandSummary?.rul!=null
              ?(selectedStandSummary.rulLive&&selectedStandSummary.coilsSinceInstall!=null
                ?`장착 후 ${fmtNum(selectedStandSummary.coilsSinceInstall)}코일 · ${selectedStandSummary.mileageKm!=null?`${Number(selectedStandSummary.mileageKm).toFixed(1)}/120 km`:'롤숍 교체 계획 참고'}`
                :'롤숍 교체 계획 참고')
              :selectedStandSummary?.rulLive?'장착 직후라 아직 계산 전':'RUL 정보 없음'}</span></article>
          </div>
          {selectedStandSummary?.latestAlarm?<AlarmTable alarms={alarms.filter(a=>Number(a.stand)===Number(selectedStand.slice(1)))} onDetail={setSelectedAlarm} onRefresh={refresh} user={user} onOpenRoll={openRoll}/>:<p className="mvp-empty">현재 재생 위치까지 이 스탠드에 연결된 경보가 없습니다.</p>}
          <div className="cg-action-row">
            <button type="button" className="cg-btn" onClick={()=>goTo('overview')}><Activity size={16} aria-hidden="true"/>통합 모니터링</button>
            <button type="button" className="cg-btn" onClick={()=>goTo('rolls',{stand:selectedStand.slice(1),roll:null})}><Database size={16} aria-hidden="true"/>{selectedStand} 작업롤 현황</button>
            <button type="button" className="cg-btn" onClick={()=>goTo('reports',{stand:selectedStand.slice(1)})}><BarChart3 size={16} aria-hidden="true"/>{selectedStand} 분석 리포트</button>
            <button type="button" className="cg-btn primary" onClick={()=>openStandAlarms(selectedStand.slice(1))}><AlertTriangle size={16} aria-hidden="true"/>{selectedStand} 경보 목록</button>
          </div>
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
          <div className="cg-action-row">
            {canViewCamera(user)&&<button type="button" className="cg-btn" onClick={()=>goTo('camera')}><Camera size={16} aria-hidden="true"/>설비 카메라</button>}
            {canReplay(user)&&<button type="button" className="cg-btn" onClick={()=>{goTo('overview');setTimeout(()=>document.getElementById('mvp-replay-panel')?.scrollIntoView({behavior:'smooth',block:'center'}),120);}}><CirclePlay size={16} aria-hidden="true"/>재생 패널</button>}
            <button type="button" className="cg-btn primary" onClick={()=>refresh()}><RefreshCw size={16} aria-hidden="true"/>지금 다시 확인</button>
          </div>
        </section>}

        {tab==='rolls'&&<>
          <FilterContext domain={filterDomain} stand={filterStand} roll={rollFocus} rollMode="highlight" onClearDomain={()=>setFilterDomain('all')} onClearStand={()=>setFilterStand('all')} onClearRoll={()=>setRollFocus(null)}/>
          <section className="mvp-panel">
          <div className="mvp-panel-head"><div><span className="mvp-eyebrow">WORK ROLL REFERENCES</span><h2>경보에 연결된 작업롤 참조 현황</h2></div><span className="mvp-muted">{visibleRolls.length}개 식별</span></div>
          {!visibleRolls.length?<p className="mvp-empty">{filterStand!=='all'?`S${filterStand}에서`:'현재 조회된 경보에서'} 작업롤 식별 정보를 찾지 못했습니다.</p>:<div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>작업롤 ID</th><th>스탠드</th><th>장착 후 코일</th><th>연결 경보</th><th>최근 가상 시각</th><th>최근 경보</th></tr></thead><tbody>{visibleRolls.map(roll=>{
            const focused=rollFocus!=null&&String(roll.rollId)===String(rollFocus);
            return <tr key={`${roll.stand ?? "unknown"}-${roll.rollId}`} className={focused?'cg-row-focus':undefined} ref={focused?(el=>{if(el&&!el.dataset.scrolled){el.dataset.scrolled='1';el.scrollIntoView({block:'center',behavior:'smooth'});}}):undefined}>
              <td><b>{roll.rollId}</b></td>
              <td>{roll.stand==null?'—':<button type="button" className="cg-link-chip" title={`S${roll.stand} 스탠드 상세로`} onClick={()=>openStand(roll.stand)}>S{roll.stand}</button>}</td>
              <td>{fmtNum(roll.coilsSinceInstall)}</td>
              <td><button type="button" className="mvp-text-btn" title="이 롤의 경보만 경보 목록에서 보기" onClick={()=>goTo('alarms',{roll:roll.rollId,stand:'all'})}>{roll.alarms.length}건 보기</button></td>
              <td>{fmtDate(roll.latestAt)}</td>
              <td><button type="button" className="mvp-text-btn" onClick={()=>setSelectedAlarm(roll.alarms[0])}>경보 상세</button></td>
            </tr>;})}</tbody></table></div>}
          </section>
        </>}

        {tab==='alarms'&&<FilterContext domain={filterDomain} stand={filterStand} roll={rollFocus} onClearDomain={()=>setFilterDomain('all')} onClearStand={()=>setFilterStand('all')} onClearRoll={()=>setRollFocus(null)}/>}
        {tab==='alarms'&&<section className="mvp-panel">
          <div className="mvp-panel-head"><div><span className="mvp-eyebrow">ALARM MANAGEMENT</span><h2>경보 목록</h2></div><span className="mvp-muted">내 권한 분야 · 재생 위치까지</span></div>
          <div className="mvp-filters">
            <label><Search size={16}/><input value={search} onChange={e=>setSearch(e.target.value)} placeholder="경보·모델 검색"/></label>
            <select value={filterStatus} onChange={e=>setFilterStatus(e.target.value)}><option value="all">전체 상태</option><option value="open">미확인</option><option value="acknowledged">확인 완료</option><option value="in_progress">조치 중</option><option value="done">조치 완료</option></select>
            <select value={filterDomain} onChange={e=>setFilterDomain(e.target.value)}><option value="all">전체 분야</option>{selectableDomains.map(d=><option key={d} value={d}>{DOMAIN_LABEL[d]||d}</option>)}</select>
            <select value={filterStand} onChange={e=>setFilterStand(e.target.value)} aria-label="스탠드 필터"><option value="all">전체 스탠드</option>{['1','2','3','4','5'].map(n=><option key={n} value={n}>S{n}</option>)}</select>
          </div>
          <AlarmTable alarms={visibleAlarms} onDetail={setSelectedAlarm} onRefresh={refresh} user={user} onOpenStand={openStand} onOpenRoll={openRoll}/>
          {nextBefore&&<div className="mvp-load-more"><button disabled={loadingMore} onClick={loadMoreAlarms}>{loadingMore?'불러오는 중…':'이전 경보 더 보기'}</button></div>}
        </section>}

        {tab==='approvals'&&canViewApprovals(user)&&<section className="mvp-panel">
          <div className="mvp-panel-head">
            <div><span className="mvp-eyebrow">REPLACEMENT APPROVAL</span><h2>승인 대기 교체 요청</h2></div>
            <span className={`cg-count-pill ${approvals.length?'warn':''}`}>{approvals.length?`대기 ${approvals.length}건`:'대기 없음'}</span>
          </div>
          {!approvals.length
            ?<div className="cg-empty"><ShieldCheck size={22} aria-hidden="true"/><b>승인 대기 중인 교체 요청이 없습니다</b><span>작업자가 경보에서 '교체 요청'을 저장하면 여기에 나타납니다.</span></div>
            :<div className="cg-approval-list">{approvals.map(a=><ApprovalCard key={a.action_id} item={a}
                reason={approvalReason[a.action_id]||''}
                onReason={v=>setApprovalReason(old=>({...old,[a.action_id]:v}))}
                onDecide={result=>approve(a.action_id,result)}
                alarm={alarms.find(x=>x.alarm_id===a.alarm_id)}
                busy={busy} pending={approvalPending} canDecide={canApprove(user)}
                onOpenAlarm={openAlarmById} onOpenStand={openStand}/>)}</div>}
        </section>}
        {tab==='approvals'&&canViewApprovals(user)&&<ApprovalHistory api={api} labels={REPORT_LABELS} onOpenAlarm={openAlarmById}/>}
        {tab==='handover'&&<HandoverPanel api={api} user={user} labels={REPORT_LABELS} onOpenAlarm={openAlarmById}/>}
        {tab==='settings'&&<SettingsPanel sound={sound} user={user} api={api} mustChangePassword={Boolean(user?.must_change_password)} onPasswordChanged={()=>setUser(u=>u&&({...u,must_change_password:false}))}/>}
        {tab==='accounts'&&canManageUsers(user)&&<AccountsPanel api={api} labels={REPORT_LABELS} roleLabels={ROLE_LABEL}/>}
        {tab==='models'&&canViewModels(user)&&<ModelsPanel api={api} labels={REPORT_LABELS} canSwitch={canSwitchModels(user)}/>}
        <footer className="mvp-footer">SteelTrust · ColdGuard Ai v1.2</footer>
      </main>
    </div>
    {flash&&<div className={`mvp-flash ${flash.kind}`} role={flash.kind==='error'?'alert':'status'} key={flash.id}>
      {flash.kind==='error'?<AlertTriangle size={16} aria-hidden="true"/>:<Bell size={16} aria-hidden="true"/>}
      <span>{flash.text}</span>
      <button type="button" aria-label="알림 닫기" onClick={()=>setFlash(null)}><X size={14}/></button>
    </div>}
    {standPanelId&&<StandSidePanel
      stand={standSummaries.find(x=>x.id===standPanelId)}
      alarms={alarms.filter(a=>Number(a.stand)===Number(standPanelId.slice(1)))}
      user={user}
      connected={Boolean(health?.status==='ok'||health?.db==='ok')}
      onClose={()=>setStandPanelId(null)}
      onOpenAlarm={a=>setSelectedAlarm(a)}
      onOpenStandPage={()=>openStand(standPanelId.slice(1))}
      onOpenAlarms={()=>openStandAlarms(standPanelId.slice(1))}
      onActed={()=>{refresh().catch(()=>{});}}
    />}
    {selectedAlarm&&<AlarmDetail alarm={selectedAlarm} onClose={()=>setSelectedAlarm(null)} onNavigate={navigateFromAlarm} canReplay={canReplay(user)}/>}
  </div>;
}

// ========== 6. 화면 조각 (설비 패널 · 재생 패널 · 승인 카드 · 경보 표) ==========
const EQUIP_VIEWS=[['both','함께 보기'],['3d','3D 설비'],['camera','카메라']];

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
    <div className="mvp-equipment-actions"><button type="button" className="cg-btn sm" onClick={onOpenStand}><Wrench size={14} aria-hidden="true"/>{selectedStand} 스탠드 상세 보기<ArrowRight size={14} aria-hidden="true"/></button></div>
  </section>;
}

const REPLAY_SPEEDS=[1,2,5,10,20];
const REPLAY_STATE_META={
  playing:{label:'재생 중',tone:'ok'},running:{label:'재생 중',tone:'ok'},play:{label:'재생 중',tone:'ok'},
  paused:{label:'일시정지',tone:'warn'},pause:{label:'일시정지',tone:'warn'},
  stopped:{label:'정지',tone:'idle'},idle:{label:'대기',tone:'idle'},ended:{label:'재생 완료',tone:'idle'},finished:{label:'재생 완료',tone:'idle'}
};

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
  return <section className="mvp-panel mvp-replay" id="mvp-replay-panel">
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

function alarmTarget(a) {
  if(a?.roll?.roll_id)return `롤 ${a.roll.roll_id}`;
  if(a?.stand!=null&&a.stand!=='')return String(a.stand).toUpperCase().startsWith('S')?String(a.stand):`S${a.stand}`;
  return a?.group_key||'대상 미상';
}

// 교체 요청 승인 카드 (분야 반장: 승인/반려, 공장 관리자: 조회만)
// 왼쪽: 무엇을(분야·스탠드·롤) · 누가 · 왜(요청 메모) · 경보 근거 / 오른쪽: 결정 사유 + 승인·반려
const waitInfo = iso => {
  const t = iso ? new Date(iso).getTime() : NaN;
  if (!Number.isFinite(t)) return null;
  const m = Math.max(0, Math.round((Date.now() - t) / 60000));
  const text = m < 1 ? '방금 요청' : m < 60 ? `${m}분 대기` : m < 1440 ? `${Math.floor(m / 60)}시간 ${m % 60 ? `${m % 60}분 ` : ''}대기` : `${Math.floor(m / 1440)}일 대기`;
  return {text, tone: m >= 120 ? 'late' : m >= 30 ? 'warn' : 'fresh'};
};
// group_key(roll:816, stand:3, coil:2020) → 사람이 읽는 대상 이름
const groupKeyLabel = key => {
  const [kind, id] = String(key || '').split(':');
  if (!id) return key || '';
  return kind === 'roll' ? `작업롤 ${id}` : kind === 'stand' ? `S${id} 스탠드` : kind === 'coil' ? `코일 ${id}` : key;
};
const fmtClockTime = iso => {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return '';
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay ? `오늘 ${d.toLocaleTimeString('ko-KR', {hour: '2-digit', minute: '2-digit'})}`
    : d.toLocaleString('ko-KR', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'});
};
const APPROVAL_REASON_PRESETS = ['즉시 교체 진행', '다음 정기 정비 때 교체', '추가 점검 후 재요청'];
function ApprovalCard({item: a, alarm, reason, onReason, onDecide, busy, pending, canDecide=true, onOpenAlarm, onOpenStand}) {
  const stand = a.stand != null && a.stand !== '' ? Number(a.stand) : null;
  const memo = (a.reason || a.memo || '').trim();
  const isBusy = key => pending === `${a.action_id}:${key}`;
  const wait = waitInfo(a.created_at);
  const who = a.requested_by || a.username || '요청자 미상';
  const target = groupKeyLabel(a.group_key);
  // 대상이 스탠드 자체면 'S2 스탠드', 롤·코일이면 'S4 · 작업롤 816' (스탠드를 두 번 쓰지 않게)
  const title = String(a.group_key||'').startsWith('stand:') || stand==null ? (target||'교체 대상') : `S${stand} · ${target||'교체 대상'}`;
  const decision = alarm?.summary?.decision;
  const score = alarm?.summary?.score;
  const rul = alarm ? rulOf(alarm) : null;
  const addPreset = text => onReason(reason.trim() ? (reason.includes(text) ? reason : `${reason.trim()} · ${text}`) : text);
  return <article className={`cg-approval d-${a.domain||'none'}`} aria-label={`경보 #${a.alarm_id} 교체 요청`}>
    <div className="cg-approval-main">
      <header className="cg-approval-head">
        <span className={`cg-domain-tag d-${a.domain||'none'}`}>{DOMAIN_LABEL[a.domain]||a.domain||'분야 미상'}</span>
        <h3 className="cg-approval-title">{title} 교체 요청</h3>
        {wait&&<span className={`cg-approval-wait ${wait.tone}`} title={fmtDate(a.created_at)}><Clock3 size={13} aria-hidden="true"/>{wait.text}</span>}
      </header>

      <div className="cg-approval-meta">
        <span className="cg-approval-avatar" aria-hidden="true">{who.slice(0,1).toUpperCase()}</span>
        <span><b>{who}</b> 요청 <time dateTime={a.created_at}>{fmtClockTime(a.created_at)}</time></span>
        <span className="cg-approval-links">
          <button type="button" className="cg-link-chip" title="경보 상세 열기" onClick={()=>onOpenAlarm(a)}>경보 #{a.alarm_id}</button>
          {stand!=null&&<button type="button" className="cg-link-chip" title={`S${stand} 스탠드 상세로`} onClick={()=>onOpenStand(stand)}>S{stand} 상세</button>}
        </span>
      </div>

      {memo
        ?<blockquote className="cg-approval-memo"><MessageSquareText size={14} aria-hidden="true"/><span>{memo}</span></blockquote>
        :<p className="cg-approval-memo empty"><MessageSquareText size={14} aria-hidden="true"/>요청 메모 없음 · 근거는 경보 상세에서 확인하세요</p>}

      {alarm&&<dl className="cg-approval-facts">
        <div><dt>최근 판정</dt><dd><span className={`mvp-decision ${decision||''}`}>{DECISION_LABEL[decision]||decision||'—'}</span></dd></div>
        <div><dt>판정 점수</dt><dd>{fmtNum(score)}</dd></div>
        <div><dt>남은 코일 (RUL)</dt><dd className={rul!=null&&rul<=10?'hi':''}>{rul==null?'—':`${fmtNum(rul)}코일`}</dd></div>
        <div><dt>경보 상태</dt><dd>{STATUS_LABEL[alarm.status]||alarm.status||'—'}</dd></div>
      </dl>}
    </div>

    {!canDecide
      ?<div className="cg-approval-side readonly"><ShieldCheck size={18} aria-hidden="true"/><p>승인·반려는 <b>{DOMAIN_LABEL[a.domain]||'해당'} 반장</b> 계정에서 할 수 있습니다.</p></div>
      :<div className="cg-approval-side">
        <label htmlFor={`cg-approval-reason-${a.action_id}`}>결정 사유 <em>선택 · 반려할 때는 적어 주세요</em></label>
        <textarea id={`cg-approval-reason-${a.action_id}`} rows={2} maxLength={200} value={reason} onChange={e=>onReason(e.target.value)} placeholder="예: 다음 정기 정비 때 교체" disabled={busy}/>
        <div className="cg-approval-presets" aria-label="자주 쓰는 사유">
          {APPROVAL_REASON_PRESETS.map(t=><button type="button" key={t} disabled={busy} onClick={()=>addPreset(t)}>{t}</button>)}
        </div>
        <div className="cg-approval-buttons">
          <button type="button" className="cg-btn danger" disabled={busy} onClick={()=>onDecide('rejected')}><X size={15} aria-hidden="true"/>{isBusy('rejected')?'처리 중…':'반려'}</button>
          <button type="button" className="cg-btn primary ok" disabled={busy} onClick={()=>onDecide('approved')}><Check size={15} aria-hidden="true"/>{isBusy('approved')?'처리 중…':'승인'}</button>
        </div>
      </div>}
  </article>;
}

// 지금 적용 중인 공유 필터(분야·스탠드·작업롤)를 화면 위에 보여 주고, ×로 하나씩 풀 수 있게 한다
function FilterContext({domain,stand,roll,rollMode='filter',onClearDomain,onClearStand,onClearRoll,note}) {
  const chips=[];
  if(domain&&domain!=='all')chips.push(['분야',DOMAIN_LABEL[domain]||domain,onClearDomain]);
  if(stand&&stand!=='all')chips.push(['스탠드',`S${stand}`,onClearStand]);
  if(roll!=null&&onClearRoll)chips.push([rollMode==='highlight'?'강조한 롤':'작업롤',String(roll),onClearRoll]);
  if(!chips.length)return null;
  return <div className="cg-filter-context" role="status">
    <span className="cg-filter-label">함께 적용된 필터</span>
    {chips.map(([k,v,clear])=><span className="cg-filter-chip" key={k}><small>{k}</small>{v}{clear&&<button type="button" aria-label={`${k} 필터 해제`} title={`${k} 필터 해제`} onClick={clear}><X size={12}/></button>}</span>)}
    {note&&<span className="cg-filter-note">{note}</span>}
  </div>;
}

// 경보 대상 칸: 스탠드 → 스탠드 상세, 롤 ID → 작업롤 현황으로 바로 이동
function AlarmTarget({a,onOpenStand,onOpenRoll}) {
  const rollId=a.roll?.roll_id;
  const stand=a.stand!=null&&a.stand!==''?Number(a.stand):null;
  if(rollId==null&&stand==null)return a.group_key||'—';
  return <span className="cg-target-links">
    {stand!=null&&(onOpenStand?<button type="button" className="cg-link-chip" title={`S${stand} 스탠드 상세로 이동`} onClick={()=>onOpenStand(stand)}>S{stand}</button>:<span>S{stand}</span>)}
    {rollId!=null&&(onOpenRoll?<button type="button" className="cg-link-chip roll" title={`작업롤 ${rollId} 현황으로 이동`} onClick={()=>onOpenRoll(rollId,stand)}>롤 {rollId}</button>:<span>롤 {rollId}</span>)}
  </span>;
}

function AlarmTable({alarms,onDetail,onRefresh,user,compact=false,onOpenStand,onOpenRoll}) {
  if(!alarms.length)return <p className="mvp-empty">표시할 경보가 없습니다.</p>;
  return <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>발생 시각</th><th>분야</th><th>대상</th><th>판정</th><th>점수</th><th>상태</th><th>근거</th>{!compact&&<th>조치</th>}</tr></thead><tbody>{alarms.map(a=><tr key={a.alarm_id}><td>{fmtDate(a.latest?.sim_time||a.created_at)}</td><td>{DOMAIN_LABEL[a.domain]||a.domain}</td><td><AlarmTarget a={a} onOpenStand={onOpenStand} onOpenRoll={onOpenRoll}/></td><td><span className={`mvp-decision ${a.summary?.decision||''}`}>{DECISION_LABEL[a.summary?.decision]||a.summary?.decision||'—'}</span></td><td>{fmtNum(a.summary?.score)}</td><td><span className={`mvp-status ${a.status}`}>{STATUS_LABEL[a.status]||a.status}</span></td><td><button className="mvp-text-btn" onClick={()=>onDetail(a)}>상세 보기</button></td>{!compact&&<td><AlarmActions alarm={a} user={user} onDone={onRefresh}/></td>}</tr>)}</tbody></table></div>;
}
