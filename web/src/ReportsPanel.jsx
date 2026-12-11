// 분석 리포트 탭 (산출물): 서버 집계 API(/api/reports/summary) 한 번으로 만드는 리포트 모음
//  01 핵심 요약 · 분야·스탠드별 요약 지표(직전 기간 대비 ▲▼)   02 경보·조치 이력
//  03 경보별 판정 점수 추세 + 추세선   04 하중-토크 산점도   05 오판 사유 분석
//  06 모델(규칙 버전)별 비교   07 롤 수명·교체 리포트
// 내려받기: 엑셀 한 파일(.xlsx, 시트별) · CSV · PNG(차트) · 인쇄/PDF. 결과는 탭을 옮겨도 유지되고, 조건은 링크로 공유한다.
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Download, FileSpreadsheet, Image as ImageIcon, Link2, Printer, RefreshCw, Sheet} from 'lucide-react';
import {buildXlsx} from './xlsx.js';

const DOMAIN_COLORS = {workroll:'#4c9dff', bearing:'#ffad33', electrical:'#b48cff', reduction:'#2ec9a0'};
const DOMAIN_ORDER = ['workroll','bearing','electrical','reduction'];
const STANDS = ['1','2','3','4','5'];
// 기간: 코일 1개 = 가상 2분 → 12시간 = 360코일
const PERIODS = [
  {key: 'shift', label: '최근 근무조 (12시간)', coils: 360},
  {key: 'day', label: '최근 24시간', coils: 720},
  {key: 'week', label: '최근 7일', coils: 5040},
  {key: 'all', label: '전체 재생 구간', coils: null},
  {key: 'custom', label: '직접 지정', coils: null},
];
const SIM_BASE_MS = Date.parse('2026-12-01T06:00:00+09:00');
const SIM_STEP_MS = 2 * 60 * 1000;
const RUL_WARN = 50;   // 남은 코일이 이 값 이하인 롤은 핵심 요약에서 따로 알린다

/* ---------------- 공통 유틸 ---------------- */
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
export const standKey = s => (s == null || s === '' ? null : String(s).replace(/^s/i, ''));
export const median = arr => {
  const a = arr.filter(v => v != null && Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
export const minutesBetween = (from, to) => {
  const a = Date.parse(from), b = Date.parse(to);
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? (b - a) / 60000 : null;
};
const round = (v, d = 2) => (v == null ? '' : Number(v.toFixed(d)));
const fmt = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : v.toLocaleString('ko-KR', {maximumFractionDigits: d}));
const pct = v => (v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(1)}%`);
export const stamp = () => {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
};

// 최소제곱 직선: y = slope·x + intercept, 결정계수 R², 피어슨 r
export function ols(points) {
  const pts = points.filter(p => Number.isFinite(p.x) && Number.isFinite(p.y));
  const n = pts.length;
  if (n < 2) return null;
  let sx = 0, sy = 0;
  for (const p of pts) { sx += p.x; sy += p.y; }
  const mx = sx / n, my = sy / n;
  let sxx = 0, sxy = 0, syy = 0;
  for (const p of pts) { const dx = p.x - mx, dy = p.y - my; sxx += dx * dx; sxy += dx * dy; syy += dy * dy; }
  if (sxx === 0) return null;
  const slope = sxy / sxx, intercept = my - slope * mx;
  const r = syy === 0 ? 0 : sxy / Math.sqrt(sxx * syy);
  return {n, slope, intercept, r, r2: r * r};
}

function niceTicks(min, max, count = 5) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  if (min === max) { min -= 1; max += 1; }
  const span = max - min, step0 = span / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const err = step0 / mag;
  const step = (err >= 7.5 ? 10 : err >= 3.5 ? 5 : err >= 1.5 ? 2 : 1) * mag;
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Number(v.toPrecision(12)));
  return ticks;
}
// 축 눈금: 큰 값은 '11만'·'500만'처럼 줄여 축 제목과 겹치지 않게 한다
const COMPACT = new Intl.NumberFormat('ko-KR', {notation: 'compact', maximumFractionDigits: 1});
const tickLabel = v => (Math.abs(v) >= 10000 ? COMPACT.format(v) : v.toLocaleString('ko-KR', {maximumFractionDigits: 3}));

export function toCsv(columns, rows) {
  const esc = v => {
    if (v == null) return '';
    const s = String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [columns.map(c => esc(c.label)).join(',')];
  for (const r of rows) lines.push(columns.map(c => esc(typeof c.value === 'function' ? c.value(r) : r[c.key])).join(','));
  return '﻿' + lines.join('\r\n'); // BOM: 엑셀에서 한글이 깨지지 않게
}
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
export const downloadCsv = (filename, columns, rows) => downloadBlob(new Blob([toCsv(columns, rows)], {type: 'text/csv;charset=utf-8'}), filename);

// 화면의 SVG를 흰 배경 · 어두운 글자로 바꿔 문자열로 (PNG · 인쇄용)
function exportSvgString(svgEl) {
  const clone = svgEl.cloneNode(true);
  const vb = (svgEl.getAttribute('viewBox') || '0 0 720 360').split(/\s+/).map(Number);
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('width', String(vb[2]));
  clone.setAttribute('height', String(vb[3]));
  clone.setAttribute('style', 'color:#1b2530;font-family:Pretendard,"Malgun Gothic","Apple SD Gothic Neo",sans-serif');
  const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  bg.setAttribute('x', String(vb[0])); bg.setAttribute('y', String(vb[1]));
  bg.setAttribute('width', String(vb[2])); bg.setAttribute('height', String(vb[3]));
  bg.setAttribute('fill', '#ffffff');
  clone.insertBefore(bg, clone.firstChild);
  return new XMLSerializer().serializeToString(clone);
}
async function downloadSvgAsPng(svgEl, filename, scale = 2) {
  if (!svgEl) return;
  const vb = (svgEl.getAttribute('viewBox') || '0 0 720 360').split(/\s+/).map(Number);
  const src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(exportSvgString(svgEl));
  const img = new Image();
  await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = src; });
  const canvas = document.createElement('canvas');
  canvas.width = vb[2] * scale; canvas.height = vb[3] * scale;
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  ctx.drawImage(img, 0, 0, vb[2], vb[3]);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  if (blob) downloadBlob(blob, filename);
}

export async function mapLimit(items, limit, fn, onEach, signal) {
  const out = new Array(items.length);
  let next = 0, done = 0;
  const worker = async () => {
    while (next < items.length) {
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
      const i = next++;
      try { out[i] = await fn(items[i], i); } catch (e) { if (e?.name === 'AbortError') throw e; out[i] = null; }
      done += 1; onEach?.(done);
    }
  };
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, worker));
  return out;
}

/* ---------------- 기간 · 링크 ---------------- */
export const rowToLocal = row => {
  const d = new Date(SIM_BASE_MS + SIM_STEP_MS * row + 9 * 3600 * 1000);   // KST 벽시계
  return d.toISOString().slice(0, 16);
};
export const localToRow = v => {
  const t = Date.parse(`${v}:00+09:00`);
  return Number.isFinite(t) ? Math.round((t - SIM_BASE_MS) / SIM_STEP_MS) : null;
};
const simLabel = row => (row == null ? '—' : rowToLocal(row).replace('T', ' '));

// 기간 키 → 행 범위 (null이면 서버 기본값: 재생 시작 ~ 현재 위치)
export function periodRange(period, replay, custom) {
  const upto = num(replay?.row_num), start = num(replay?.start_row);
  if (period === 'custom') {
    const lo = localToRow(custom.from), hi = localToRow(custom.to);
    return {from: lo, to: hi};
  }
  const p = PERIODS.find(x => x.key === period);
  if (!p?.coils || upto == null) return {from: null, to: null};
  return {from: Math.max(start ?? 0, upto - p.coils + 1), to: upto};
}

// 링크 공유: #st/reports?d=bearing&s=3&p=day(&f=..&t=..)
export function readReportQuery() {
  const h = window.location.hash || '';
  const i = h.indexOf('?');
  if (!h.startsWith('#st/reports') || i < 0) return null;
  const q = new URLSearchParams(h.slice(i + 1));
  const out = {domain: q.get('d') || 'all', stand: q.get('s') || 'all', period: q.get('p') || 'day'};
  if (out.period === 'custom') { out.from = num(q.get('f')); out.to = num(q.get('t')); }
  return out;
}
function writeReportQuery(params) {
  const q = new URLSearchParams({d: params.domain, s: params.stand, p: params.period});
  if (params.period === 'custom' && params.from != null && params.to != null) { q.set('f', String(params.from)); q.set('t', String(params.to)); }
  const hash = `#st/reports?${q.toString()}`;
  if (window.location.hash !== hash) window.history.replaceState(window.history.state, '', hash);
  return `${window.location.origin}${window.location.pathname}${window.location.search}${hash}`;
}

// 탭을 옮겨도 결과가 남도록 화면 밖(모듈)에 마지막 결과를 둔다. 로그아웃·다른 계정이면 버린다
let LAST = null;

/* ---------------- 데이터 불러오기 ---------------- */
async function loadReportData({api, domain, stand, from, to, signal}) {
  const q = new URLSearchParams();
  if (domain !== 'all') q.set('domain', domain);
  if (stand !== 'all') q.set('stand', stand);
  if (from != null) q.set('from_row', String(from));
  if (to != null) q.set('to_row', String(to));
  const v = await api(`/reports/summary?${q.toString()}`, {signal});
  if (!v || !Array.isArray(v.alarms)) throw new Error('리포트 응답 형식이 맞지 않습니다. 서버(API)가 최신 버전인지 확인하세요.');
  return {...v, loadedAt: new Date()};
}

