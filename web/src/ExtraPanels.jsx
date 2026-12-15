// 대시보드 추가 기능 모음
//  - DemoScenarios      : 시연 구간 바로가기 (공통 재생 패널 안)
//  - LifecycleTimeline  : 롤·경보 생애 타임라인 (경보 상세 안)
//  - MethodCompare      : 판정 방법 3종 비교 (경보 상세 안, 백엔드 API 필요)
//  - ApprovalHistory    : 교체 승인·반려 이력 (승인 탭, 백엔드 API 필요)
//  - HandoverPanel      : 근무 교대 인수인계 요약 (새 탭)
//  - SettingsPanel      : 경보음 · 모바일 푸시 설정 (새 탭)
//  - AccountsPanel      : 계정 관리 (시스템 관리자, 새 탭, 백엔드 API 필요)
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Bookmark, Check, FileSpreadsheet, Play, Plus, Printer, RefreshCw, RotateCcw, Trash2, UserPlus, Volume2, X} from 'lucide-react';
import PushSettings from './PushSettings.jsx';
import {downloadCsv, mapLimit, minutesBetween, stamp, standKey} from './reportUtils.js';

const DOMAIN_ORDER = ['workroll', 'bearing', 'electrical', 'reduction'];
const ROLE_OPTIONS = ['operator', 'engineer', 'lead', 'manager', 'admin', 'viewer'];
const MISSING_API = new Set([404, 405, 501]);
const isMissingApi = e => MISSING_API.has(e?.status);

const fmtTime = v => {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString('ko-KR', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'});
};
const fmtNum = (v, d = 3) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toLocaleString('ko-KR', {maximumFractionDigits: d}));
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
const readLocal = (key, fallback) => { try { const v = JSON.parse(localStorage.getItem(key)); return v ?? fallback; } catch { return fallback; } };
const writeLocal = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 저장 공간 없음 */ } };

