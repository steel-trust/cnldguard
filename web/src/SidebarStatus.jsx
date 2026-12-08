import React, {useEffect, useState} from 'react';
import {Camera, Database, PlayCircle, Server} from 'lucide-react';

// 사이드바 아래에 고정되는 두 카드: 접속자(지금 로그인한 계정) + 서버 상태
// 데이터는 MvpDashboard가 이미 조회한 값(health, replay, camera)을 그대로 받아서 보여 준다. 새 API 호출 없음.

const fmtElapsed = ms => {
  const m = Math.max(0, Math.floor(ms / 60000));
  if (m < 1) return '방금 접속';
  if (m < 60) return `${m}분째 접속 중`;
  const h = Math.floor(m / 60);
  return `${h}시간 ${m % 60}분째 접속 중`;
};

const fmtAgo = ts => {
  if (!ts) return '아직 없음';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 5) return '방금';
  if (s < 60) return `${s}초 전`;
  return `${Math.floor(s / 60)}분 전`;
};

function StatusRow({icon: Icon, label, value, tone}) {
  return <li className="cg-ss-row">
    <Icon aria-hidden="true"/>
    <span>{label}</span>
    <b className={tone ? `tone-${tone}` : ''}>{value}</b>
  </li>;
}

export default function SidebarStatus({user, roleLabel, domainsText, health, lastApiError, lastApiSuccess, row, isPlaying, camLabel, camTone, onOpenStatus, onOpenAccount}) {
  const [since] = useState(() => Date.now());
  const [, tick] = useState(0);
  // 경과 시간·"n초 전" 표시만 갱신 (서버 호출 아님)
  useEffect(() => {
    const id = setInterval(() => tick(n => n + 1), 15000);
    return () => clearInterval(id);
  }, []);

  const name = user?.display_name || user?.name || user?.username || '—';
  const initial = String(name).trim().charAt(0).toUpperCase() || '?';

  const apiState = lastApiError ? 'down' : health ? 'ok' : 'wait';
  const apiText = {ok: '정상', down: '연결 끊김', wait: '확인 중'}[apiState];
  const dbOk = health?.db === 'ok';
  const overall = apiState === 'ok' && dbOk ? 'ok' : apiState === 'down' ? 'down' : 'wait';
  const overallText = {ok: '모든 서비스 정상', down: '서버 연결 확인 필요', wait: '상태 확인 중'}[overall];

  return <div className="cg-side-status">
    <section className={'cg-ss-card cg-ss-user'+(onOpenAccount?' is-link':'')} aria-label="접속자" onClick={onOpenAccount} onKeyDown={onOpenAccount?e=>{if(e.key==='Enter'){e.preventDefault();onOpenAccount();}}:undefined} tabIndex={onOpenAccount?0:undefined} role={onOpenAccount?'button':undefined} title={`${roleLabel} · ${domainsText} · ${fmtElapsed(Date.now() - since)}`}>
      <div className="cg-ss-me">
        <span className="cg-ss-avatar" aria-hidden="true">{initial}<i className="ok"/></span>
        <div>
          <b>{name}</b>
          <small>{roleLabel} · {domainsText}</small>
          <small className="cg-ss-since">{fmtElapsed(Date.now() - since)}</small>
        </div>
      </div>
    </section>

    <section className={'cg-ss-card'+(onOpenStatus?' is-link':'')} aria-label="서버 상태 (누르면 데이터 품질 화면)" tabIndex={0} onClick={onOpenStatus} onKeyDown={onOpenStatus?e=>{if(e.key==='Enter'){e.preventDefault();onOpenStatus();}}:undefined} role={onOpenStatus?'button':undefined}>
      <header><span>서버 상태</span><em className={`st-${overall}`}><i className={overall}/>{overallText}</em></header>
      <ul>
        <StatusRow icon={Server} label="API" value={apiText} tone={apiState === 'ok' ? 'ok' : apiState === 'down' ? 'bad' : 'warn'}/>
        <StatusRow icon={Database} label="DB" value={health ? (dbOk ? '정상' : health.db || '오류') : '—'} tone={health ? (dbOk ? 'ok' : 'bad') : 'warn'}/>
        <StatusRow icon={PlayCircle} label="재생" value={`${isPlaying ? '재생 중' : '일시정지'} · Row ${row}`} tone={isPlaying ? 'ok' : 'warn'}/>
        <StatusRow icon={Camera} label="카메라" value={camLabel} tone={camTone === 'ok' ? 'ok' : 'warn'}/>
      </ul>
      <p className="cg-ss-foot" title={lastApiError || undefined}>
        {lastApiError ? `오류: ${lastApiError}` : `마지막 응답 ${fmtAgo(lastApiSuccess)}`}
      </p>
    </section>
  </div>;
}