/* ---------------- 지표 계산 ---------------- */
function buildAlarmRows(alarms, L) {
  return alarms.map(a => {
    const s = a.summary || {}, rp = a.report || {};
    return {
      alarm_id: a.alarm_id,
      domain: a.domain,
      domain_label: L.DOMAIN_LABEL[a.domain] || a.domain || '',
      stand: standKey(a.stand),
      target: a.roll?.roll_id != null ? `롤 ${a.roll.roll_id}` : standKey(a.stand) ? `S${standKey(a.stand)}` : (a.group_key || ''),
      roll_id: a.roll?.roll_id ?? '',
      coils_since_install: num(a.roll?.coils_since_install),
      rul: num(a.roll?.rul),
      status: a.status,
      status_label: L.STATUS_LABEL[a.status] || a.status || '',
      decision_label: L.DECISION_LABEL[s.decision] || s.decision || '',
      score: num(s.score),
      prob: num(s.prob),
      threshold: num(s.threshold),
      model: s.model_name || '',
      rule_version: s.rule_version || '',
      first_row: num(a.first?.row_num),
      first_sim: a.first?.sim_time || '',
      latest_sim: a.latest?.sim_time || '',
      created_at: a.created_at || '',
      ack_min: num(rp.ack_min),
      close_min: num(rp.close_min),
      last_action: rp.last_action ? (L.ACTION_LABEL[rp.last_action] || rp.last_action) : '',
      false_alarm: !!rp.false_alarm,
      false_reason: rp.false_reason || '',
      false_by: rp.false_by || '',
      false_at: rp.false_at || '',
      replaced: !!rp.replaced,
      action_count: rp.action_count ?? 0,
    };
  });
}

function buildSummary(rows, coils) {
  const groups = [...DOMAIN_ORDER.map(d => ({key: d, rows: rows.filter(r => r.domain === d)})), {key: 'all', rows}];
  return groups.map(({key, rows: rs}) => {
    const closed = rs.filter(r => r.status === 'done');
    const fa = rs.filter(r => r.false_alarm).length;
    return {
      key,
      count: rs.length,
      open: rs.filter(r => r.status === 'open').length,
      closed: closed.length,
      false_alarm: fa,
      false_ratio: closed.length ? fa / closed.length : null,
      replaced: rs.filter(r => r.replaced).length,
      per1000: coils ? (rs.length / coils) * 1000 : null,
      ack_med: median(rs.map(r => r.ack_min)),
      close_med: median(rs.map(r => r.close_min)),
    };
  });
}

// 직전 같은 길이 기간의 분야별 집계 → 요약 표와 같은 모양
function buildPrevious(previous) {
  if (!previous) return null;
  const by = previous.by_domain || {};
  const mk = keys => {
    const t = keys.reduce((a, d) => {
      const x = by[d] || {};
      a.count += x.count || 0; a.closed += x.closed || 0; a.false_alarm += x.false_alarm || 0; a.replaced += x.replaced || 0;
      return a;
    }, {count: 0, closed: 0, false_alarm: 0, replaced: 0});
    return {...t, false_ratio: t.closed ? t.false_alarm / t.closed : null, per1000: previous.coils ? (t.count / previous.coils) * 1000 : null};
  };
  const out = {all: mk(DOMAIN_ORDER), range: previous};
  for (const d of DOMAIN_ORDER) out[d] = mk([d]);
  return out;
}

// ▲▼ 증감 표시. worseUp=true면 늘어난 게 나쁜 쪽(빨강)
function Delta({now, prev, pctMode = false, worseUp = true}) {
  if (now == null || prev == null || !Number.isFinite(now) || !Number.isFinite(prev)) return null;
  const d = now - prev;
  if (Math.abs(d) < 1e-9) return <em className="mvp-report-delta flat">직전과 같음</em>;
  const up = d > 0, bad = up === worseUp;
  const text = pctMode ? `${(Math.abs(d) * 100).toFixed(1)}%p` : fmt(Math.abs(d), Number.isInteger(d) ? 0 : 2);
  return <em className={`mvp-report-delta ${bad ? 'bad' : 'good'}`} title="직전 같은 길이 기간 대비">{up ? '▲' : '▼'} {text}</em>;
}

// 핵심 요약 문장 (화면 · 인쇄 · 엑셀 공통)
function buildInsights({rows, summary, prev, falseAlarm, rolls, L}) {
  const out = [];
  const all = summary.find(s => s.key === 'all');
  if (!rows.length) return ['이 기간·범위에는 경보가 없습니다.'];
  let line = `경보 ${all.count.toLocaleString('ko-KR')}건${all.per1000 != null ? ` (1,000코일당 ${fmt(all.per1000, 2)}건)` : ''}`;
  if (prev?.all) {
    const d = all.count - prev.all.count;
    line += d === 0 ? ', 직전 같은 기간과 같습니다.' : `, 직전 같은 기간보다 ${Math.abs(d).toLocaleString('ko-KR')}건 ${d > 0 ? '늘었습니다' : '줄었습니다'} (${prev.all.count.toLocaleString('ko-KR')} → ${all.count.toLocaleString('ko-KR')}).`;
  } else line += '.';
  out.push(line);
  const cells = [];
  for (const st of STANDS) for (const d of DOMAIN_ORDER) {
    const n = rows.filter(r => r.stand === st && r.domain === d).length;
    if (n) cells.push({st, d, n});
  }
  cells.sort((a, b) => b.n - a.n);
  if (cells.length) out.push(`경보가 가장 많은 곳은 S${cells[0].st} ${L.DOMAIN_LABEL[cells[0].d]}입니다 (${cells[0].n}건, 전체의 ${pct(cells[0].n / rows.length)}).`);
  if (all.closed) {
    const top = falseAlarm.reasons[0];
    out.push(`조치 완료 ${all.closed}건 중 정상·오판은 ${all.false_alarm}건(${pct(all.false_ratio)})입니다${top && top.reason !== '(사유 없음)' ? `. 가장 많은 사유는 '${top.reason}'(${top.count}건)입니다` : ''}.`);
  } else out.push(`조치가 끝난 경보가 아직 없습니다 (미확인 ${all.open}건).`);
  const risky = rolls.filter(r => r.rul != null && r.rul <= RUL_WARN);
  if (all.replaced || risky.length) {
    out.push(`교체 요청 ${all.replaced}건${risky.length ? `, 남은 코일 ${RUL_WARN}개 이하 롤 ${risky.length}개 (${risky.slice(0, 4).map(r => `S${r.stand} 롤 ${r.roll_id}: ${r.rul}코일`).join(', ')}${risky.length > 4 ? ' 외' : ''})` : ''}.`);
  }
  return out;
}

/* ---------------- 차트 ---------------- */
const CH = {w: 600, h: 380, l: 76, r: 18, t: 58, b: 62};
function Axes({xTicks, yTicks, X, Y, xTitle, yTitle}) {
  return <g fontSize="15" fill="currentColor">
    {yTicks.map(v => <g key={`y${v}`}><line x1={CH.l} x2={CH.w - CH.r} y1={Y(v)} y2={Y(v)} stroke="currentColor" strokeOpacity=".13"/><text x={CH.l - 10} y={Y(v) + 5} textAnchor="end" fillOpacity=".82">{tickLabel(v)}</text></g>)}
    {xTicks.map(v => <g key={`x${v}`}><line x1={X(v)} x2={X(v)} y1={CH.t} y2={CH.h - CH.b} stroke="currentColor" strokeOpacity=".06"/><text x={X(v)} y={CH.h - CH.b + 22} textAnchor="middle" fillOpacity=".82">{tickLabel(v)}</text></g>)}
    <line x1={CH.l} x2={CH.w - CH.r} y1={CH.h - CH.b} y2={CH.h - CH.b} stroke="currentColor" strokeOpacity=".55"/>
    <line x1={CH.l} x2={CH.l} y1={CH.t} y2={CH.h - CH.b} stroke="currentColor" strokeOpacity=".55"/>
    <text x={(CH.l + CH.w - CH.r) / 2} y={CH.h - 12} textAnchor="middle" fontSize="15.5" fontWeight="700">{xTitle}</text>
    <VerticalTitle x={22} cy={(CH.t + CH.h - CH.b) / 2} text={yTitle} size={15.5}/>
  </g>;
}

// 세로축 제목: 위에서 아래로 읽히게 세로쓰기. 한글은 글자를 바로 세워 한 글자씩 쌓고,
// 영문·숫자·괄호 묶음은 시계 방향으로 90° 돌려 이어 쓴다 (CSS writing-mode: vertical-rl과 같은 방식).
// PNG 내보내기에도 그대로 나오도록 SVG 요소만 사용한다.
function VerticalTitle({x, cy, text, size}) {
  const parts = [];
  for (const m of String(text || '').matchAll(/[\u3131-\uD7A3]|\s+|[^\u3131-\uD7A3\s]+/g)) {
    const t = m[0];
    if (/^\s+$/.test(t)) parts.push({kind: 'gap', len: size * 0.45});
    else if (/[\u3131-\uD7A3]/.test(t)) parts.push({kind: 'ko', t, len: size * 1.08});
    else parts.push({kind: 'latin', t, len: t.length * size * 0.56 + size * 0.15});
  }
  const total = parts.reduce((a, p) => a + p.len, 0);
  let y = cy - total / 2;
  return <g fontSize={size} fontWeight="700" aria-label={text}>
    {parts.map((p, i) => {
      const top = y; y += p.len;
      if (p.kind === 'ko') return <text key={i} x={x} y={top + p.len / 2} textAnchor="middle" dominantBaseline="central">{p.t}</text>;
      if (p.kind === 'latin') return <text key={i} transform={`translate(${x} ${top + p.len / 2}) rotate(90)`} textAnchor="middle" dominantBaseline="central">{p.t}</text>;
      return null;
    })}
  </g>;
}
function scaleFor(values, pad = 0.06) {
  const v = values.filter(Number.isFinite);
  if (!v.length) return {lo: 0, hi: 1};
  let lo = Math.min(...v), hi = Math.max(...v);
  const span = hi - lo || Math.abs(hi) || 1;
  lo -= span * pad; hi += span * pad;
  return {lo, hi};
}