function printHtml(title, body) {
  const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
    @page{size:A4;margin:14mm} body{font-family:Pretendard,"Malgun Gothic","Apple SD Gothic Neo",sans-serif;color:#1b2530;font-size:10.5pt;line-height:1.5}
    h1{font-size:17pt;margin:0 0 4px} h2{font-size:12.5pt;margin:18px 0 6px;border-bottom:1px solid #ccd5df;padding-bottom:3px}
    .meta,.note{color:#5b6b7b;font-size:9pt} table{width:100%;border-collapse:collapse;font-size:9pt;margin:6px 0}
    th,td{border:1px solid #d5dde6;padding:4px 6px;text-align:left;vertical-align:top} th{background:#eef3f8}
    .kpis{display:flex;gap:8px;margin:8px 0} .kpis div{flex:1;border:1px solid #d5dde6;border-radius:6px;padding:6px 8px} .kpis b{display:block;font-size:14pt}
    .memo{white-space:pre-wrap;border:1px solid #d5dde6;border-radius:6px;padding:8px;min-height:60px}
  </style></head><body>${body}</body></html>`;
  const frame = document.createElement('iframe');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
  document.body.appendChild(frame);
  frame.srcdoc = html;
  frame.onload = () => {
    try { frame.contentWindow.focus(); frame.contentWindow.print(); } catch { /* 인쇄 불가 환경 */ }
    setTimeout(() => frame.remove(), 60000);
  };
}
const htmlTable = (cols, rows) => `<table><thead><tr>${cols.map(c => `<th>${esc(c.label)}</th>`).join('')}</tr></thead><tbody>${rows.length ? rows.map(r => `<tr>${cols.map(c => `<td>${esc(typeof c.value === 'function' ? c.value(r) : r[c.key])}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${cols.length}">해당 없음</td></tr>`}</tbody></table>`;

function ApiNotice({path, children}) {
  return <div className="mvp-api-notice"><b>백엔드 API 추가 후 표시됩니다</b><p>{children} 필요한 API: <code>{path}</code> — 자세한 형식은 함께 드린 「백엔드 API 추가 요청서」를 참고하세요.</p></div>;
}

/* ======================================================================
   1. 시연 구간 바로가기
   ====================================================================== */
const DEMO_KEY = 'cg-demo-scenarios';
export function DemoScenarios({replay, canControl, busy, onSeek}) {
  const [items, setItems] = useState(() => readLocal(DEMO_KEY, []));
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const save = next => { setItems(next); writeLocal(DEMO_KEY, next); };
  const row = Number(replay?.row_num ?? replay?.rowNo);
  const add = e => {
    e.preventDefault();
    if (!Number.isFinite(row)) return;
    const label = name.trim() || `Row ${row.toLocaleString('ko-KR')}`;
    save([...items, {id: Date.now(), name: label, row}].sort((a, b) => a.row - b.row));
    setName(''); setAdding(false);
  };
  return <div className="mvp-demo">
    <div className="mvp-demo-head">
      <span><Bookmark size={14} aria-hidden="true"/> 시연 구간</span>
      {!adding && <button type="button" className="mvp-chip-btn" disabled={!Number.isFinite(row)} onClick={() => setAdding(true)}><Plus size={13} aria-hidden="true"/>현재 위치 저장</button>}
    </div>
    {adding && <form className="mvp-demo-add" onSubmit={add}>
      <input value={name} onChange={e => setName(e.target.value)} placeholder={`이름 (예: S4 불량 롤 장착) · Row ${Number.isFinite(row) ? row.toLocaleString('ko-KR') : '—'}`} autoFocus maxLength={40}/>
      <button type="submit" className="mvp-chip-btn primary">저장</button>
      <button type="button" className="mvp-chip-btn" onClick={() => { setAdding(false); setName(''); }}>취소</button>
    </form>}
    {items.length ? <ul className="mvp-demo-list">
      {items.map(it => <li key={it.id}>
        <button type="button" className="mvp-demo-go" disabled={!canControl || busy} onClick={() => onSeek(it.row)} title={`Row ${it.row}로 이동`}>
          <Play size={12} aria-hidden="true"/><b>{it.name}</b><small>Row {it.row.toLocaleString('ko-KR')}</small>
        </button>
        <button type="button" className="mvp-demo-del" aria-label={`${it.name} 삭제`} onClick={() => save(items.filter(x => x.id !== it.id))}><Trash2 size={13}/></button>
      </li>)}
    </ul> : !adding && <p className="mvp-demo-empty">경보가 나는 Row에서 '현재 위치 저장'을 누르면, 발표 때 버튼 한 번으로 그 지점으로 이동할 수 있습니다. (이 기기에 저장)</p>}
  </div>;
}

/* ======================================================================
   2. 롤·경보 생애 타임라인
   ====================================================================== */
export function LifecycleTimeline({alarm, actions, trend, labels}) {
  const events = useMemo(() => {
    const out = [];
    const coils = Number(alarm?.roll?.first_coils_since_install ?? alarm?.roll?.coils_since_install);
    if (alarm?.roll?.roll_id != null) out.push({kind: 'mount', label: `롤 ${alarm.roll.roll_id} 장착`, sub: Number.isFinite(coils) ? `첫 판정 시점 장착 후 ${coils}코일째` : '장착 시점 정보 없음'});
    if (alarm?.first?.sim_time) out.push({kind: 'judge', label: '첫 이상 판정', time: alarm.first.sim_time, sub: trend?.length ? `관측 ${trend.length}회` : ''});
    if (alarm?.created_at) out.push({kind: 'alarm', label: '경보 발생', time: alarm.created_at, sub: labels.DECISION_LABEL[alarm?.summary?.decision] || ''});
    const acts = (actions || []).slice().sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    for (const a of acts) {
      const m = minutesBetween(alarm?.created_at, a.created_at);
      out.push({kind: a.action_type, label: labels.ACTION_LABEL[a.action_type] || a.action_type, time: a.created_at, sub: [a.username, m != null ? `+${m < 60 ? `${m.toFixed(0)}분` : `${(m / 60).toFixed(1)}시간`}` : ''].filter(Boolean).join(' · '), note: a.reason || a.memo || ''});
    }
    out.push({kind: 'now', label: `현재: ${labels.STATUS_LABEL[alarm?.status] || alarm?.status || '—'}`, sub: alarm?.status === 'done' ? '종결' : '진행 중', current: true});
    return out;
  }, [alarm, actions, trend, labels]);
  return <section className="mvp-subpanel">
    <h3>롤 · 경보 생애 타임라인</h3>
    <ol className="mvp-lifecycle">
      {events.map((e, i) => <li key={i} className={`k-${e.kind}${e.current ? ' current' : ''}`}>
        <i aria-hidden="true"/>
        <b>{e.label}</b>
        {e.time && <time>{fmtTime(e.time)}{e.kind === 'judge' ? ' (가상)' : ''}</time>}
        {e.sub && <small>{e.sub}</small>}
        {e.note && <p>{e.note}</p>}
      </li>)}
    </ol>
  </section>;
}

/* ======================================================================
   3. 판정 방법 비교 (고정 상한값 · CUSUM · 제안 모델)
   ====================================================================== */
const METHOD_LABEL = {fixed: '고정 상한값 (현행)', cusum: 'CUSUM 관리도 (통계 기준선)', ewma: 'EWMA 관리도', model: 'Ridge + 로지스틱 (제안 모델)'};
export function MethodCompare({api, judgmentId, labels}) {
  const [state, setState] = useState({loading: true});
  useEffect(() => {
    if (judgmentId == null) { setState({missing: false, items: []}); return undefined; }
    const c = new AbortController();
    setState({loading: true});
    api(`/judgments/${judgmentId}/methods`, {signal: c.signal})
      .then(v => setState({items: Array.isArray(v?.items) ? v.items : []}))
      .catch(e => { if (e?.name !== 'AbortError') setState(isMissingApi(e) ? {missing: true} : {error: e.message}); });
    return () => c.abort();
  }, [api, judgmentId]);
  return <section className="mvp-subpanel">
    <h3>판정 방법 비교 <small className="mvp-muted">같은 코일 · 같은 스탠드</small></h3>
    {state.loading ? <p className="mvp-muted">비교 결과 조회 중…</p>
      : state.missing ? <ApiNotice path="GET /api/judgments/{id}/methods">같은 코일을 고정 상한값 · CUSUM · 제안 모델로 판정한 결과를 나란히 보여줍니다.</ApiNotice>
      : state.error ? <div className="mvp-error">{state.error}</div>
      : !state.items?.length ? <p className="mvp-muted">비교할 판정 결과가 없습니다.</p>
      : <div className="mvp-method-grid">{state.items.map(m => <article key={m.method} className={m.alarm ? 'alarm' : ''}>
          <small>{METHOD_LABEL[m.method] || m.method}</small>
          <b>{m.alarm ? '경보' : '경보 없음'}</b>
          <span>판정 {labels.DECISION_LABEL[m.decision] || m.decision || '—'} · 점수 {fmtNum(m.score)} / 기준 {fmtNum(m.threshold)}</span>
        </article>)}</div>}
  </section>;
}

/* ======================================================================
   4. 교체 승인·반려 이력
   ====================================================================== */
export function ApprovalHistory({api, labels, onOpenAlarm}) {
  const [state, setState] = useState({loading: true});
  const load = useCallback(signal => {
    setState(s => ({...s, loading: true}));
    api('/approvals/history?limit=100', {signal})
      .then(v => setState({items: Array.isArray(v?.items) ? v.items : []}))
      .catch(e => { if (e?.name !== 'AbortError') setState(isMissingApi(e) ? {missing: true} : {error: e.message}); });
  }, [api]);
  useEffect(() => { const c = new AbortController(); load(c.signal); return () => c.abort(); }, [load]);
  const cols = [
    {label: '결정 시각', value: r => fmtTime(r.decided_at)}, {label: '결과', value: r => (r.decision === 'approved' ? '승인' : r.decision === 'rejected' ? '반려' : r.decision || '')},
    {label: '경보', value: r => `#${r.alarm_id}`}, {label: '분야', value: r => labels.DOMAIN_LABEL[r.domain] || r.domain || ''},
    {label: '요청자', key: 'requested_by'}, {label: '요청 시각', value: r => fmtTime(r.requested_at)}, {label: '결정자', key: 'decided_by'}, {label: '사유', key: 'reason'},
  ];
  return <section className="mvp-panel">
    <div className="mvp-panel-head"><div><span className="mvp-eyebrow">APPROVAL HISTORY</span><h2>교체 승인 · 반려 이력</h2></div>
      {state.items?.length > 0 && <button type="button" className="mvp-report-dl" onClick={() => downloadCsv(`coldguard_approvals_${stamp()}.csv`, cols, state.items)}><FileSpreadsheet size={15} aria-hidden="true"/>CSV</button>}
    </div>
    {state.loading ? <p className="mvp-muted">이력 조회 중…</p>
      : state.missing ? <ApiNotice path="GET /api/approvals/history">반장이 승인·반려한 교체 요청 이력을 결과·결정자·사유와 함께 보여줍니다.</ApiNotice>
      : state.error ? <div className="mvp-error">{state.error}</div>
      : !state.items.length ? <p className="mvp-empty">아직 승인·반려 이력이 없습니다.</p>
      : <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr>{cols.map(c => <th key={c.label}>{c.label}</th>)}</tr></thead>
          <tbody>{state.items.map((r, i) => <tr key={r.action_id ?? i} className={onOpenAlarm && r.alarm_id != null ? 'mvp-click-row' : undefined} onClick={onOpenAlarm && r.alarm_id != null ? () => onOpenAlarm({alarm_id: r.alarm_id, domain: r.domain, status: r.alarm_status}) : undefined} title={onOpenAlarm && r.alarm_id != null ? '경보 상세 열기' : undefined}>{cols.map(c => <td key={c.label}>{c.label === '결과' ? <span className={`mvp-pill ${r.decision === 'approved' ? 'ok' : 'warn'}`}>{c.value(r)}</span> : (typeof c.value === 'function' ? c.value(r) : r[c.key]) || '—'}</td>)}</tr>)}</tbody></table></div>}
  </section>;
}

/* ======================================================================
   5. 근무 교대 인수인계
   ====================================================================== */
const SHIFT_OPTIONS = [8, 12, 24];
export function HandoverPanel({api, user, labels, onOpenAlarm}) {
  const [hours, setHours] = useState(8);
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const memoKey = `cg-handover-memo:${user?.username || 'default'}`;
  const [memo, setMemo] = useState(() => readLocal(memoKey, ''));
  const ctrl = useRef(null);
  useEffect(() => { writeLocal(memoKey, memo); }, [memoKey, memo]);
  useEffect(() => () => ctrl.current?.abort(), []);

  const load = useCallback(async () => {
    ctrl.current?.abort();
    const c = new AbortController(); ctrl.current = c;
    setBusy(true); setError(''); setProgress('경보 목록 조회');
    try {
      const since = Date.now() - hours * 3600000;
      const alarms = []; let before = null;
      for (let page = 0; page < 3; page += 1) {
        const q = new URLSearchParams({limit: '100'});
        if (before != null) q.set('before', String(before));
        const v = await api(`/alarms?${q.toString()}`, {signal: c.signal});
        const rows = Array.isArray(v?.items) ? v.items : Array.isArray(v?.alarms) ? v.alarms : [];
        alarms.push(...rows);
        before = v?.next_before ?? null;
        const oldest = rows[rows.length - 1];
        if (!rows.length || before == null || (oldest?.created_at && Date.parse(oldest.created_at) < since && rows.every(r => r.status === 'done'))) break;
      }
      // 미결 경보 + 이번 근무 중 생성된 경보 + 최근 경보(최대 150건)의 조치 이력을 확인
      const targets = alarms.filter((a, i) => a.status !== 'done' || Date.parse(a.created_at) >= since || i < 150).slice(0, 200);
      const details = await mapLimit(targets, 4, a => api(`/alarms/${a.alarm_id}`, {signal: c.signal}), d => setProgress(`조치 이력 조회 ${d}/${targets.length}`), c.signal);
      const actions = [];
      targets.forEach((a, i) => (details[i]?.actions || []).forEach(x => { if (Date.parse(x.created_at) >= since) actions.push({...x, alarm: a}); }));
      actions.sort((x, y) => Date.parse(y.created_at) - Date.parse(x.created_at));
      const pending = alarms.filter(a => a.status !== 'done')
        .sort((x, y) => ['open', 'acknowledged', 'in_progress'].indexOf(x.status) - ['open', 'acknowledged', 'in_progress'].indexOf(y.status) || (Number(y.summary?.score) || 0) - (Number(x.summary?.score) || 0));
      const created = alarms.filter(a => Date.parse(a.created_at) >= since);
      setData({since, pending, created, actions, loadedAt: new Date()});
    } catch (e) { if (e?.name !== 'AbortError') setError(e.message); }
    finally { if (ctrl.current === c) { setBusy(false); setProgress(''); } }
  }, [api, hours]);

  const target = a => (a.roll?.roll_id != null ? `롤 ${a.roll.roll_id}` : standKey(a.stand) ? `S${standKey(a.stand)}` : (a.group_key || '—'));
  const pendingCols = [
    {label: '경보', value: a => `#${a.alarm_id}`}, {label: '분야', value: a => labels.DOMAIN_LABEL[a.domain] || a.domain || ''}, {label: '대상', value: target},
    {label: '상태', value: a => labels.STATUS_LABEL[a.status] || a.status}, {label: '판정', value: a => labels.DECISION_LABEL[a.summary?.decision] || a.summary?.decision || ''},
    {label: '점수', value: a => fmtNum(a.summary?.score)}, {label: '발생', value: a => fmtTime(a.created_at)},
  ];
  const actionCols = [
    {label: '시각', value: x => fmtTime(x.created_at)}, {label: '경보', value: x => `#${x.alarm.alarm_id}`}, {label: '분야', value: x => labels.DOMAIN_LABEL[x.alarm.domain] || x.alarm.domain || ''},
    {label: '대상', value: x => target(x.alarm)}, {label: '조치', value: x => labels.ACTION_LABEL[x.action_type] || x.action_type}, {label: '작업자', value: x => x.username || ''}, {label: '메모·사유', value: x => x.reason || x.memo || ''},
  ];
  const counts = data ? {
    open: data.pending.filter(a => a.status === 'open').length, ack: data.pending.filter(a => a.status === 'acknowledged').length, prog: data.pending.filter(a => a.status === 'in_progress').length,
    replace: data.actions.filter(x => x.action_type === 'replace_request').length,
  } : null;
  const print = () => {
    if (!data) return;
    printHtml('근무 인수인계', `<h1>근무 인수인계 요약</h1>
      <div class="meta">${esc(new Date(data.since).toLocaleString('ko-KR'))} ~ ${esc(data.loadedAt.toLocaleString('ko-KR'))} (${hours}시간) · 작성 ${esc(user?.username || '')}</div>
      <div class="kpis"><div>미결 경보<b>${data.pending.length}</b></div><div>미확인<b>${counts.open}</b></div><div>조치 중<b>${counts.prog}</b></div><div>근무 중 신규 경보<b>${data.created.length}</b></div><div>근무 중 조치<b>${data.actions.length}</b></div></div>
      <h2>인계 메모</h2><div class="memo">${esc(memo) || '—'}</div>
      <h2>미결 경보 (${data.pending.length}건)</h2>${htmlTable(pendingCols, data.pending)}
      <h2>근무 중 조치 (${data.actions.length}건)</h2>${htmlTable(actionCols, data.actions)}
      <p class="note">인계자 서명: ____________ &nbsp; 인수자 서명: ____________</p>`);
  };

  return <section className="mvp-panel mvp-handover">
    <div className="mvp-panel-head"><div><span className="mvp-eyebrow">SHIFT HANDOVER</span><h2>근무 교대 인수인계</h2></div>
      {data && <div className="mvp-report-head-actions">
        <button type="button" className="mvp-report-dl" onClick={() => downloadCsv(`coldguard_handover_pending_${stamp()}.csv`, pendingCols, data.pending)}><FileSpreadsheet size={15} aria-hidden="true"/>미결 CSV</button>
        <button type="button" className="mvp-report-dl" onClick={() => downloadCsv(`coldguard_handover_actions_${stamp()}.csv`, actionCols, data.actions)}><FileSpreadsheet size={15} aria-hidden="true"/>조치 CSV</button>
        <button type="button" className="mvp-report-dl" onClick={print}><Printer size={15} aria-hidden="true"/>인쇄 · PDF</button>
      </div>}
    </div>
    <form className="mvp-report-filters" onSubmit={e => { e.preventDefault(); if (!busy) load(); }}>
      <label>근무 시간<select value={hours} onChange={e => setHours(Number(e.target.value))} disabled={busy}>{SHIFT_OPTIONS.map(h => <option key={h} value={h}>최근 {h}시간</option>)}</select></label>
      <button type="submit" className="mvp-report-load" disabled={busy}><RefreshCw size={15} aria-hidden="true"/>{data ? '다시 정리하기' : '인수인계 정리하기'}</button>
      {busy && <span className="mvp-muted">{progress}</span>}
    </form>
    {error && <div className="mvp-error">{error}</div>}
    {data && <>
      <div className="mvp-report-kpis">
        <div><small>미결 경보</small><b>{data.pending.length}</b><span>미확인 {counts.open} · 확인 {counts.ack} · 조치 중 {counts.prog}</span></div>
        <div><small>근무 중 신규 경보</small><b>{data.created.length}</b></div>
        <div><small>근무 중 조치</small><b>{data.actions.length}</b></div>
        <div><small>교체 요청</small><b>{counts.replace}</b></div>
        <div><small>기준</small><b>{hours}시간</b><span>{fmtTime(data.since)} 이후</span></div>
      </div>
      <div className="mvp-handover-grid">
        <div>
          <h3>미결 경보 <small className="mvp-muted">다음 근무자가 이어서 처리</small></h3>
          {data.pending.length ? <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr>{pendingCols.map(c => <th key={c.label}>{c.label}</th>)}</tr></thead>
            <tbody>{data.pending.slice(0, 30).map(a => <tr key={a.alarm_id} className="mvp-click-row" onClick={() => onOpenAlarm?.(a)}>{pendingCols.map(c => <td key={c.label}>{c.value(a)}</td>)}</tr>)}</tbody></table></div>
            : <p className="mvp-empty">미결 경보가 없습니다.</p>}
        </div>
        <div>
          <h3>인계 메모 <small className="mvp-muted">이 기기에 자동 저장 · 인쇄에 포함</small></h3>
          <textarea className="mvp-handover-memo" value={memo} onChange={e => setMemo(e.target.value)} placeholder="예) S4 작업롤 교체 요청 승인 대기 중, 롤숍 연락 완료. 베어링 경보 #1234는 점검 결과 정상 처리." rows={8}/>
        </div>
      </div>
      <h3>근무 중 조치 ({data.actions.length}건)</h3>
      {data.actions.length ? <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr>{actionCols.map(c => <th key={c.label}>{c.label}</th>)}</tr></thead>
        <tbody>{data.actions.slice(0, 50).map((x, i) => <tr key={x.action_id ?? i}>{actionCols.map(c => <td key={c.label}>{c.value(x) || '—'}</td>)}</tr>)}</tbody></table></div>
        : <p className="mvp-empty">이 시간 동안 저장된 조치가 없습니다.</p>}
    </>}
    {!data && !busy && <div className="mvp-report-empty"><b>근무 시간을 고르고 '인수인계 정리하기'를 누르세요.</b><p>미결 경보, 근무 중 신규 경보와 조치를 한 장으로 정리합니다. 인계 메모를 적어 인쇄하거나 PDF로 저장할 수 있습니다.</p></div>}
  </section>;
}

/* ======================================================================
   6. 알림 설정 (경보음 · 모바일 푸시)
   ====================================================================== */
export function SettingsPanel({sound, user, api, mustChangePassword, onPasswordChanged}) {
  return <div className="mvp-settings">
    {api && <MyPasswordForm api={api} user={user} mustChange={mustChangePassword} onChanged={onPasswordChanged}/>}
    <section className="mvp-panel">
      <div className="mvp-panel-head"><div><span className="mvp-eyebrow">ALARM SOUND</span><h2>경보음</h2></div></div>
      <div className="mvp-settings-rows">
        <label className="mvp-checkbox-label"><input type="checkbox" checked={sound.enabled} onChange={e => sound.setEnabled(e.target.checked)}/><span>새 불량 경보가 들어오면 경보음 울리기</span></label>
        <label className="mvp-settings-range">음량 <input type="range" min="0" max="100" step="5" value={sound.volume} disabled={!sound.enabled} onChange={e => sound.setVolume(Number(e.target.value))}/><b>{sound.volume}%</b></label>
        <div><button type="button" className="mvp-report-dl" disabled={!sound.enabled} onClick={sound.preview}><Volume2 size={15} aria-hidden="true"/>{sound.previewing ? '미리 듣기 멈춤' : '미리 듣기 (5초)'}</button></div>
        <p className="mvp-muted">설정은 계정별로 이 기기에 저장됩니다. 브라우저가 자동 재생을 막으면 화면을 한 번 클릭해야 소리가 납니다.</p>
      </div>
    </section>
    <div className="mvp-push-legacy"><PushSettings user={user}/></div>
  </div>;
}

// 내 비밀번호 변경 (POST /api/auth/password). 임시 비밀번호로 로그인하면 이 탭으로 오고, 바꿀 때까지 안내가 뜬다
function MyPasswordForm({api, user, mustChange, onChanged}) {
  const empty = {current: '', next: '', confirm: ''};
  const [f, setF] = useState(empty);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const problem = f.next.length < 8 ? '새 비밀번호는 8자 이상 입력하세요'
    : !/[A-Za-z]/.test(f.next) || !/[0-9]/.test(f.next) ? '영문과 숫자를 함께 넣어 주세요'
    : f.next === f.current ? '지금 비밀번호와 다르게 정하세요'
    : f.next !== f.confirm ? '새 비밀번호 확인이 일치하지 않습니다' : '';
  const submit = async e => {
    e.preventDefault();
    if (problem || !f.current || busy) return;
    setBusy(true); setMsg(null);
    try {
      await api('/auth/password', {method: 'POST', body: JSON.stringify({current_password: f.current, new_password: f.next})});
      setF(empty); setMsg({ok: true, text: '비밀번호를 변경했습니다. 지금 로그인은 그대로 유지됩니다.'});
      onChanged?.();
    } catch (err) {
      setMsg({ok: false, text: `비밀번호 변경 실패: ${err.message}`});
    } finally { setBusy(false); }
  };
  return <section className="mvp-panel" id="my-password">
    <div className="mvp-panel-head"><div><span className="mvp-eyebrow">MY ACCOUNT</span><h2>내 비밀번호 변경</h2></div></div>
    {mustChange && <div className="mvp-error" role="alert">임시 비밀번호로 로그인했습니다. 계속 쓰려면 지금 새 비밀번호로 바꿔 주세요.</div>}
    {msg && <div className={msg.ok ? 'mvp-toast' : 'mvp-error'} role="status">{msg.text}</div>}
    <form className="mvp-accounts-pw" onSubmit={submit}>
      <b>{user?.username || ''} 계정</b>
      <input type="text" name="username" autoComplete="username" value={user?.username || ''} readOnly hidden/>
      <label>지금 비밀번호<input type="password" value={f.current} onChange={e => setF(o => ({...o, current: e.target.value}))} maxLength={200} required autoComplete="current-password" autoFocus={Boolean(mustChange)}/></label>
      <label>새 비밀번호<input type="password" value={f.next} onChange={e => setF(o => ({...o, next: e.target.value}))} minLength={8} maxLength={200} required autoComplete="new-password" placeholder="영문+숫자 8자 이상"/></label>
      <label>새 비밀번호 확인<input type="password" value={f.confirm} onChange={e => setF(o => ({...o, confirm: e.target.value}))} minLength={8} maxLength={200} required autoComplete="new-password"/></label>
      {f.next && problem && <small className="mvp-muted" role="status">{problem}</small>}
      <div className="mvp-accounts-actions"><button type="submit" className="mvp-chip-btn primary" disabled={busy || Boolean(problem) || !f.current}>{busy ? '변경 중…' : '비밀번호 변경'}</button></div>
    </form>
  </section>;
}

/* ======================================================================
   7. 계정 관리 (시스템 관리자)
   ====================================================================== */
// 담당 분야 체크: '전 분야'(all)를 고르면 개별 분야는 잠근다
function DomainChecks({labels, value, onToggle}) {
  const all = value.includes('all');
  return <div className="mvp-domain-checks">
    <label className="mvp-checkbox-label"><input type="checkbox" checked={all} onChange={() => onToggle('all')}/><span>전 분야</span></label>
    {DOMAIN_ORDER.map(d => <label key={d} className="mvp-checkbox-label"><input type="checkbox" disabled={all} checked={all || value.includes(d)} onChange={() => onToggle(d)}/><span>{labels.DOMAIN_LABEL[d]}</span></label>)}
  </div>;
}

export function AccountsPanel({api, labels, roleLabels}) {
  const [state, setState] = useState({loading: true});
  const [edits, setEdits] = useState({});
  const [message, setMessage] = useState(null);
  const [form, setForm] = useState({username: '', role: 'operator', domains: [], password: ''});
  // 비밀번호 직접 변경: 한 번에 한 계정만 펼친다
  const [pwTarget, setPwTarget] = useState(null);
  const [pwForm, setPwForm] = useState({next: '', confirm: '', mustChange: false});
  const load = useCallback(signal => {
    setState(s => ({...s, loading: true}));
    api('/users', {signal})
      .then(v => { setState({items: Array.isArray(v?.items) ? v.items : Array.isArray(v) ? v : []}); setEdits({}); })
      .catch(e => { if (e?.name !== 'AbortError') setState(isMissingApi(e) ? {missing: true} : {error: e.message}); });
  }, [api]);
  useEffect(() => { const c = new AbortController(); load(c.signal); return () => c.abort(); }, [load]);
  const edit = (u, patch) => setEdits(old => ({...old, [u.user_id]: {...(old[u.user_id] || {}), ...patch}}));
  const cur = u => ({...u, ...(edits[u.user_id] || {})});
  // 'all'(전 분야)은 다른 분야와 함께 고를 수 없다 (서버도 all 하나로 줄임)
  const toggleDomain = (list, d) => {
    if (d === 'all') return list.includes('all') ? [] : ['all'];
    const base = list.filter(x => x !== 'all');
    return base.includes(d) ? base.filter(x => x !== d) : [...base, d];
  };
  const run = async (fn, ok) => {
    setMessage(null);
    try { const r = await fn(); setMessage({ok: true, text: typeof ok === 'function' ? ok(r) : ok}); load(); return true; }
    catch (e) { setMessage({ok: false, text: e.message}); return false; }
  };
  const saveUser = u => {
    const c = cur(u);
    const name = String(c.username || '').trim();
    if (!/^[A-Za-z0-9_.-]{3,32}$/.test(name)) { setMessage({ok: false, text: '아이디는 영문·숫자·_ . - 3~32자로 입력하세요.'}); return; }
    const body = {role: c.role, domains: c.domains || [], active: c.active !== false};
    if (name !== u.username) body.username = name;
    const label = name !== u.username ? `${u.username} → ${name}` : u.username;
    return run(() => api(`/users/${u.user_id}`, {method: 'PATCH', body: JSON.stringify(body)}), `${label} 계정을 저장했습니다.`).then(ok => {
      // 이 브라우저가 '아이디 저장'으로 옛 아이디를 기억하고 있으면 새 아이디로 바꿔 둔다 (로그인 화면 입력칸)
      if (ok && body.username) {
        try { if (localStorage.getItem('coldguard-remember-username') === u.username) localStorage.setItem('coldguard-remember-username', body.username); } catch {}
      }
      return ok;
    });
  };
  const resetPw = u => run(() => api(`/users/${u.user_id}/reset-password`, {method: 'POST'}), r => (r?.temp_password ? `${u.username} 임시 비밀번호: ${r.temp_password} (한 번만 표시됩니다)` : `${u.username} 비밀번호를 초기화했습니다.`));
  const openPw = u => { setPwTarget(t => (t === u.user_id ? null : u.user_id)); setPwForm({next: '', confirm: '', mustChange: false}); setMessage(null); };
  const pwProblem = pwForm.next.length < 8 ? '8자 이상 입력하세요'
    : !/[A-Za-z]/.test(pwForm.next) || !/\d/.test(pwForm.next) ? '영문과 숫자를 함께 쓰세요'
    : pwForm.next.trim() !== pwForm.next ? '앞뒤 공백은 쓸 수 없습니다'
    : pwForm.next !== pwForm.confirm ? '두 비밀번호가 다릅니다' : '';
  const savePw = async (e, u) => {
    e.preventDefault();
    if (pwProblem) { setMessage({ok: false, text: `비밀번호: ${pwProblem}`}); return; }
    const done = await run(() => api(`/users/${u.user_id}/password`, {method: 'POST', body: JSON.stringify({new_password: pwForm.next, must_change: pwForm.mustChange})}),
      `${u.username} 비밀번호를 변경했습니다.${pwForm.mustChange ? ' 다음 로그인 때 본인이 다시 바꾸게 됩니다.' : ''}`);
    if (done) { setPwTarget(null); setPwForm({next: '', confirm: '', mustChange: false}); }
  };
  const create = e => { e.preventDefault(); run(() => api('/users', {method: 'POST', body: JSON.stringify(form)}), `${form.username} 계정을 만들었습니다.`).then(ok => { if (ok) setForm({username: '', role: 'operator', domains: [], password: ''}); }); };
  return <section className="mvp-panel mvp-accounts">
    <div className="mvp-panel-head"><div><span className="mvp-eyebrow">ACCOUNT MANAGEMENT</span><h2>계정 관리</h2></div>{state.items && <span className="mvp-muted">{state.items.length}개 계정</span>}</div>
    {message && <div className={`mvp-toast ${message.ok ? '' : 'error'}`} role={message.ok ? 'status' : 'alert'}><span>{message.text}</span></div>}
    {state.loading ? <p className="mvp-muted">계정 목록 조회 중…</p>
      : state.missing ? <ApiNotice path="GET/POST /api/users, PATCH /api/users/{id}, POST /api/users/{id}/password, POST /api/users/{id}/reset-password">계정 목록, 아이디·역할·담당 분야 변경, 사용 중지, 비밀번호 변경·초기화, 새 계정 추가를 이 화면에서 할 수 있습니다.</ApiNotice>
      : state.error ? <div className="mvp-error">{state.error}</div>
      : <>
        <div className="mvp-table-wrap"><table className="mvp-table mvp-accounts-table"><thead><tr><th>아이디</th><th>역할</th><th>담당 분야</th><th>사용</th><th>최근 로그인</th><th>관리</th></tr></thead>
          <tbody>{state.items.map(u => { const c = cur(u); const dirty = Boolean(edits[u.user_id]); return <React.Fragment key={u.user_id}><tr>
            <td><input className="mvp-accounts-name" value={c.username} onChange={e => edit(u, {username: e.target.value.trim()})} aria-label={`${u.username} 아이디`} maxLength={32} spellCheck={false} autoComplete="off"/>{c.username !== u.username && <small className="mvp-muted">기존: {u.username}</small>}</td>
            <td><select value={c.role} onChange={e => edit(u, {role: e.target.value})}>{ROLE_OPTIONS.map(r => <option key={r} value={r}>{roleLabels[r] || r}</option>)}</select></td>
            <td><DomainChecks labels={labels} value={c.domains || []} onToggle={d => edit(u, {domains: toggleDomain(c.domains || [], d)})}/></td>
            <td><label className="mvp-checkbox-label"><input type="checkbox" checked={c.active !== false} onChange={e => edit(u, {active: e.target.checked})}/><span>{c.active !== false ? '사용' : '중지'}</span></label></td>
            <td>{fmtTime(u.last_login)}</td>
            <td><div className="mvp-accounts-actions">
              <button type="button" className="mvp-chip-btn primary" disabled={!dirty} onClick={() => saveUser(u)}>저장</button>
              {dirty && <button type="button" className="mvp-chip-btn" onClick={() => setEdits(old => { const n = {...old}; delete n[u.user_id]; return n; })}>취소</button>}
              <button type="button" className="mvp-chip-btn" aria-expanded={pwTarget === u.user_id} onClick={() => openPw(u)}>비밀번호 변경</button>
              <button type="button" className="mvp-chip-btn" onClick={() => resetPw(u)} title="임시 비밀번호를 만들고 다음 로그인 때 바꾸게 합니다">임시 비밀번호</button>
            </div></td>
          </tr>
          {pwTarget === u.user_id && <tr className="mvp-accounts-pw-row"><td colSpan={6}>
            <form className="mvp-accounts-pw" onSubmit={e => savePw(e, u)}>
              <b>{u.username} 비밀번호 변경</b>
              <label>새 비밀번호<input type="password" value={pwForm.next} onChange={e => setPwForm(f => ({...f, next: e.target.value}))} minLength={8} maxLength={200} required autoComplete="new-password" placeholder="영문+숫자 8자 이상" autoFocus/></label>
              <label>새 비밀번호 확인<input type="password" value={pwForm.confirm} onChange={e => setPwForm(f => ({...f, confirm: e.target.value}))} minLength={8} maxLength={200} required autoComplete="new-password"/></label>
              <label className="mvp-checkbox-label"><input type="checkbox" checked={pwForm.mustChange} onChange={e => setPwForm(f => ({...f, mustChange: e.target.checked}))}/><span>다음 로그인 때 본인이 다시 바꾸게 하기</span></label>
              {pwForm.next && pwProblem && <small className="mvp-muted" role="status">{pwProblem}</small>}
              <div className="mvp-accounts-actions">
                <button type="submit" className="mvp-chip-btn primary" disabled={Boolean(pwProblem)}>변경 저장</button>
                <button type="button" className="mvp-chip-btn" onClick={() => setPwTarget(null)}>닫기</button>
              </div>
            </form>
          </td></tr>}
          </React.Fragment>; })}</tbody></table></div>
        <form className="mvp-accounts-new" onSubmit={create}>
          <h3><UserPlus size={16} aria-hidden="true"/> 새 계정</h3>
          <label>아이디<input value={form.username} onChange={e => setForm({...form, username: e.target.value.trim()})} required pattern="[A-Za-z0-9_.-]{3,32}" placeholder="예: workroll02"/></label>
          <label>역할<select value={form.role} onChange={e => setForm({...form, role: e.target.value})}>{ROLE_OPTIONS.map(r => <option key={r} value={r}>{roleLabels[r] || r}</option>)}</select></label>
          <DomainChecks labels={labels} value={form.domains} onToggle={d => setForm({...form, domains: toggleDomain(form.domains, d)})}/>
          <label>초기 비밀번호<input type="password" value={form.password} onChange={e => setForm({...form, password: e.target.value})} required minLength={8} autoComplete="new-password"/></label>
          <button type="submit" className="mvp-report-load">계정 만들기</button>
        </form>
      </>}
  </section>;
}

/* ======================================================================
   8. 모델 관리 (MLOps: 모델 버전 승인 · 되돌리기)
   - 조회: 시스템 관리자·공장 관리자 (GET /api/models)
   - 승인·되돌리기: 시스템 관리자만 (POST /api/models/{tag}/activate, POST /api/models/rollback)
   - 실제 전환은 DB 함수(db/13_model_switch.sql)가 한 트랜잭션으로 한다: 관리자 확인·게이트·승인 기록·실행 전환
   ====================================================================== */
const MODEL_STATUS = {active: ['운영 중', 'ok'], candidate: ['승인 대기', 'warn'], retired: ['이전 모델', ''], rejected: ['게이트 탈락', 'bad'], mixed: ['분야별 상이', 'warn']};
const fmtPct = v => (v == null || !Number.isFinite(Number(v)) ? '—' : `${(Number(v) * 100).toFixed(1)}%`);
const engineLabel = e => (e === 'worker' ? '판정기 (B안)' : '미리 적재 (A안)');
const gateOf = x => (x?.gate_passed === false ? 'bad' : x?.gate_passed ? 'ok' : 'none');

// 분야 1칸: 게이트 통과 표시 + 재현율(크게) + 정상 1000건당 오경보(작게)
function DomainMetric({x, label, big}) {
  const g = gateOf(x);
  return <div className={`cg-model-metric ${g}${big ? ' big' : ''}`} title={g === 'ok' ? '성능 게이트 통과' : g === 'bad' ? '성능 게이트 탈락' : '게이트 기록 없음'}>
    {label && <span className="cg-model-metric-head">{g === 'ok' ? <Check size={12} aria-hidden="true"/> : g === 'bad' ? <X size={12} aria-hidden="true"/> : null}{label}</span>}
    <b>{fmtPct(x?.metrics?.recall)}</b>
    <small>오경보 {fmtNum(x?.metrics?.false_alarm_per_1000_normal, 2)}</small>
  </div>;
}

export function ModelsPanel({api, labels, canSwitch}) {
  const [state, setState] = useState({loading: true});
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);
  const load = useCallback(signal => {
    setState(s => ({...s, loading: true}));
    api('/models', {signal})
      .then(v => setState({data: v}))
      .catch(e => { if (e?.name !== 'AbortError') setState(isMissingApi(e) ? {missing: true} : {error: e.message}); });
  }, [api]);
  useEffect(() => { const c = new AbortController(); load(c.signal); return () => c.abort(); }, [load]);

  const run = async (kind, tag) => {
    const text = kind === 'activate'
      ? `모델 버전 ${tag}을(를) 운영에 반영할까요?\n4개 분야(작업롤·베어링·전기·압하) 모델이 함께 바뀌고, 경보는 새 모델 기준으로 다시 만들어집니다.`
      : '운영 모델을 직전 버전으로 되돌릴까요?\n4개 분야 모두 이전 운영 모델로 바뀝니다.';
    if (!window.confirm(text)) return;
    setBusy(kind === 'activate' ? tag : 'rollback'); setMsg(null);
    try {
      const r = await api(kind === 'activate' ? `/models/${encodeURIComponent(tag)}/activate` : '/models/rollback', {method: 'POST'});
      setMsg({ok: true, text: kind === 'activate' ? `모델 ${r.tag || tag}을(를) 운영에 반영했습니다.` : `직전 모델 ${r.tag || ''}(으)로 되돌렸습니다.`});
      load();
    } catch (e) {
      setMsg({ok: false, text: `${kind === 'activate' ? '모델 승인' : '되돌리기'} 실패: ${e.message}`});
    } finally { setBusy(''); }
  };

  const d = state.data;
  const versions = Array.isArray(d?.versions) ? d.versions : [];
  const active = versions.find(v => v.status === 'active') || null;
  const lastApproved = v => (v.domains || []).map(x => x.approved_at).filter(Boolean).sort().pop() || '';
  const previous = versions.filter(v => v.status === 'retired').sort((a, b) => lastApproved(b).localeCompare(lastApproved(a)))[0] || null;
  const pending = versions.filter(v => v.status === 'candidate' && v.can_activate);
  const domainLabel = k => labels?.DOMAIN_LABEL?.[k] || k;
  const byDomain = v => Object.fromEntries((v?.domains || []).map(x => [x.domain, x]));
  const latestDrift = Array.isArray(d?.drift) ? d.drift[0] : null;
  const jobs = Array.isArray(d?.jobs) ? d.jobs.slice(0, 8) : [];
  const activeAppr = active?.domains?.find(x => x.approved_by);

  return <section className="mvp-panel cg-model">
    <div className="mvp-panel-head cg-model-head">
      <div><span className="mvp-eyebrow">MODEL OPS</span><h2>모델 버전 승인 · 되돌리기</h2>
        <p className="mvp-muted">재학습(Airflow·MLflow)으로 만든 모델이 성능 게이트를 통과하면 승인 대기로 올라옵니다. {canSwitch ? '시스템 관리자가 승인하면 4개 분야가 한꺼번에 운영에 반영되고, 승인·되돌리기 기록은 DB에 남습니다.' : '공장 관리자는 조회만 할 수 있습니다.'}</p></div>
      <button type="button" className="cg-btn sm" disabled={state.loading} onClick={() => load()}><RefreshCw size={14} aria-hidden="true"/>{state.loading ? '조회 중…' : '새로고침'}</button>
    </div>
    {msg && <div className={msg.ok ? 'mvp-toast' : 'mvp-error'} role="status">{msg.text}</div>}
    {state.loading && !d ? <p className="mvp-muted">모델 정보 조회 중…</p>
      : state.missing ? <ApiNotice path="GET /api/models">모델 버전·게이트 결과·운영 모델을 보여줍니다.</ApiNotice>
      : state.error ? <div className="mvp-error">{state.error}</div>
      : <>
        {d?.note && <div className="mvp-error">{d.note}</div>}
        <div className="cg-model-top">
          {/* 운영 중 모델 */}
          <article className="cg-model-hero">
            <div className="cg-model-hero-head">
              <div>
                <span className="cg-model-label"><span className="cg-model-dot" aria-hidden="true"/>운영 중 모델</span>
                <strong className="cg-model-tag">{active?.tag || '없음'}</strong>
                <span className="cg-model-sub">{active ? `${engineLabel(active.engine)} · 판정 모드 ${d?.judge_mode || '—'}` : '운영 중인 모델 버전이 없습니다'}{activeAppr ? ` · ${activeAppr.approved_by} 승인 ${fmtTime(activeAppr.approved_at)}` : ''}</span>
              </div>
              {canSwitch && <button type="button" className="cg-btn sm danger" disabled={Boolean(busy) || !active || !previous} onClick={() => run('rollback')} title={previous ? `직전 운영 모델 ${previous.tag}(으)로` : '되돌릴 이전 모델이 없습니다'}>
                <RotateCcw size={14} aria-hidden="true"/>{busy === 'rollback' ? '되돌리는 중…' : previous ? `직전 모델(${previous.tag})로 되돌리기` : '되돌리기'}</button>}
            </div>
            {active && <div className="cg-model-metrics">{DOMAIN_ORDER.map(k => <DomainMetric key={k} x={byDomain(active)[k]} label={domainLabel(k)} big/>)}</div>}
          </article>
          {/* 요약 */}
          <div className="cg-model-side">
            <div className="cg-model-stat"><span>승인 대기</span><b className={pending.length ? 'warn' : ''}>{pending.length}</b><small>{pending.length ? pending.map(v => v.tag).join(', ') : '게이트 통과 후보 없음'}</small></div>
            <div className="cg-model-stat"><span>등록된 버전</span><b>{versions.length}</b><small>{previous ? `직전 운영 ${previous.tag}` : '이전 운영 모델 없음'}</small></div>
            <div className="cg-model-stat"><span>입력 드리프트</span>
              {latestDrift ? <><b className={latestDrift.flagged ? 'warn' : ''}>{latestDrift.flagged}<em>/{latestDrift.total}</em></b><small>PSI 최대 {fmtNum(latestDrift.max_psi, 3)} · {fmtTime(latestDrift.checked_at)}</small></>
                : <><b className="muted">미점검</b><small>운영 모델 기준 점검 기록 없음</small></>}</div>
          </div>
        </div>

        <h3 className="cg-model-h3">버전 이력 <small>재현율 · 정상 1000건당 오경보, 분야별 성능 게이트</small></h3>
        {!versions.length ? <p className="mvp-empty">등록된 모델 버전이 없습니다.</p>
          : <div className="mvp-table-wrap"><table className="mvp-table cg-model-table"><thead><tr><th>버전</th><th>상태</th>{DOMAIN_ORDER.map(k => <th key={k}>{domainLabel(k)}</th>)}<th>승인</th><th aria-label="동작"/></tr></thead>
            <tbody>{versions.map(v => {
              const [stLabel, stCls] = MODEL_STATUS[v.status] || [v.status, ''];
              const appr = v.domains?.find(x => x.approved_by);
              const dm = byDomain(v);
              const hasMetrics = (v.domains || []).some(x => x.metrics && Object.keys(x.metrics).length);
              return <tr key={v.tag} className={v.status === 'active' ? 'is-active' : undefined}>
                <td><b className="cg-model-rowtag">{v.tag}</b><small className="mvp-muted">{engineLabel(v.engine)} · {fmtTime(v.created_at)}</small></td>
                <td><span className={`cg-model-pill ${stCls}`}>{stLabel}</span></td>
                {hasMetrics ? DOMAIN_ORDER.map(k => <td key={k}><DomainMetric x={dm[k]} label=""/></td>)
                  : <td colSpan={DOMAIN_ORDER.length} className="cg-model-nometrics">평가 지표 없음 · 초기 기준 모델(게이트 도입 전 등록)</td>}
                <td>{appr ? <><span>{appr.approved_by}</span><small className="mvp-muted">{fmtTime(appr.approved_at)}</small></> : <span className="mvp-muted">—</span>}</td>
                <td className="cg-model-act">{v.status === 'active' ? <span className="cg-model-live">운영 중</span>
                  : canSwitch && v.can_activate ? <button type="button" className={`cg-btn sm${v.status === 'candidate' ? ' primary' : ''}`} disabled={Boolean(busy)} onClick={() => run('activate', v.tag)}>{busy === v.tag ? '반영 중…' : v.status === 'retired' ? '다시 반영' : '승인 · 반영'}</button>
                  : null}</td>
              </tr>;
            })}</tbody></table></div>}
        {jobs.length > 0 && <>
          <h3 className="cg-model-h3">최근 재학습 기록</h3>
          <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>시작</th><th>분야</th><th>계기</th><th>상태</th><th>후보 버전</th><th>메모</th></tr></thead>
            <tbody>{jobs.map(j => <tr key={j.job_id}><td>{fmtTime(j.started_at)}</td><td>{domainLabel(j.domain)}</td><td>{j.trigger_type || '—'}</td><td>{j.status || '—'}</td><td>{j.candidate_tag ? `${j.candidate_tag} (${MODEL_STATUS[j.candidate_status]?.[0] || j.candidate_status || ''})` : '—'}</td><td>{j.note || '—'}</td></tr>)}</tbody></table></div>
        </>}
      </>}
  </section>;
}