const TrendChart = React.forwardRef(function TrendChart({points, fit, threshold, title}, ref) {
  const xs = points.map(p => p.x), ys = points.map(p => p.y).concat(threshold != null ? [threshold] : []);
  const sx = scaleFor(xs, 0.02), sy = scaleFor(ys);
  const xTicks = niceTicks(sx.lo, sx.hi, 6).filter(v => v >= sx.lo && v <= sx.hi);
  const yTicks = niceTicks(sy.lo, sy.hi, 5).filter(v => v >= sy.lo && v <= sy.hi);
  const X = v => CH.l + ((v - sx.lo) / (sx.hi - sx.lo || 1)) * (CH.w - CH.l - CH.r);
  const Y = v => CH.h - CH.b - ((v - sy.lo) / (sy.hi - sy.lo || 1)) * (CH.h - CH.t - CH.b);
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${X(p.x).toFixed(1)} ${Y(p.y).toFixed(1)}`).join('');
  return <svg ref={ref} viewBox={`0 0 ${CH.w} ${CH.h}`} role="img" aria-label={title} className="mvp-report-chart">
    <Axes xTicks={xTicks} yTicks={yTicks} X={X} Y={Y} xTitle="Row (코일 순번)" yTitle="판정 점수"/>
    {points.length > 1 && <path d={`${path}L${X(points[points.length - 1].x).toFixed(1)} ${CH.h - CH.b}L${X(points[0].x).toFixed(1)} ${CH.h - CH.b}Z`} fill="#4c9dff" fillOpacity=".12"/>}
    {threshold != null && <g><line x1={CH.l} x2={CH.w - CH.r} y1={Y(threshold)} y2={Y(threshold)} stroke="#ff5d63" strokeDasharray="7 5" strokeWidth="2"/><text x={CH.w - CH.r - 4} y={Y(threshold) - 8} textAnchor="end" fontSize="13.5" fontWeight="700" fill="#ff5d63">기준값 {fmt(threshold, 3)}</text></g>}
    <path d={path} fill="none" stroke="#4c9dff" strokeWidth="2.2" strokeOpacity=".9" strokeLinejoin="round"/>
    {points.length <= 80 && points.map((p, i) => <circle key={i} cx={X(p.x)} cy={Y(p.y)} r="2.6" fill="#4c9dff"/>)}
    {fit && <line x1={X(sx.lo)} x2={X(sx.hi)} y1={Y(fit.slope * sx.lo + fit.intercept)} y2={Y(fit.slope * sx.hi + fit.intercept)} stroke="#ffad33" strokeWidth="3"/>}
    <g fontSize="13.5" fill="currentColor" fontWeight="600">
      <rect x={CH.l} y="18" width="18" height="4" rx="2" fill="#4c9dff"/><text x={CH.l + 24} y="25">판정 점수</text>
      <rect x={CH.l + 106} y="18" width="18" height="4" rx="2" fill="#ffad33"/><text x={CH.l + 130} y="25">추세선</text>
      {threshold != null && <><line x1={CH.l + 196} x2={CH.l + 214} y1="20" y2="20" stroke="#ff5d63" strokeDasharray="5 3" strokeWidth="2"/><text x={CH.l + 220} y="25">판정 기준값</text></>}
    </g>
  </svg>;
});

const ScatterChart = React.forwardRef(function ScatterChart({series, title, labels}, ref) {
  const all = series.flatMap(s => s.points);
  const sx = scaleFor(all.map(p => p.x)), sy = scaleFor(all.map(p => p.y));
  const xTicks = niceTicks(sx.lo, sx.hi, 6).filter(v => v >= sx.lo && v <= sx.hi);
  const yTicks = niceTicks(sy.lo, sy.hi, 5).filter(v => v >= sy.lo && v <= sy.hi);
  const X = v => CH.l + ((v - sx.lo) / (sx.hi - sx.lo || 1)) * (CH.w - CH.l - CH.r);
  const Y = v => CH.h - CH.b - ((v - sy.lo) / (sy.hi - sy.lo || 1)) * (CH.h - CH.t - CH.b);
  const clipX = [sx.lo, sx.hi];
  return <svg ref={ref} viewBox={`0 0 ${CH.w} ${CH.h}`} role="img" aria-label={title} className="mvp-report-chart">
    <defs><clipPath id="mvp-scatter-clip"><rect x={CH.l} y={CH.t} width={CH.w - CH.l - CH.r} height={CH.h - CH.t - CH.b}/></clipPath></defs>
    <Axes xTicks={xTicks} yTicks={yTicks} X={X} Y={Y} xTitle="하중 (force)" yTitle="토크 (torque)"/>
    <g clipPath="url(#mvp-scatter-clip)">
      {series.map(s => <g key={s.key}>{s.points.map((p, i) => <circle key={i} cx={X(p.x)} cy={Y(p.y)} r={p.focus ? 5 : 3.5} fill={s.color} fillOpacity={p.focus ? 0.9 : 0.4} stroke={p.focus ? s.color : 'none'}/>)}</g>)}
      {series.map(s => s.fit && <line key={`f${s.key}`} x1={X(clipX[0])} x2={X(clipX[1])} y1={Y(s.fit.slope * clipX[0] + s.fit.intercept)} y2={Y(s.fit.slope * clipX[1] + s.fit.intercept)} stroke={s.color} strokeWidth="2.6" strokeOpacity=".9"/>)}
    </g>
    <g fontSize="13.5" fill="currentColor" fontWeight="600">
      {series.map((s, i) => <g key={`lg${s.key}`} transform={`translate(${CH.l + 4 + i * ((CH.w - CH.l - CH.r) / Math.max(series.length, 1))} 22)`}><circle cx="6" cy="0" r="6" fill={s.color}/><text x="18" y="5">{labels[s.key] || s.key} · n={s.points.length}</text></g>)}
    </g>
  </svg>;
});

const StandBarChart = React.forwardRef(function StandBarChart({rows, labels}, ref) {
  const data = STANDS.map(st => ({st, by: DOMAIN_ORDER.map(d => rows.filter(r => r.stand === st && r.domain === d).length)}));
  const max = Math.max(1, ...data.flatMap(d => d.by));
  const yTicks = niceTicks(0, max, 4).filter(v => v >= 0);
  const top = yTicks[yTicks.length - 1] || 1;
  const Y = v => CH.h - CH.b - (v / top) * (CH.h - CH.t - CH.b);
  const groupW = (CH.w - CH.l - CH.r) / STANDS.length, barW = Math.min(26, (groupW - 24) / DOMAIN_ORDER.length);
  return <svg ref={ref} viewBox={`0 0 ${CH.w} ${CH.h}`} role="img" aria-label="스탠드별 경보 건수" className="mvp-report-chart">
    <g fontSize="15" fill="currentColor">
      {yTicks.map(v => <g key={v}><line x1={CH.l} x2={CH.w - CH.r} y1={Y(v)} y2={Y(v)} stroke="currentColor" strokeOpacity=".13"/><text x={CH.l - 10} y={Y(v) + 5} textAnchor="end" fillOpacity=".82">{v}</text></g>)}
      <line x1={CH.l} x2={CH.w - CH.r} y1={CH.h - CH.b} y2={CH.h - CH.b} stroke="currentColor" strokeOpacity=".55"/>
      <text transform={`translate(20 ${(CH.t + CH.h - CH.b) / 2}) rotate(-90)`} textAnchor="middle" fontSize="14.5" fontWeight="700">경보 건수</text>
    </g>
    {data.map((d, gi) => {
      const gx = CH.l + gi * groupW + (groupW - barW * DOMAIN_ORDER.length) / 2;
      return <g key={d.st}>
        {d.by.map((v, di) => v > 0 && <g key={di}><rect x={gx + di * barW} y={Y(v)} width={barW - 3} height={CH.h - CH.b - Y(v)} rx="4" fill={DOMAIN_COLORS[DOMAIN_ORDER[di]]}/><text x={gx + di * barW + (barW - 3) / 2} y={Y(v) - 7} textAnchor="middle" fontSize="13" fontWeight="700" fill="currentColor">{v}</text></g>)}
        <text x={CH.l + gi * groupW + groupW / 2} y={CH.h - CH.b + 24} textAnchor="middle" fontSize="15" fontWeight="700" fill="currentColor">S{d.st}</text>
      </g>;
    })}
    <g fontSize="13.5" fill="currentColor" fontWeight="600">
      {DOMAIN_ORDER.map((d, i) => <g key={d} transform={`translate(${CH.l + i * 108} 24)`}><rect x="0" y="-10" width="14" height="14" rx="3" fill={DOMAIN_COLORS[d]}/><text x="20" y="2">{labels[d]}</text></g>)}
    </g>
  </svg>;
});

/* ---------------- 화면 ---------------- */
// count를 주면 이름 옆에 건수 배지를 붙인다 ("경보 목록 CSV (6)" 대신 [경보 목록 CSV  6])
function DlButton({icon: Icon = Download, count, children, ...props}) {
  return <button type="button" className="mvp-report-dl" {...props}><Icon size={15} aria-hidden="true"/>{children}
    {count != null && <span className="mvp-report-count" aria-label={`${count.toLocaleString('ko-KR')}건`}>{count.toLocaleString('ko-KR')}</span>}</button>;
}

// domain·stand를 props로 받으면 화면 전체가 같이 쓰는 분야·스탠드 필터와 연동된다 (없으면 이 패널 혼자 관리)
export default function ReportsPanel({api, user, replay, labels, domain: domainProp, onDomainChange, stand: standProp, onStandChange, onOpenAlarm}) {
  const L = labels;
  const userKey = user?.username || '';
  const cached = LAST && LAST.user === userKey ? LAST : null;
  const linkQuery = useMemo(() => readReportQuery(), []);
  const [domainLocal, setDomainLocal] = useState(() => {
    const ds = Array.isArray(user?.domains) ? user.domains : user?.domain ? [user.domain] : [];
    return ds.length === 1 ? ds[0] : 'all';
  });
  const [standLocal, setStandLocal] = useState('all');
  const domain = domainProp ?? domainLocal;
  const setDomain = onDomainChange ?? setDomainLocal;
  const stand = standProp ?? standLocal;
  const setStand = onStandChange ?? setStandLocal;
  const [period, setPeriod] = useState(() => linkQuery?.period || cached?.period || 'day');
  const [custom, setCustom] = useState(() => {
    if (linkQuery?.period === 'custom' && linkQuery.from != null && linkQuery.to != null) return {from: rowToLocal(linkQuery.from), to: rowToLocal(linkQuery.to)};
    if (cached?.custom) return cached.custom;
    const upto = num(replay?.row_num) ?? 2000;
    return {from: rowToLocal(Math.max(num(replay?.start_row) ?? 0, upto - 719)), to: rowToLocal(upto)};
  });
  const [data, setData] = useState(() => cached?.data || null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [trendAlarmId, setTrendAlarmId] = useState(() => cached?.trendAlarmId ?? null);
  const [trendDetail, setTrendDetail] = useState(null);
  const [trendBusy, setTrendBusy] = useState(false);
  const [scatterAll, setScatterAll] = useState(false);
  const controllerRef = useRef(null);
  const barRef = useRef(null), trendRef = useRef(null), scatterRef = useRef(null);

  const load = useCallback(async (override) => {
    const p = {domain, stand, period, custom, ...(override || {})};
    const range = periodRange(p.period, replay, p.custom);
    if (p.period === 'custom' && (range.from == null || range.to == null || range.from > range.to)) {
      setError('직접 지정 기간의 시작·끝을 확인하세요 (시작이 끝보다 앞이어야 합니다).');
      return;
    }
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setError(''); setNotice(''); setBusy(true);
    try {
      const result = await loadReportData({api, domain: p.domain, stand: p.stand, from: range.from, to: range.to, signal: controller.signal});
      if (controller.signal.aborted) return;
      const next = {...result, domain: p.domain, stand: p.stand, period: p.period};
      setData(next); setTrendAlarmId(null); setTrendDetail(null);
      LAST = {user: userKey, data: next, period: p.period, custom: p.custom, trendAlarmId: null};
      writeReportQuery({domain: p.domain, stand: p.stand, period: p.period, from: result.range?.from_row, to: result.range?.to_row});
    } catch (e) {
      if (e?.name !== 'AbortError') setError(e?.message || '데이터를 불러오지 못했습니다.');
    } finally {
      if (controllerRef.current === controller) setBusy(false);
    }
  }, [api, domain, stand, period, custom, replay, userKey]);

  // 공유 링크로 들어오면 그 조건으로 한 번 자동 조회
  const linkLoadedRef = useRef(false);
  useEffect(() => {
    if (linkLoadedRef.current || !linkQuery) return;
    linkLoadedRef.current = true;
    if (linkQuery.domain && linkQuery.domain !== domain) setDomain(linkQuery.domain);
    if (linkQuery.stand && linkQuery.stand !== stand) setStand(linkQuery.stand);
    const same = cached?.data && cached.data.domain === linkQuery.domain && cached.data.stand === linkQuery.stand && cached.period === linkQuery.period
      && (linkQuery.period !== 'custom' || (cached.data.range?.from_row === linkQuery.from && cached.data.range?.to_row === linkQuery.to));
    if (!same) load({domain: linkQuery.domain, stand: linkQuery.stand, period: linkQuery.period,
      custom: linkQuery.period === 'custom' && linkQuery.from != null ? {from: rowToLocal(linkQuery.from), to: rowToLocal(linkQuery.to)} : custom});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 화면을 떠나면 진행 중인 조회를 멈춘다 (개발 모드 StrictMode의 재마운트에서도 링크 자동 조회가 다시 돌도록 표식을 되돌림)
  useEffect(() => () => { controllerRef.current?.abort(); linkLoadedRef.current = false; }, []);
  useEffect(() => { if (LAST && LAST.user === userKey) LAST.trendAlarmId = trendAlarmId; }, [trendAlarmId, userKey]);
  useEffect(() => { if (LAST && LAST.user === userKey) { LAST.period = period; LAST.custom = custom; } }, [period, custom, userKey]);

  const coils = data && !data.truncated ? num(data.range?.coils) : null;
  const rows = useMemo(() => (data ? buildAlarmRows(data.alarms, L) : []), [data, L]);
  const summary = useMemo(() => buildSummary(rows, coils), [rows, coils]);
  const prev = useMemo(() => (data && !data.truncated ? buildPrevious(data.previous) : null), [data]);
  const actionRows = useMemo(() => (data ? data.actions.map(x => {
    const a = rows.find(r => r.alarm_id === x.alarm_id);
    return {alarm_id: x.alarm_id, domain_label: a?.domain_label || '', stand: a?.stand || '',
      action: L.ACTION_LABEL[x.action_type] || x.action_type, username: x.username || '', created_at: x.created_at || '', note: x.reason || x.memo || '',
      approval: x.approval_result === 'approved' ? '승인' : x.approval_result === 'rejected' ? '반려' : '', approver: x.approver || '', decided_at: x.decided_at || ''};
  }) : []), [data, rows, L]);

  // 판정 시점 분포 (작업롤: 장착 후 몇 번째 코일에서 경보가 났나)
  const timing = useMemo(() => {
    const vals = rows.filter(r => r.domain === 'workroll' && r.coils_since_install != null).map(r => r.coils_since_install);
    const buckets = [['1코일', v => v <= 1], ['2코일', v => v === 2], ['3코일', v => v === 3], ['4~5코일', v => v >= 4 && v <= 5], ['6코일 이상', v => v >= 6]];
    return {n: vals.length, within2: vals.length ? vals.filter(v => v <= 2).length / vals.length : null, buckets: buckets.map(([label, f]) => ({label, count: vals.filter(f).length}))};
  }, [rows]);

  // 추세: 점수가 높은 경보 순. 고르면 그 경보의 점수 추이만 따로 불러온다
  const trendCandidates = useMemo(() => rows.slice().sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity)).slice(0, 60), [rows]);
  const trendRow = trendCandidates.find(r => r.alarm_id === trendAlarmId) || trendCandidates[0] || null;
  useEffect(() => {
    if (!trendRow) { setTrendDetail(null); return undefined; }
    if (trendDetail?.alarm_id === trendRow.alarm_id) return undefined;
    const controller = new AbortController();
    setTrendBusy(true);
    api(`/alarms/${trendRow.alarm_id}`, {signal: controller.signal})
      .then(v => { if (!controller.signal.aborted) setTrendDetail({alarm_id: trendRow.alarm_id, trend: Array.isArray(v?.trend) ? v.trend : []}); })
      .catch(e => { if (e?.name !== 'AbortError') setTrendDetail({alarm_id: trendRow.alarm_id, trend: [], error: e?.message || '추세를 불러오지 못했습니다.'}); })
      .finally(() => { if (!controller.signal.aborted) setTrendBusy(false); });
    return () => controller.abort();
  }, [api, trendRow?.alarm_id]); // eslint-disable-line react-hooks/exhaustive-deps
  const trendPoints = useMemo(() => (trendDetail && trendDetail.alarm_id === trendRow?.alarm_id
    ? trendDetail.trend.map((t, i) => ({x: num(t.row_num) ?? i + 1, y: num(t.score)})).filter(p => p.y != null) : []), [trendDetail, trendRow?.alarm_id]);
  const trendFit = useMemo(() => ols(trendPoints), [trendPoints]);
  const trendThreshold = trendRow?.threshold ?? null;

  // 산점도: 경보 최신 판정 코일의 하중·토크 (서버가 이미 모아 줌)
  const scatter = useMemo(() => {
    if (!data) return {series: [], points: []};
    const points = (data.scatter || []).filter(p => scatterAll || p.focus).map(p => ({
      alarm_id: p.alarm_id, domain: p.domain, stand: standKey(p.stand), roll_id: p.roll_id ?? '', x: num(p.force), y: num(p.torque), focus: !!p.focus,
      row_num: p.row_num ?? '', sim_time: p.sim_time ?? ''})).filter(p => p.x != null && p.y != null);
    const series = DOMAIN_ORDER.map(d => {
      const pts = points.filter(p => p.domain === d);
      return {key: d, color: DOMAIN_COLORS[d], points: pts, fit: ols(pts)};
    }).filter(s => s.points.length);
    return {series, points, overall: ols(points)};
  }, [data, scatterAll]);

  // 오판(정상·오판 처리) 분석: 사유 · 분야 · 스탠드별
  const falseAlarm = useMemo(() => {
    const cases = rows.filter(r => r.false_alarm).map(r => ({...r, decision: r.decision_label, reason: r.false_reason, username: r.false_by, created_at: r.false_at}));
    const reasonMap = new Map();
    for (const c of cases) { const k = c.reason.replace(/\s+/g, ' ') || '(사유 없음)'; reasonMap.set(k, (reasonMap.get(k) || 0) + 1); }
    const reasons = [...reasonMap.entries()].map(([reason, count]) => ({reason, count})).sort((a, b) => b.count - a.count);
    const byStand = STANDS.map(st => {
      const all = rows.filter(r => r.stand === st), closed = all.filter(r => r.status === 'done'), fa = cases.filter(c => c.stand === st);
      return {stand: st, alarms: all.length, closed: closed.length, false_alarm: fa.length, ratio: closed.length ? fa.length / closed.length : null};
    });
    const byDomain = DOMAIN_ORDER.map(d => ({domain: d, count: cases.filter(c => c.domain === d).length}));
    return {cases, reasons, byStand, byDomain};
  }, [rows]);

  // 모델(규칙 버전)별 비교
  const models = useMemo(() => (data?.models || []).map(m => ({
    ...m, domain_label: L.DOMAIN_LABEL[m.domain] || m.domain,
    per1000: data.range?.coils ? (m.alarms / data.range.coils) * 1000 : null,
    false_ratio: m.closed ? m.false_alarm / m.closed : null,
  })), [data, L]);
  const multiVersion = useMemo(() => DOMAIN_ORDER.some(d => models.filter(m => m.domain === d).length > 1), [models]);

  // 롤 수명
  const rolls = useMemo(() => (data?.rolls || []).map(r => ({...r, stand: standKey(r.stand)})), [data]);

  const insights = useMemo(() => (data ? buildInsights({rows, summary, prev, falseAlarm, rolls, L}) : []), [data, rows, summary, prev, falseAlarm, rolls, L]);

  const periodLabel = data ? (PERIODS.find(p => p.key === data.period)?.label || '') : '';
  const rangeText = data?.range ? `${simLabel(data.range.from_row)} ~ ${simLabel(data.range.to_row)} (Row ${data.range.from_row.toLocaleString('ko-KR')}~${data.range.to_row.toLocaleString('ko-KR')}, ${data.range.coils.toLocaleString('ko-KR')}코일)` : '';
  const scopeText = data ? `${data.domain === 'all' ? '전체 분야' : L.DOMAIN_LABEL[data.domain]} · ${data.stand === 'all' ? '전체 스탠드' : `S${data.stand}`} · ${periodLabel} ${rangeText} · 경보 ${rows.length.toLocaleString('ko-KR')}건${data.truncated ? ` (최대 ${data.max_alarms.toLocaleString('ko-KR')}건까지만 조회, 기간을 줄이세요)` : ''}` : '';
  const fileTag = data ? `${data.domain}_${data.stand === 'all' ? 'allstand' : `S${data.stand}`}_${data.period}_${stamp()}` : stamp();

  /* ----- 열 정의 (CSV · 엑셀 공통) ----- */
  const alarmColumns = [
    {label: '경보 ID', key: 'alarm_id'}, {label: '분야', key: 'domain_label'}, {label: '스탠드', value: r => (r.stand ? `S${r.stand}` : '')},
    {label: '대상', key: 'target'}, {label: '롤 ID', key: 'roll_id'}, {label: '장착 후 코일', key: 'coils_since_install'}, {label: '남은 코일(RUL)', key: 'rul'},
    {label: '상태', key: 'status_label'}, {label: '판정', key: 'decision_label'}, {label: '점수', value: r => round(r.score, 4)},
    {label: '판정 기준값', value: r => round(r.threshold, 4)}, {label: '확률', value: r => round(r.prob, 4)}, {label: '모델', key: 'model'}, {label: '규칙 버전', key: 'rule_version'},
    {label: '최초 발생 Row', key: 'first_row'}, {label: '최초 발생(가상)', key: 'first_sim'}, {label: '최근 발생(가상)', key: 'latest_sim'}, {label: '경보 생성 시각', key: 'created_at'},
    {label: '첫 조치까지(분)', value: r => round(r.ack_min, 1)}, {label: '종결까지(분)', value: r => round(r.close_min, 1)},
    {label: '마지막 조치', key: 'last_action'}, {label: '정상·오판', value: r => (r.false_alarm ? 'Y' : '')},
    {label: '교체 요청', value: r => (r.replaced ? 'Y' : '')}, {label: '조치 횟수', key: 'action_count'},
  ];
  const actionColumns = [
    {label: '경보 ID', key: 'alarm_id'}, {label: '분야', key: 'domain_label'}, {label: '스탠드', value: r => (r.stand ? `S${r.stand}` : '')},
    {label: '조치', key: 'action'}, {label: '작업자', key: 'username'}, {label: '시각', key: 'created_at'}, {label: '메모·사유', key: 'note'},
    {label: '승인 결과', key: 'approval'}, {label: '승인자', key: 'approver'}, {label: '승인 시각', key: 'decided_at'},
  ];
  const summaryColumns = [
    {label: '분야', value: r => (r.key === 'all' ? '전체' : L.DOMAIN_LABEL[r.key])}, {label: '경보 수', key: 'count'},
    {label: '직전 기간 경보 수', value: r => prev?.[r.key]?.count ?? ''},
    {label: '1,000코일당 경보', value: r => round(r.per1000, 2), fmt: 'dec'}, {label: '미확인', key: 'open'}, {label: '조치 완료', key: 'closed'},
    {label: '정상·오판', key: 'false_alarm'}, {label: '오판 비율(완료 대비)', value: r => round(r.false_ratio, 4), fmt: 'pct'},
    {label: '직전 기간 오판 비율', value: r => round(prev?.[r.key]?.false_ratio ?? null, 4), fmt: 'pct'},
    {label: '교체 요청', key: 'replaced'}, {label: '첫 조치까지 중앙값(분)', value: r => round(r.ack_med, 1)}, {label: '종결까지 중앙값(분)', value: r => round(r.close_med, 1)},
  ];
  const falseColumns = [
    {label: '경보 ID', key: 'alarm_id'}, {label: '분야', key: 'domain_label'}, {label: '스탠드', value: c => (c.stand ? `S${c.stand}` : '')}, {label: '대상', key: 'target'},
    {label: '판정', key: 'decision'}, {label: '점수', value: c => round(c.score, 4)}, {label: '모델', key: 'model'}, {label: '규칙 버전', key: 'rule_version'},
    {label: '오판 사유', key: 'reason'}, {label: '처리자', key: 'username'}, {label: '처리 시각', key: 'created_at'},
  ];
  const modelColumns = [
    {label: '분야', key: 'domain_label'}, {label: '규칙 버전', key: 'rule_version'}, {label: '모델', key: 'model_name'}, {label: '운영 중', value: m => (m.is_active ? 'Y' : '')},
    {label: '경보 수', key: 'alarms'}, {label: '1,000코일당 경보', value: m => round(m.per1000, 2), fmt: 'dec'}, {label: '조치 완료', key: 'closed'},
    {label: '정상·오판', key: 'false_alarm'}, {label: '오판 비율(완료 대비)', value: m => round(m.false_ratio, 4), fmt: 'pct'}, {label: '교체 요청', key: 'replaced'},
    {label: '첫 조치까지 중앙값(분)', value: m => round(m.ack_med, 1)}, {label: '평균 점수', value: m => round(m.score_avg, 4)},
  ];
  const rollColumns = [
    {label: '롤 ID', key: 'roll_id'}, {label: '스탠드', value: r => (r.stand ? `S${r.stand}` : '')}, {label: '캠페인', key: 'roll_campaign'},
    {label: '장착 Row', key: 'first_row'}, {label: '마지막 사용 Row', key: 'last_row'}, {label: '장착 후 코일', key: 'coils'},
    {label: '마일리지(km)', value: r => round(r.mileage, 2), fmt: 'dec'}, {label: '남은 코일(RUL)', key: 'rul'}, {label: '경보 수', key: 'alarms'},
    {label: '첫 경보 시점(장착 후 코일)', key: 'first_alarm_coils'}, {label: '교체 요청', key: 'replace_requests'}, {label: '승인', key: 'approved'},
    {label: '요청→승인 평균(분)', value: r => round(r.approval_lead_min, 1)},
  ];
  const scatterColumns = [
    {label: '경보 ID', key: 'alarm_id'}, {label: '분야', value: p => L.DOMAIN_LABEL[p.domain] || p.domain}, {label: '스탠드', value: p => (p.stand ? `S${p.stand}` : '')},
    {label: '롤 ID', key: 'roll_id'}, {label: 'Row', key: 'row_num'}, {label: '가상 시각', key: 'sim_time'}, {label: '하중', key: 'x'}, {label: '토크', key: 'y'}, {label: '경보 스탠드', value: p => (p.focus ? 'Y' : '')},
  ];
  const trendColumns = [{label: 'Row', key: 'x'}, {label: '판정 점수', value: p => round(p.y, 5)}, {label: '추세선 값', value: p => (trendFit ? round(trendFit.slope * p.x + trendFit.intercept, 5) : '')}];

  /* ----- 엑셀 한 파일 ----- */
  const downloadXlsx = () => {
    const info = [
      {k: '보고서', v: 'ColdGuard AI 분석 리포트'},
      {k: '분야', v: data.domain === 'all' ? '전체 분야' : L.DOMAIN_LABEL[data.domain]},
      {k: '스탠드', v: data.stand === 'all' ? '전체' : `S${data.stand}`},
      {k: '기간', v: `${periodLabel} · ${rangeText}`},
      {k: '직전 비교 기간', v: data.previous ? `${simLabel(data.previous.from_row)} ~ ${simLabel(data.previous.to_row)}` : '없음 (재생 시작 전)'},
      {k: '경보 수', v: rows.length},
      {k: '작성', v: `${new Date().toLocaleString('ko-KR')} · ${user?.username || ''}`},
      ...insights.map((t, i) => ({k: `핵심 요약 ${i + 1}`, v: t})),
      {k: '참고', v: '수치는 시뮬레이션 데이터 기준이며 실제 설비 성능을 뜻하지 않습니다.'},
    ];
    const sheets = [
      {name: '개요', columns: [{label: '항목', key: 'k'}, {label: '내용', key: 'v'}], rows: info},
      {name: '요약 지표', columns: summaryColumns, rows: summary},
      {name: '경보 목록', columns: alarmColumns, rows},
      {name: '조치 이력', columns: actionColumns, rows: actionRows},
      {name: '오판 사례', columns: falseColumns, rows: falseAlarm.cases},
      {name: '모델 버전 비교', columns: modelColumns, rows: models},
      {name: '롤 수명', columns: rollColumns, rows: rolls},
      {name: '하중-토크', columns: scatterColumns, rows: scatter.points},
    ];
    if (trendPoints.length) sheets.push({name: `추세 경보${trendRow.alarm_id}`, columns: trendColumns, rows: trendPoints});
    downloadBlob(buildXlsx(sheets), `coldguard_report_${fileTag}.xlsx`);
  };

  /* ----- 링크 복사 ----- */
  const copyLink = async () => {
    if (!data) return;
    const url = writeReportQuery({domain: data.domain, stand: data.stand, period: data.period, from: data.range?.from_row, to: data.range?.to_row});
    try { await navigator.clipboard.writeText(url); setNotice('이 조건의 링크를 복사했습니다. 받은 사람이 열면 같은 조건으로 바로 조회됩니다.'); }
    catch { window.prompt('아래 링크를 복사하세요', url); }
  };

  /* ----- 인쇄 · PDF ----- */
  const printReport = () => {
    const svg = ref => (ref.current ? exportSvgString(ref.current) : '');
    const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
    const cellText = (c, r) => {
      const v = typeof c.value === 'function' ? c.value(r) : r[c.key];
      if (c.fmt === 'pct' && typeof v === 'number') return pct(v);
      return v;
    };
    const table = (cols, rs) => `<table><thead><tr>${cols.map(c => `<th>${esc(c.label)}</th>`).join('')}</tr></thead><tbody>${rs.map(r => `<tr>${cols.map(c => `<td>${esc(cellText(c, r))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    const pick = (cols, labels) => cols.filter(c => labels.includes(c.label));
    let n = 0;
    const h = t => `<h2>${++n}. ${esc(t)}</h2>`;
    const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>ColdGuard AI 분석 보고서</title><style>
      @page{size:A4;margin:14mm} body{font-family:Pretendard,"Malgun Gothic","Apple SD Gothic Neo",sans-serif;color:#1b2530;font-size:11pt;line-height:1.5}
      h1{font-size:18pt;margin:0 0 4px} h2{font-size:13pt;margin:22px 0 8px;border-bottom:1px solid #ccd5df;padding-bottom:4px} .meta{color:#5b6b7b;font-size:9.5pt}
      table{width:100%;border-collapse:collapse;font-size:9pt;margin:6px 0} th,td{border:1px solid #d5dde6;padding:4px 6px;text-align:left} th{background:#eef3f8}
      svg{width:100%;height:auto;display:block;margin:6px 0} .note{color:#5b6b7b;font-size:9pt} section{break-inside:avoid}
      .key{margin:14px 0 0;padding:10px 14px;border:1px solid #c9d8ea;border-left:4px solid #2f7de1;border-radius:6px;background:#f4f8fd} .key b{display:block;margin-bottom:4px} .key ol{margin:0;padding-left:18px}
    </style></head><body>
      <h1>ColdGuard AI 분석 보고서</h1>
      <div class="meta">${esc(scopeText)} · 작성 ${esc(new Date().toLocaleString('ko-KR'))} · 작성자 ${esc(user?.username || '')}</div>
      <div class="key"><b>핵심 요약</b><ol>${insights.map(t => `<li>${esc(t)}</li>`).join('')}</ol></div>
      <section>${h('분야별 요약 지표')}${table(pick(summaryColumns, ['분야', '경보 수', '직전 기간 경보 수', '1,000코일당 경보', '미확인', '조치 완료', '정상·오판', '오판 비율(완료 대비)', '교체 요청', '첫 조치까지 중앙값(분)']), summary)}
      <p class="note">1,000코일당 경보는 조회 기간의 코일 수(${coils ? coils.toLocaleString('ko-KR') : '—'}) 기준입니다. ${prev ? `직전 기간: ${esc(simLabel(prev.range.from_row))} ~ ${esc(simLabel(prev.range.to_row))}.` : '직전 같은 길이 기간이 재생 시작 전이라 비교하지 않았습니다.'} 작업롤 경보 중 장착 후 2코일 이내 판정 비율: ${pct(timing.within2)} (n=${timing.n}).</p>
      ${svg(barRef)}</section>
      ${trendRow && trendPoints.length ? `<section>${h(`판정 점수 추세 — 경보 #${trendRow.alarm_id}`)}${svg(trendRef)}<p class="note">추세선 기울기 ${fmt(trendFit ? trendFit.slope * 100 : null, 4)} / 100 Row · R² ${fmt(trendFit?.r2, 3)} · 관측 ${trendPoints.length}개</p></section>` : ''}
      ${scatter.points.length ? `<section>${h('하중-토크 산점도')}${svg(scatterRef)}${table([{label: '분야', key: 'label'}, {label: '점 수', key: 'n'}, {label: '기울기', key: 'slope'}, {label: '상관계수 r', key: 'r'}, {label: 'R²', key: 'r2'}],
        scatter.series.map(s => ({label: L.DOMAIN_LABEL[s.key], n: s.points.length, slope: fmt(s.fit?.slope, 4), r: fmt(s.fit?.r, 3), r2: fmt(s.fit?.r2, 3)})))}</section>` : ''}
      <section>${h('오판 사유 분석')}${falseAlarm.cases.length ? `${table([{label: '오판 사유', key: 'reason'}, {label: '건수', key: 'count'}, {label: '비중', value: r => pct(r.count / falseAlarm.cases.length)}], falseAlarm.reasons.slice(0, 10))}
        ${table([{label: '스탠드', value: r => `S${r.stand}`}, {label: '경보', key: 'alarms'}, {label: '완료', key: 'closed'}, {label: '오판', key: 'false_alarm'}, {label: '오판 비율', value: r => pct(r.ratio)}], falseAlarm.byStand)}` : '<p class="note">이 기간에 정상·오판으로 처리된 경보가 없습니다.</p>'}</section>
      ${models.length ? `<section>${h('모델(규칙 버전)별 비교')}${table(pick(modelColumns, ['분야', '규칙 버전', '모델', '운영 중', '경보 수', '1,000코일당 경보', '오판 비율(완료 대비)', '교체 요청', '첫 조치까지 중앙값(분)']), models)}</section>` : ''}
      ${rolls.length ? `<section>${h(`롤 수명 · 교체 (경보 많은 순 ${Math.min(rolls.length, 15)}개)`)}${table(pick(rollColumns, ['롤 ID', '스탠드', '캠페인', '장착 후 코일', '마일리지(km)', '남은 코일(RUL)', '경보 수', '첫 경보 시점(장착 후 코일)', '교체 요청', '요청→승인 평균(분)']), rolls.slice(0, 15))}</section>` : ''}
      <section>${h(`경보·조치 이력 (최근 ${Math.min(rows.length, 40)}건)`)}${table(pick(alarmColumns, ['경보 ID', '분야', '대상', '상태', '판정', '점수', '마지막 조치', '첫 조치까지(분)', '종결까지(분)']), rows.slice(0, 40))}</section>
      <p class="note">수치는 시뮬레이션 데이터 기준이며 실제 설비 성능을 뜻하지 않습니다. 전체 데이터는 함께 내려받은 엑셀 파일을 참고하세요.</p>
    </body></html>`;
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
    document.body.appendChild(frame);
    frame.srcdoc = html;
    frame.onload = () => {
      try { frame.contentWindow.focus(); frame.contentWindow.print(); }
      catch { downloadBlob(new Blob([html], {type: 'text/html;charset=utf-8'}), `coldguard_report_${fileTag}.html`); }
      setTimeout(() => frame.remove(), 60000);
    };
  };

  const all = summary.find(s => s.key === 'all');
  const range = periodRange(period, replay, custom);
  const minLocal = rowToLocal(num(replay?.start_row) ?? 0), maxLocal = rowToLocal(num(replay?.row_num) ?? 20004);

  return <section className="mvp-panel mvp-reports">
    <div className="mvp-panel-head">
      <div><span className="mvp-eyebrow">ANALYSIS · REPORTS</span><h2>분석 리포트</h2></div>
      {data && <div className="mvp-report-head-actions">
        <span className="mvp-muted">{data.loadedAt.toLocaleTimeString('ko-KR')} 기준</span>
        <DlButton icon={Sheet} onClick={downloadXlsx} disabled={busy}>엑셀 한 파일로 받기</DlButton>
        <DlButton icon={Printer} onClick={printReport} disabled={busy}>보고서 인쇄 · PDF</DlButton>
        <DlButton icon={Link2} onClick={copyLink} disabled={busy}>링크 복사</DlButton>
      </div>}
    </div>

    <form className="mvp-report-filters" onSubmit={e => { e.preventDefault(); if (!busy) load(); }}>
      <label>분야<select value={domain} onChange={e => setDomain(e.target.value)} disabled={busy}>
        <option value="all">전체 분야</option>{DOMAIN_ORDER.map(d => <option key={d} value={d}>{L.DOMAIN_LABEL[d]}</option>)}
      </select></label>
      <label>스탠드<select value={stand} onChange={e => setStand(e.target.value)} disabled={busy}>
        <option value="all">전체</option>{STANDS.map(s => <option key={s} value={s}>S{s}</option>)}
      </select></label>
      <label>기간<select value={period} onChange={e => setPeriod(e.target.value)} disabled={busy}>
        {PERIODS.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
      </select></label>
      {period === 'custom' && <>
        <label>시작 (가상 시각)<input type="datetime-local" value={custom.from} min={minLocal} max={maxLocal} onChange={e => setCustom(c => ({...c, from: e.target.value}))} disabled={busy}/></label>
        <label>끝 (가상 시각)<input type="datetime-local" value={custom.to} min={minLocal} max={maxLocal} onChange={e => setCustom(c => ({...c, to: e.target.value}))} disabled={busy}/></label>
      </>}
      <button type="submit" className="mvp-report-load" disabled={busy}><RefreshCw size={15} aria-hidden="true" className={busy ? 'mvp-spin' : ''}/>{busy ? '불러오는 중…' : data ? '다시 불러오기' : '데이터 불러오기'}</button>
      {busy && <button type="button" className="mvp-report-dl" onClick={() => controllerRef.current?.abort()}>취소</button>}
      {range.from != null && range.to != null && range.from <= range.to && <span className="mvp-report-range">Row {range.from.toLocaleString('ko-KR')}~{range.to.toLocaleString('ko-KR')} · {(range.to - range.from + 1).toLocaleString('ko-KR')}코일</span>}
    </form>

    {error && <div className="mvp-error">{error}</div>}
    {notice && <div className="mvp-report-notice" role="status">{notice}</div>}

    {!data && !busy && <div className="mvp-report-empty">
      <b>분야 · 스탠드 · 기간을 고른 뒤 '데이터 불러오기'를 누르세요.</b>
      <p>서버가 기간 안의 경보·조치·측정값을 한 번에 모아 주므로 보통 1~2초면 끝납니다. 결과는 다른 탭에 다녀와도 남아 있습니다.</p>
      <ul><li>핵심 요약 · 분야·스탠드별 요약 지표 (직전 같은 기간 대비 ▲▼)</li><li>경보·조치 이력 · 오판 사유 분석</li><li>판정 점수 추세 · 하중-토크 산점도</li><li>모델(규칙 버전)별 비교 · 롤 수명·교체 리포트</li><li>엑셀 한 파일(시트별) · 인쇄/PDF · 조건 링크 공유</li></ul>
    </div>}

    {data && <>
      <p className="mvp-report-scope">{scopeText}. 경보가 발생한 코일 기준 분석입니다.</p>

      <div className="mvp-report-insights">
        <b>핵심 요약</b>
        <ol>{insights.map((t, i) => <li key={i}>{t}</li>)}</ol>
      </div>

      <div className="mvp-report-grid">
        {/* 1. 요약 지표 */}
        <article className="mvp-report-card wide">
          <header><div><small>01 · SUMMARY</small><h3>분야·스탠드별 요약 지표</h3></div>
            <div className="mvp-report-dls">
              <DlButton icon={FileSpreadsheet} onClick={() => downloadCsv(`coldguard_summary_${fileTag}.csv`, summaryColumns, summary)}>요약 CSV</DlButton>
              <DlButton icon={ImageIcon} onClick={() => downloadSvgAsPng(barRef.current, `coldguard_stand_alarms_${fileTag}.png`)}>차트 PNG</DlButton>
            </div>
          </header>
          <div className="mvp-report-kpis">
            <div><small>경보 수</small><b>{fmt(all?.count, 0)}</b><span>{prev ? <>직전 {fmt(prev.all.count, 0)} <Delta now={all?.count} prev={prev.all.count}/></> : '직전 기간 비교 없음'}</span></div>
            <div><small>1,000코일당 경보</small><b>{fmt(all?.per1000, 2)}</b><span>{coils ? `${coils.toLocaleString('ko-KR')}코일 기준` : '일부만 조회되어 계산 안 함'} {prev && <Delta now={all?.per1000} prev={prev.all.per1000}/>}</span></div>
            <div><small>오판 비율 (완료 대비)</small><b>{pct(all?.false_ratio)}</b><span>정상·오판 {fmt(all?.false_alarm, 0)}건 {prev && <Delta now={all?.false_ratio} prev={prev.all.false_ratio} pctMode/>}</span></div>
            <div><small>작업롤 장착 후 2코일 내 경보</small><b>{pct(timing.within2)}</b><span>n={timing.n} · 기획안 목표: 2코일 이내</span></div>
            <div><small>첫 조치까지 (중앙값)</small><b>{all?.ack_med == null ? '—' : `${fmt(all.ack_med, 1)}분`}</b><span>교체 요청 {fmt(all?.replaced, 0)}건 {prev && <Delta now={all?.replaced} prev={prev.all.replaced}/>}</span></div>
          </div>
          <div className="mvp-report-split">
            <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>분야</th><th>경보</th><th>직전 대비</th><th>1,000코일당</th><th>미확인</th><th>완료</th><th>오판 비율</th><th>교체 요청</th></tr></thead>
              <tbody>{summary.map(s => <tr key={s.key} className={s.key === 'all' ? 'mvp-report-total' : ''}><td>{s.key === 'all' ? '전체' : L.DOMAIN_LABEL[s.key]}</td><td>{s.count}</td><td>{prev ? <Delta now={s.count} prev={prev[s.key]?.count}/> : '—'}</td><td>{fmt(s.per1000, 2)}</td><td>{s.open}</td><td>{s.closed}</td><td>{pct(s.false_ratio)}</td><td>{s.replaced}</td></tr>)}</tbody></table></div>
            <StandBarChart ref={barRef} rows={rows} labels={L.DOMAIN_LABEL}/>
          </div>
          {timing.n > 0 && <div className="mvp-report-timing"><small>작업롤 경보 판정 시점 (장착 후 코일 수)</small>
            <div>{timing.buckets.map(b => <span key={b.label} style={{'--w': `${timing.n ? (b.count / timing.n) * 100 : 0}%`}}><i/><em>{b.label}</em><b>{b.count}</b></span>)}</div></div>}
        </article>

        {/* 2. 경보·조치 이력 */}
        <article className="mvp-report-card wide">
          <header><div><small>02 · ALARM LOG</small><h3>경보·조치 이력 보고서</h3></div>
            <div className="mvp-report-dls">
              <DlButton count={rows.length} icon={FileSpreadsheet} onClick={() => downloadCsv(`coldguard_alarms_${fileTag}.csv`, alarmColumns, rows)}>경보 목록 CSV</DlButton>
              <DlButton count={actionRows.length} icon={FileSpreadsheet} onClick={() => downloadCsv(`coldguard_actions_${fileTag}.csv`, actionColumns, actionRows)}>조치 이력 CSV</DlButton>
            </div>
          </header>
          <p className="mvp-muted">경보마다 첫 조치까지·종결까지 걸린 시간, 마지막 조치, 오판·교체 요청 여부를 한 줄로 정리합니다. 조치 이력에는 교체 요청의 승인 결과·승인자도 들어갑니다.</p>
          <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>경보</th><th>분야</th><th>대상</th><th>상태</th><th>판정</th><th>점수</th><th>첫 조치까지</th><th>종결까지</th><th>마지막 조치</th></tr></thead>
            <tbody>{rows.slice(0, 8).map(r => <tr key={r.alarm_id}><td>{onOpenAlarm ? <button type="button" className="mvp-text-btn" title="경보 상세 열기" onClick={() => onOpenAlarm({alarm_id: r.alarm_id, domain: r.domain})}>#{r.alarm_id}</button> : `#${r.alarm_id}`}</td><td>{r.domain_label}</td><td>{r.target}</td><td>{r.status_label}</td><td>{r.decision_label}</td><td>{fmt(r.score, 3)}</td><td>{r.ack_min == null ? '—' : `${fmt(r.ack_min, 1)}분`}</td><td>{r.close_min == null ? '—' : `${fmt(r.close_min, 1)}분`}</td><td>{r.last_action || '—'}</td></tr>)}</tbody></table></div>
          {rows.length > 8 && <p className="mvp-muted">미리보기 8건 · 전체 {rows.length.toLocaleString('ko-KR')}건은 CSV나 엑셀로 내려받으세요.</p>}
        </article>

        {/* 3. 추세 */}
        <article className="mvp-report-card">
          <header><div><small>03 · TREND</small><h3>판정 점수 추세 + 추세선</h3></div>
            <div className="mvp-report-dls">
              <DlButton icon={ImageIcon} disabled={!trendPoints.length} onClick={() => downloadSvgAsPng(trendRef.current, `coldguard_trend_${trendRow?.alarm_id}_${stamp()}.png`)}>PNG</DlButton>
              <DlButton icon={FileSpreadsheet} disabled={!trendPoints.length} onClick={() => downloadCsv(`coldguard_trend_${trendRow?.alarm_id}_${stamp()}.csv`, trendColumns, trendPoints)}>CSV</DlButton>
            </div>
          </header>
          {trendCandidates.length ? <>
            <label className="mvp-report-inline">경보 선택<select value={trendRow?.alarm_id ?? ''} onChange={e => setTrendAlarmId(Number(e.target.value))}>
              {trendCandidates.map(r => <option key={r.alarm_id} value={r.alarm_id}>#{r.alarm_id} · {r.domain_label} · {r.target} · 점수 {fmt(r.score, 3)}</option>)}
            </select></label>
            {trendBusy ? <p className="mvp-muted">점수 추이를 불러오는 중…</p>
              : trendPoints.length >= 3 ? <>
                <TrendChart ref={trendRef} points={trendPoints} fit={trendFit} threshold={trendThreshold} title={`경보 #${trendRow?.alarm_id} 판정 점수 추세`}/>
                <div className="mvp-report-stats">
                  <span>기울기 <b>{fmt(trendFit ? trendFit.slope * 100 : null, 4)}</b> / 100 Row</span>
                  <span>R² <b>{fmt(trendFit?.r2, 3)}</b></span>
                  <span>관측 <b>{trendPoints.length}</b>개</span>
                  <span>{trendFit ? (trendFit.slope > 0 ? '점수가 오르는 중 (악화 방향)' : '점수가 내려가는 중') : '추세 계산 불가'}</span>
                </div>
              </> : <p className="mvp-muted">{trendDetail?.error || '이 경보는 점수 관측이 3개보다 적어 추세를 그릴 수 없습니다. 다른 경보를 고르세요.'}</p>}
          </> : <p className="mvp-muted">이 기간에 경보가 없어 추세를 그릴 수 없습니다.</p>}
        </article>

        {/* 4. 산점도 */}
        <article className="mvp-report-card">
          <header><div><small>04 · SCATTER</small><h3>하중-토크 산점도 (분야 구분)</h3></div>
            <div className="mvp-report-dls">
              <DlButton icon={ImageIcon} disabled={!scatter.points.length} onClick={() => downloadSvgAsPng(scatterRef.current, `coldguard_scatter_${fileTag}.png`)}>PNG</DlButton>
              <DlButton icon={FileSpreadsheet} disabled={!scatter.points.length} onClick={() => downloadCsv(`coldguard_scatter_${fileTag}.csv`, scatterColumns, scatter.points)}>CSV</DlButton>
            </div>
          </header>
          <label className="mvp-checkbox-label mvp-report-inline"><input type="checkbox" checked={scatterAll} onChange={e => setScatterAll(e.target.checked)}/><span>같은 코일의 다른 스탠드 값도 포함 (연한 점)</span></label>
          {scatter.points.length ? <>
            <ScatterChart ref={scatterRef} series={scatter.series} labels={L.DOMAIN_LABEL} title="하중-토크 산점도"/>
            <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>분야</th><th>점</th><th>기울기 (토크/하중)</th><th>상관계수 r</th><th>R²</th></tr></thead>
              <tbody>{scatter.series.map(s => <tr key={s.key}><td><i className="mvp-report-dot" style={{background: s.color}}/>{L.DOMAIN_LABEL[s.key]}</td><td>{s.points.length}</td><td>{fmt(s.fit?.slope, 4)}</td><td>{fmt(s.fit?.r, 3)}</td><td>{fmt(s.fit?.r2, 3)}</td></tr>)}</tbody></table></div>
            {data.scatter_alarms < rows.length && <p className="mvp-muted">산점도는 최신 경보 {data.scatter_alarms.toLocaleString('ko-KR')}건 기준입니다.</p>}
            <p className="mvp-muted">기획안 가정: 작업롤 이상은 하중과 토크가 함께 오르고(기울기·상관 큼), 베어링 이상은 하중은 그대로이고 토크만 오릅니다(점이 세로로 퍼짐).</p>
          </> : <p className="mvp-muted">판정 원본 측정값(하중·토크)이 있는 경보가 없습니다.</p>}
        </article>

        {/* 5. 오판 분석 */}
        <article className="mvp-report-card wide">
          <header><div><small>05 · FALSE ALARM</small><h3>오판 사유 분석</h3></div>
            <div className="mvp-report-dls">
              <DlButton count={falseAlarm.cases.length} icon={FileSpreadsheet} disabled={!falseAlarm.cases.length} onClick={() => downloadCsv(`coldguard_false_alarms_${fileTag}.csv`, falseColumns, falseAlarm.cases)}>오판 사례 CSV</DlButton>
            </div>
          </header>
          <p className="mvp-muted">'정상·오판'으로 처리된 경보의 사유를 모아, 어느 분야·스탠드에서 헛경보가 많은지 보여줍니다. 규칙·임계값을 고칠 때 근거로 씁니다.</p>
          {falseAlarm.cases.length ? <div className="mvp-report-split">
            <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>오판 사유</th><th>건수</th><th>비중</th></tr></thead>
              <tbody>{falseAlarm.reasons.slice(0, 8).map(r => <tr key={r.reason}><td>{r.reason}</td><td>{r.count}</td><td>{pct(r.count / falseAlarm.cases.length)}</td></tr>)}</tbody></table></div>
            <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>스탠드</th><th>경보</th><th>완료</th><th>오판</th><th>오판 비율</th></tr></thead>
              <tbody>{falseAlarm.byStand.map(r => <tr key={r.stand}><td>S{r.stand}</td><td>{r.alarms}</td><td>{r.closed}</td><td>{r.false_alarm}</td><td>{pct(r.ratio)}</td></tr>)}
                <tr className="mvp-report-total"><td>분야별</td><td colSpan="4">{falseAlarm.byDomain.map(d => `${L.DOMAIN_LABEL[d.domain]} ${d.count}`).join(' · ')}</td></tr></tbody></table></div>
          </div> : <p className="mvp-muted">이 기간에 '정상·오판'으로 처리된 경보가 없습니다.</p>}
        </article>

        {/* 6. 모델 버전 비교 */}
        <article className="mvp-report-card wide">
          <header><div><small>06 · MODEL</small><h3>모델(규칙 버전)별 비교</h3></div>
            <div className="mvp-report-dls">
              <DlButton count={models.length} icon={FileSpreadsheet} disabled={!models.length} onClick={() => downloadCsv(`coldguard_models_${fileTag}.csv`, modelColumns, models)}>모델 비교 CSV</DlButton>
            </div>
          </header>
          <p className="mvp-muted">같은 기간에 버전마다 경보가 얼마나 나왔고, 그중 오판이 얼마였는지 비교합니다. 새 모델을 운영에 올릴지(승격) 판단할 때 근거로 씁니다.</p>
          {models.length ? <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>분야</th><th>규칙 버전</th><th>모델</th><th>경보</th><th>1,000코일당</th><th>완료</th><th>오판 비율</th><th>교체 요청</th><th>첫 조치 중앙값</th><th>평균 점수</th></tr></thead>
            <tbody>{models.map(m => <tr key={`${m.domain}|${m.rule_version}|${m.is_active}`}><td>{m.domain_label}</td><td>{m.rule_version}{m.is_active && <span className="mvp-report-badge">운영 중</span>}</td><td>{m.model_name || '—'}</td><td>{m.alarms}</td><td>{fmt(m.per1000, 2)}</td><td>{m.closed}</td><td>{pct(m.false_ratio)}</td><td>{m.replaced}</td><td>{m.ack_med == null ? '—' : `${fmt(m.ack_med, 1)}분`}</td><td>{fmt(m.score_avg, 3)}</td></tr>)}</tbody></table></div>
            : <p className="mvp-muted">이 기간에 경보가 없습니다.</p>}
          {models.length > 0 && !multiVersion && <p className="mvp-muted">지금은 분야마다 한 버전의 경보만 있습니다. 모델을 바꾼 뒤 같은 구간을 재생하면 버전끼리 나란히 비교됩니다.</p>}
        </article>

        {/* 7. 롤 수명 */}
        <article className="mvp-report-card wide">
          <header><div><small>07 · ROLL LIFE</small><h3>롤 수명 · 교체 리포트</h3></div>
            <div className="mvp-report-dls">
              <DlButton count={rolls.length} icon={FileSpreadsheet} disabled={!rolls.length} onClick={() => downloadCsv(`coldguard_rolls_${fileTag}.csv`, rollColumns, rolls)}>롤 수명 CSV</DlButton>
            </div>
          </header>
          <p className="mvp-muted">경보가 난 작업롤마다 장착 후 사용량(코일·마일리지), 남은 코일(RUL), 첫 경보 시점, 교체 요청→승인까지 걸린 시간을 정리합니다. 남은 코일 {RUL_WARN}개 이하는 빨간색입니다.</p>
          {rolls.length ? <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>롤</th><th>스탠드</th><th>캠페인</th><th>장착 후 코일</th><th>마일리지</th><th>남은 코일</th><th>경보</th><th>첫 경보 시점</th><th>교체 요청·승인</th><th>요청→승인</th></tr></thead>
            <tbody>{rolls.slice(0, 12).map(r => <tr key={r.roll_id}><td>#{r.roll_id}</td><td>{r.stand ? `S${r.stand}` : '—'}</td><td>{r.roll_campaign}</td><td>{fmt(r.coils, 0)}</td><td>{r.mileage == null ? '—' : `${fmt(r.mileage, 1)}km`}</td><td className={r.rul != null && r.rul <= RUL_WARN ? 'mvp-report-warn' : ''}>{fmt(r.rul, 0)}</td><td>{r.alarms}</td><td>{r.first_alarm_coils == null ? '—' : `${r.first_alarm_coils}코일`}</td><td>{r.replace_requests} · {r.approved}</td><td>{r.approval_lead_min == null ? '—' : `${fmt(r.approval_lead_min, 1)}분`}</td></tr>)}</tbody></table></div>
            : <p className="mvp-muted">이 기간에 작업롤 경보가 없습니다.</p>}
          {rolls.length > 12 && <p className="mvp-muted">경보 많은 순 12개 · 전체 {rolls.length}개는 CSV나 엑셀로 내려받으세요.</p>}
        </article>
      </div>
    </>}
  </section>;
}
