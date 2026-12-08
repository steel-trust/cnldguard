// 분석 리포트 탭: 기존 API(경보 목록 · 경보 상세 · 판정 상세)만으로 만드는 4가지 산출물
//  1) 분야·스탠드별 요약 지표   2) 경보·조치 이력 보고서
//  3) 경보별 판정 점수 추세 + 추세선   4) 하중-토크 산점도 (분야 구분 + 회귀선)
// 내려받기: CSV(엑셀용 UTF-8 BOM) · PNG(차트) · 인쇄/PDF(브라우저 인쇄 창)
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Download, FileSpreadsheet, Image as ImageIcon, Printer, RefreshCw} from 'lucide-react';

const DOMAIN_COLORS = {workroll:'#4c9dff', bearing:'#ffad33', electrical:'#b48cff', reduction:'#2ec9a0'};
const DOMAIN_ORDER = ['workroll','bearing','electrical','reduction'];
const STANDS = ['1','2','3','4','5'];
const LIMIT_OPTIONS = [100, 200, 500];
const CONCURRENCY = 4;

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

/* ---------------- 데이터 불러오기 ---------------- */
async function loadReportData({api, domain, stand, limit, signal, onProgress}) {
  const alarms = [];
  let before = null, truncated = false;
  onProgress({phase: '경보 목록', done: 0, total: limit});
  while (alarms.length < limit) {
    const q = new URLSearchParams({limit: '100'});
    if (domain !== 'all') q.set('domain', domain);
    if (before != null) q.set('before', String(before));
    const v = await api(`/alarms?${q.toString()}`, {signal});
    const rows = Array.isArray(v?.items) ? v.items : Array.isArray(v?.alarms) ? v.alarms : [];
    for (const a of rows) if (stand === 'all' || standKey(a.stand) === stand) alarms.push(a);
    before = v?.next_before ?? null;
    onProgress({phase: '경보 목록', done: Math.min(alarms.length, limit), total: limit});
    if (!rows.length || before == null) break;
  }
  if (alarms.length > limit) { alarms.length = limit; truncated = true; }
  else if (before != null) truncated = true;

  onProgress({phase: '경보 상세 · 조치 이력', done: 0, total: alarms.length});
  const details = await mapLimit(alarms, CONCURRENCY, a => api(`/alarms/${a.alarm_id}`, {signal}),
    d => onProgress({phase: '경보 상세 · 조치 이력', done: d, total: alarms.length}), signal);

  const jobs = [];
  alarms.forEach((a, i) => {
    const jid = details[i]?.alarm?.latest?.judgment_id ?? a?.latest?.judgment_id;
    if (jid != null) jobs.push({i, jid});
  });
  onProgress({phase: '판정 근거 · 측정값', done: 0, total: jobs.length});
  const judgments = await mapLimit(jobs, CONCURRENCY, j => api(`/judgments/${j.jid}`, {signal}),
    d => onProgress({phase: '판정 근거 · 측정값', done: d, total: jobs.length}), signal);

  const records = alarms.map((a, i) => ({
    alarm: {...a, ...(details[i]?.alarm || {})},
    actions: Array.isArray(details[i]?.actions) ? details[i].actions : [],
    trend: Array.isArray(details[i]?.trend) ? details[i].trend : [],
    judgment: null,
  }));
  jobs.forEach((j, k) => { if (judgments[k]) records[j.i].judgment = judgments[k]; });
  return {records, truncated, loadedAt: new Date()};
}

/* ---------------- 지표 계산 ---------------- */
function buildAlarmRows(records, L) {
  return records.map(({alarm: a, actions, trend}) => {
    const acts = actions.slice().sort((x, y) => Date.parse(x.created_at) - Date.parse(y.created_at));
    const firstAct = acts[0];
    const closing = acts.find(x => x.action_type === 'resolve' || x.action_type === 'false_alarm');
    const last = acts[acts.length - 1];
    const s = a.summary || {};
    return {
      alarm_id: a.alarm_id,
      domain: a.domain,
      domain_label: L.DOMAIN_LABEL[a.domain] || a.domain || '',
      stand: standKey(a.stand),
      target: a.roll?.roll_id != null ? `롤 ${a.roll.roll_id}` : standKey(a.stand) ? `S${standKey(a.stand)}` : (a.group_key || ''),
      roll_id: a.roll?.roll_id ?? '',
      coils_since_install: num(a.roll?.coils_since_install),
      status: a.status,
      status_label: L.STATUS_LABEL[a.status] || a.status || '',
      decision_label: L.DECISION_LABEL[s.decision] || s.decision || '',
      score: num(s.score),
      prob: num(s.prob),
      model: s.model_name || '',
      rule_version: s.rule_version || '',
      first_sim: a.first?.sim_time || '',
      latest_sim: a.latest?.sim_time || '',
      created_at: a.created_at || '',
      ack_min: firstAct ? minutesBetween(a.created_at, firstAct.created_at) : null,
      close_min: closing ? minutesBetween(a.created_at, closing.created_at) : null,
      last_action: last ? (L.ACTION_LABEL[last.action_type] || last.action_type) : '',
      false_alarm: acts.some(x => x.action_type === 'false_alarm'),
      replaced: acts.some(x => x.action_type === 'replace_request'),
      action_count: acts.length,
      trend_n: trend.length,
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
function DlButton({icon: Icon = Download, children, ...props}) {
  return <button type="button" className="mvp-report-dl" {...props}><Icon size={15} aria-hidden="true"/>{children}</button>;
}

// domain·stand를 props로 받으면 화면 전체가 같이 쓰는 분야·스탠드 필터와 연동된다 (없으면 이 패널 혼자 관리)
export default function ReportsPanel({api, user, replay, labels, domain: domainProp, onDomainChange, stand: standProp, onStandChange, onOpenAlarm}) {
  const L = labels;
  const [domainLocal, setDomainLocal] = useState(() => {
    const ds = Array.isArray(user?.domains) ? user.domains : user?.domain ? [user.domain] : [];
    return ds.length === 1 ? ds[0] : 'all';
  });
  const [standLocal, setStandLocal] = useState('all');
  const domain = domainProp ?? domainLocal;
  const setDomain = onDomainChange ?? setDomainLocal;
  const stand = standProp ?? standLocal;
  const setStand = onStandChange ?? setStandLocal;
  const [limit, setLimit] = useState(200);
  const [data, setData] = useState(null);
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState('');
  const [trendAlarmId, setTrendAlarmId] = useState(null);
  const [scatterAll, setScatterAll] = useState(false);
  const controllerRef = useRef(null);
  const barRef = useRef(null), trendRef = useRef(null), scatterRef = useRef(null);

  const load = useCallback(async () => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setError(''); setProgress({phase: '준비', done: 0, total: 1});
    try {
      const result = await loadReportData({api, domain, stand, limit, signal: controller.signal, onProgress: setProgress});
      if (!controller.signal.aborted) { setData({...result, domain, stand, limit}); setTrendAlarmId(null); }
    } catch (e) {
      if (e?.name !== 'AbortError') setError(e?.message || '데이터를 불러오지 못했습니다.');
    } finally {
      if (controllerRef.current === controller) setProgress(null);
    }
  }, [api, domain, stand, limit]);

  useEffect(() => () => controllerRef.current?.abort(), []);

  const coils = useMemo(() => {
    const row = num(replay?.row_num), start = num(replay?.start_row);
    return row != null && start != null && row >= start ? row - start + 1 : null;
  }, [replay?.row_num, replay?.start_row]);

  const rows = useMemo(() => (data ? buildAlarmRows(data.records, L) : []), [data, L]);
  const summary = useMemo(() => buildSummary(rows, data?.truncated ? null : coils), [rows, coils, data?.truncated]);
  const actionRows = useMemo(() => (data ? data.records.flatMap(({alarm: a, actions}) => actions.map(x => ({
    alarm_id: a.alarm_id, domain_label: L.DOMAIN_LABEL[a.domain] || a.domain || '', stand: standKey(a.stand) || '',
    action: L.ACTION_LABEL[x.action_type] || x.action_type, username: x.username || '', created_at: x.created_at || '', note: x.reason || x.memo || '',
  }))) : []), [data, L]);

  // 판정 시점 분포 (작업롤: 장착 후 몇 번째 코일에서 경보가 났나)
  const timing = useMemo(() => {
    const vals = rows.filter(r => r.domain === 'workroll' && r.coils_since_install != null).map(r => r.coils_since_install);
    const buckets = [['1코일', v => v <= 1], ['2코일', v => v === 2], ['3코일', v => v === 3], ['4~5코일', v => v >= 4 && v <= 5], ['6코일 이상', v => v >= 6]];
    return {n: vals.length, within2: vals.length ? vals.filter(v => v <= 2).length / vals.length : null, buckets: buckets.map(([label, f]) => ({label, count: vals.filter(f).length}))};
  }, [rows]);

  // 추세: 관측이 3개 이상인 경보 중 선택
  const trendCandidates = useMemo(() => (data ? data.records.filter(r => r.trend.length >= 3)
    .sort((a, b) => (num(b.alarm.summary?.score) ?? -Infinity) - (num(a.alarm.summary?.score) ?? -Infinity)) : []), [data]);
  const trendRecord = trendCandidates.find(r => r.alarm.alarm_id === trendAlarmId) || trendCandidates[0] || null;
  const trendPoints = useMemo(() => (trendRecord ? trendRecord.trend.map((t, i) => ({x: num(t.row_num) ?? i + 1, y: num(t.score)})).filter(p => p.y != null) : []), [trendRecord]);
  const trendFit = useMemo(() => ols(trendPoints), [trendPoints]);
  const trendThreshold = num(trendRecord?.judgment?.judgment?.threshold);

  // 산점도: 판정 원본 측정값의 하중·토크
  const scatter = useMemo(() => {
    if (!data) return {series: [], points: []};
    const points = [];
    for (const {alarm: a, judgment} of data.records) {
      const raw = Array.isArray(judgment?.raw) ? judgment.raw : [];
      const st = standKey(a.stand);
      for (const x of raw) {
        const focus = st == null || standKey(x.stand) === st;
        if (!scatterAll && !focus) continue;
        const fx = num(x.force), ty = num(x.torque);
        if (fx == null || ty == null) continue;
        points.push({alarm_id: a.alarm_id, domain: a.domain, stand: standKey(x.stand), roll_id: x.roll_id ?? '', x: fx, y: ty, focus,
          row_num: judgment?.judgment?.row_num ?? '', sim_time: judgment?.judgment?.sim_time ?? ''});
      }
    }
    const series = DOMAIN_ORDER.map(d => {
      const pts = points.filter(p => p.domain === d);
      return {key: d, color: DOMAIN_COLORS[d], points: pts, fit: ols(pts)};
    }).filter(s => s.points.length);
    return {series, points, overall: ols(points)};
  }, [data, scatterAll]);

  // 오판(정상·오판 처리) 분석: 사유 · 분야 · 스탠드별
  const falseAlarm = useMemo(() => {
    if (!data) return {cases: [], reasons: [], byStand: [], byDomain: []};
    const cases = [];
    for (const {alarm: a, actions} of data.records) {
      const fa = actions.find(x => x.action_type === 'false_alarm');
      if (!fa) continue;
      cases.push({alarm_id: a.alarm_id, domain: a.domain, domain_label: L.DOMAIN_LABEL[a.domain] || a.domain || '', stand: standKey(a.stand),
        target: a.roll?.roll_id != null ? `롤 ${a.roll.roll_id}` : standKey(a.stand) ? `S${standKey(a.stand)}` : (a.group_key || ''),
        decision: L.DECISION_LABEL[a.summary?.decision] || a.summary?.decision || '', score: num(a.summary?.score), model: a.summary?.model_name || '',
        rule_version: a.summary?.rule_version || '', reason: (fa.reason || fa.memo || '').trim(), username: fa.username || '', created_at: fa.created_at || ''});
    }
    const reasonMap = new Map();
    for (const c of cases) { const k = c.reason.replace(/\s+/g, ' ') || '(사유 없음)'; reasonMap.set(k, (reasonMap.get(k) || 0) + 1); }
    const reasons = [...reasonMap.entries()].map(([reason, count]) => ({reason, count})).sort((a, b) => b.count - a.count);
    const byStand = STANDS.map(st => {
      const all = rows.filter(r => r.stand === st), closed = all.filter(r => r.status === 'done'), fa = cases.filter(c => c.stand === st);
      return {stand: st, alarms: all.length, closed: closed.length, false_alarm: fa.length, ratio: closed.length ? fa.length / closed.length : null};
    });
    const byDomain = DOMAIN_ORDER.map(d => ({domain: d, count: cases.filter(c => c.domain === d).length}));
    return {cases, reasons, byStand, byDomain};
  }, [data, rows, L]);

  const scopeText = data ? `${data.domain === 'all' ? '전체 분야' : L.DOMAIN_LABEL[data.domain]} · ${data.stand === 'all' ? '전체 스탠드' : `S${data.stand}`} · 최근 경보 ${rows.length}건${data.truncated ? ` (최대 ${data.limit}건까지만 조회)` : ''}` : '';
  const fileTag = data ? `${data.domain}_${data.stand === 'all' ? 'allstand' : `S${data.stand}`}_${stamp()}` : stamp();

  /* ----- 내려받기 ----- */
  const alarmColumns = [
    {label: '경보 ID', key: 'alarm_id'}, {label: '분야', key: 'domain_label'}, {label: '스탠드', value: r => (r.stand ? `S${r.stand}` : '')},
    {label: '대상', key: 'target'}, {label: '롤 ID', key: 'roll_id'}, {label: '장착 후 코일', key: 'coils_since_install'},
    {label: '상태', key: 'status_label'}, {label: '판정', key: 'decision_label'}, {label: '점수', value: r => round(r.score, 4)},
    {label: '확률', value: r => round(r.prob, 4)}, {label: '모델', key: 'model'}, {label: '규칙 버전', key: 'rule_version'},
    {label: '최초 발생(가상)', key: 'first_sim'}, {label: '최근 발생(가상)', key: 'latest_sim'}, {label: '경보 생성 시각', key: 'created_at'},
    {label: '첫 조치까지(분)', value: r => round(r.ack_min, 1)}, {label: '종결까지(분)', value: r => round(r.close_min, 1)},
    {label: '마지막 조치', key: 'last_action'}, {label: '정상·오판', value: r => (r.false_alarm ? 'Y' : '')},
    {label: '교체 요청', value: r => (r.replaced ? 'Y' : '')}, {label: '조치 횟수', key: 'action_count'},
  ];
  const actionColumns = [
    {label: '경보 ID', key: 'alarm_id'}, {label: '분야', key: 'domain_label'}, {label: '스탠드', value: r => (r.stand ? `S${r.stand}` : '')},
    {label: '조치', key: 'action'}, {label: '작업자', key: 'username'}, {label: '시각', key: 'created_at'}, {label: '메모·사유', key: 'note'},
  ];
  const summaryColumns = [
    {label: '분야', value: r => (r.key === 'all' ? '전체' : L.DOMAIN_LABEL[r.key])}, {label: '경보 수', key: 'count'},
    {label: '1,000코일당 경보', value: r => round(r.per1000, 2)}, {label: '미확인', key: 'open'}, {label: '조치 완료', key: 'closed'},
    {label: '정상·오판', key: 'false_alarm'}, {label: '오판 비율(완료 대비)', value: r => round(r.false_ratio, 4)},
    {label: '교체 요청', key: 'replaced'}, {label: '첫 조치까지 중앙값(분)', value: r => round(r.ack_med, 1)}, {label: '종결까지 중앙값(분)', value: r => round(r.close_med, 1)},
  ];

  const printReport = () => {
    const svg = ref => (ref.current ? exportSvgString(ref.current) : '');
    const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
    const table = (cols, rs) => `<table><thead><tr>${cols.map(c => `<th>${esc(c.label)}</th>`).join('')}</tr></thead><tbody>${rs.map(r => `<tr>${cols.map(c => `<td>${esc(typeof c.value === 'function' ? c.value(r) : r[c.key])}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>ColdGuard AI 분석 보고서</title><style>
      @page{size:A4;margin:14mm} body{font-family:Pretendard,"Malgun Gothic","Apple SD Gothic Neo",sans-serif;color:#1b2530;font-size:11pt;line-height:1.5}
      h1{font-size:18pt;margin:0 0 4px} h2{font-size:13pt;margin:22px 0 8px;border-bottom:1px solid #ccd5df;padding-bottom:4px} .meta{color:#5b6b7b;font-size:9.5pt}
      table{width:100%;border-collapse:collapse;font-size:9pt;margin:6px 0} th,td{border:1px solid #d5dde6;padding:4px 6px;text-align:left} th{background:#eef3f8}
      svg{width:100%;height:auto;display:block;margin:6px 0} .note{color:#5b6b7b;font-size:9pt} section{break-inside:avoid}
    </style></head><body>
      <h1>ColdGuard AI 분석 보고서</h1>
      <div class="meta">${esc(scopeText)} · 작성 ${esc(new Date().toLocaleString('ko-KR'))} · 작성자 ${esc(user?.username || '')}</div>
      <section><h2>1. 분야별 요약 지표</h2>${table(summaryColumns, summary)}
      <p class="note">1,000코일당 경보는 공통 재생 구간에서 처리된 코일 수(${coils ? coils.toLocaleString('ko-KR') : '—'}) 기준이며, 경보를 최대 조회 건수까지만 불러온 경우 계산하지 않습니다. 작업롤 경보 중 장착 후 2코일 이내 발생 비율: ${pct(timing.within2)} (n=${timing.n}).</p>
      ${svg(barRef)}</section>
      ${trendRecord ? `<section><h2>2. 판정 점수 추세 — 경보 #${esc(trendRecord.alarm.alarm_id)}</h2>${svg(trendRef)}<p class="note">추세선 기울기 ${fmt(trendFit ? trendFit.slope * 100 : null, 4)} / 100 Row · R² ${fmt(trendFit?.r2, 3)} · 관측 ${trendPoints.length}개</p></section>` : ''}
      ${scatter.points.length ? `<section><h2>3. 하중-토크 산점도</h2>${svg(scatterRef)}${table([{label: '분야', key: 'label'}, {label: '점 수', key: 'n'}, {label: '기울기', key: 'slope'}, {label: '상관계수 r', key: 'r'}, {label: 'R²', key: 'r2'}], scatter.series.map(s => ({label: L.DOMAIN_LABEL[s.key], n: s.points.length, slope: fmt(s.fit?.slope, 4), r: fmt(s.fit?.r, 3), r2: fmt(s.fit?.r2, 3)})))}<p class="note">경보가 발생한 코일의 판정 원본 측정값만 포함합니다(정상 코일 미포함).</p></section>` : ''}
      <section><h2>4. 경보·조치 이력 (최근 ${Math.min(rows.length, 40)}건)</h2>${table(alarmColumns.filter(c => ['경보 ID', '분야', '대상', '상태', '판정', '점수', '마지막 조치', '첫 조치까지(분)', '종결까지(분)'].includes(c.label)), rows.slice(0, 40))}</section>
      <p class="note">수치는 시뮬레이션 데이터 기준이며 실제 설비 성능을 뜻하지 않습니다.</p>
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

  const busy = progress != null;
  const progressPct = progress ? Math.round((progress.done / Math.max(1, progress.total)) * 100) : 0;
  const all = summary.find(s => s.key === 'all');

  return <section className="mvp-panel mvp-reports">
    <div className="mvp-panel-head">
      <div><span className="mvp-eyebrow">ANALYSIS · REPORTS</span><h2>분석 리포트</h2></div>
      {data && <div className="mvp-report-head-actions">
        <span className="mvp-muted">{data.loadedAt.toLocaleTimeString('ko-KR')} 기준</span>
        <DlButton icon={Printer} onClick={printReport} disabled={busy}>보고서 인쇄 · PDF</DlButton>
      </div>}
    </div>

    <form className="mvp-report-filters" onSubmit={e => { e.preventDefault(); if (!busy) load(); }}>
      <label>분야<select value={domain} onChange={e => setDomain(e.target.value)} disabled={busy}>
        <option value="all">전체 분야</option>{DOMAIN_ORDER.map(d => <option key={d} value={d}>{L.DOMAIN_LABEL[d]}</option>)}
      </select></label>
      <label>스탠드<select value={stand} onChange={e => setStand(e.target.value)} disabled={busy}>
        <option value="all">전체</option>{STANDS.map(s => <option key={s} value={s}>S{s}</option>)}
      </select></label>
      <label>범위<select value={limit} onChange={e => setLimit(Number(e.target.value))} disabled={busy}>
        {LIMIT_OPTIONS.map(n => <option key={n} value={n}>최근 경보 {n}건</option>)}
      </select></label>
      <button type="submit" className="mvp-report-load" disabled={busy}><RefreshCw size={15} aria-hidden="true"/>{data ? '다시 불러오기' : '데이터 불러오기'}</button>
      {busy && <button type="button" className="mvp-report-dl" onClick={() => controllerRef.current?.abort()}>취소</button>}
    </form>

    {busy && <div className="mvp-report-progress" role="status" aria-live="polite">
      <div><span>{progress.phase}</span><b>{progress.done.toLocaleString('ko-KR')} / {progress.total.toLocaleString('ko-KR')}</b></div>
      <div className="mvp-replay-track"><span style={{width: `${progressPct}%`}}/></div>
    </div>}
    {error && <div className="mvp-error">{error}</div>}

    {!data && !busy && <div className="mvp-report-empty">
      <b>분야 · 스탠드 · 범위를 고른 뒤 '데이터 불러오기'를 누르세요.</b>
      <p>경보 목록과 각 경보의 조치 이력 · 점수 추이 · 판정 근거를 모아 아래 4가지 리포트를 만듭니다. 경보 200건 기준 수십 초가 걸릴 수 있습니다.</p>
      <ul><li>분야·스탠드별 요약 지표 (표 · 막대 차트)</li><li>경보·조치 이력 보고서 (엑셀용 CSV)</li><li>경보별 판정 점수 추세 + 추세선</li><li>하중-토크 산점도 (분야 구분 + 회귀선)</li></ul>
    </div>}

    {data && <>
      <p className="mvp-report-scope">{scopeText}. 경보가 발생한 코일 기준 분석이며, 정상 코일 전체를 포함한 분석은 백엔드 조회 API가 추가되면 가능합니다.</p>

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
            <div><small>경보 수</small><b>{fmt(all?.count, 0)}</b></div>
            <div><small>1,000코일당 경보</small><b>{fmt(all?.per1000, 2)}</b><span>{coils ? `처리 ${coils.toLocaleString('ko-KR')}코일 기준` : '재생 위치 확인 필요'}{data.truncated ? ' · 일부만 조회되어 계산 안 함' : ''}</span></div>
            <div><small>오판 비율 (완료 대비)</small><b>{pct(all?.false_ratio)}</b><span>정상·오판 {fmt(all?.false_alarm, 0)}건</span></div>
            <div><small>작업롤 장착 후 2코일 내 경보</small><b>{pct(timing.within2)}</b><span>n={timing.n} · 기획안 목표: 2코일 이내</span></div>
            <div><small>첫 조치까지 (중앙값)</small><b>{all?.ack_med == null ? '—' : `${fmt(all.ack_med, 1)}분`}</b></div>
          </div>
          <div className="mvp-report-split">
            <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>분야</th><th>경보</th><th>1,000코일당</th><th>미확인</th><th>완료</th><th>오판 비율</th><th>교체 요청</th></tr></thead>
              <tbody>{summary.map(s => <tr key={s.key} className={s.key === 'all' ? 'mvp-report-total' : ''}><td>{s.key === 'all' ? '전체' : L.DOMAIN_LABEL[s.key]}</td><td>{s.count}</td><td>{fmt(s.per1000, 2)}</td><td>{s.open}</td><td>{s.closed}</td><td>{pct(s.false_ratio)}</td><td>{s.replaced}</td></tr>)}</tbody></table></div>
            <StandBarChart ref={barRef} rows={rows} labels={L.DOMAIN_LABEL}/>
          </div>
          {timing.n > 0 && <div className="mvp-report-timing"><small>작업롤 경보 판정 시점 (장착 후 코일 수)</small>
            <div>{timing.buckets.map(b => <span key={b.label} style={{'--w': `${timing.n ? (b.count / timing.n) * 100 : 0}%`}}><i/><em>{b.label}</em><b>{b.count}</b></span>)}</div></div>}
        </article>

        {/* 2. 경보·조치 이력 */}
        <article className="mvp-report-card wide">
          <header><div><small>02 · ALARM LOG</small><h3>경보·조치 이력 보고서</h3></div>
            <div className="mvp-report-dls">
              <DlButton icon={FileSpreadsheet} onClick={() => downloadCsv(`coldguard_alarms_${fileTag}.csv`, alarmColumns, rows)}>경보 목록 CSV ({rows.length})</DlButton>
              <DlButton icon={FileSpreadsheet} onClick={() => downloadCsv(`coldguard_actions_${fileTag}.csv`, actionColumns, actionRows)}>조치 이력 CSV ({actionRows.length})</DlButton>
            </div>
          </header>
          <p className="mvp-muted">경보마다 첫 조치까지·종결까지 걸린 시간, 마지막 조치, 오판·교체 요청 여부를 한 줄로 정리합니다. 엑셀에서 바로 열 수 있습니다.</p>
          <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>경보</th><th>분야</th><th>대상</th><th>상태</th><th>판정</th><th>점수</th><th>첫 조치까지</th><th>종결까지</th><th>마지막 조치</th></tr></thead>
            <tbody>{rows.slice(0, 8).map(r => <tr key={r.alarm_id}><td>{onOpenAlarm ? <button type="button" className="mvp-text-btn" title="경보 상세 열기" onClick={() => onOpenAlarm({alarm_id: r.alarm_id, domain: r.domain})}>#{r.alarm_id}</button> : `#${r.alarm_id}`}</td><td>{r.domain_label}</td><td>{r.target || '—'}</td><td>{r.status_label}</td><td>{r.decision_label || '—'}</td><td>{fmt(r.score, 3)}</td><td>{r.ack_min == null ? '—' : `${fmt(r.ack_min, 1)}분`}</td><td>{r.close_min == null ? '—' : `${fmt(r.close_min, 1)}분`}</td><td>{r.last_action || '—'}</td></tr>)}</tbody></table></div>
          {rows.length > 8 && <p className="mvp-muted">미리보기 8건 · 전체 {rows.length}건은 CSV로 내려받으세요.</p>}
        </article>

        {/* 3. 추세 */}
        <article className="mvp-report-card">
          <header><div><small>03 · TREND</small><h3>판정 점수 추세 + 추세선</h3></div>
            <div className="mvp-report-dls">
              <DlButton icon={ImageIcon} disabled={!trendRecord} onClick={() => downloadSvgAsPng(trendRef.current, `coldguard_trend_${trendRecord?.alarm.alarm_id}_${stamp()}.png`)}>PNG</DlButton>
              <DlButton icon={FileSpreadsheet} disabled={!trendRecord} onClick={() => downloadCsv(`coldguard_trend_${trendRecord?.alarm.alarm_id}_${stamp()}.csv`,
                [{label: 'Row', key: 'x'}, {label: '판정 점수', value: p => round(p.y, 5)}, {label: '추세선 값', value: p => (trendFit ? round(trendFit.slope * p.x + trendFit.intercept, 5) : '')}], trendPoints)}>CSV</DlButton>
            </div>
          </header>
          {trendCandidates.length ? <>
            <label className="mvp-report-inline">경보 선택<select value={trendRecord?.alarm.alarm_id ?? ''} onChange={e => setTrendAlarmId(Number(e.target.value))}>
              {trendCandidates.slice(0, 60).map(r => <option key={r.alarm.alarm_id} value={r.alarm.alarm_id}>#{r.alarm.alarm_id} · {L.DOMAIN_LABEL[r.alarm.domain] || r.alarm.domain} · {r.alarm.roll?.roll_id != null ? `롤 ${r.alarm.roll.roll_id}` : standKey(r.alarm.stand) ? `S${standKey(r.alarm.stand)}` : (r.alarm.group_key || '')} · 관측 {r.trend.length}</option>)}
            </select></label>
            <TrendChart ref={trendRef} points={trendPoints} fit={trendFit} threshold={trendThreshold} title={`경보 #${trendRecord?.alarm.alarm_id} 판정 점수 추세`}/>
            <div className="mvp-report-stats">
              <span>기울기 <b>{fmt(trendFit ? trendFit.slope * 100 : null, 4)}</b> / 100 Row</span>
              <span>R² <b>{fmt(trendFit?.r2, 3)}</b></span>
              <span>관측 <b>{trendPoints.length}</b>개</span>
              <span>{trendFit ? (trendFit.slope > 0 ? '점수가 오르는 중 (악화 방향)' : '점수가 내려가는 중') : '추세 계산 불가'}</span>
            </div>
          </> : <p className="mvp-muted">점수 관측이 3개 이상인 경보가 없어 추세를 그릴 수 없습니다.</p>}
        </article>

        {/* 4. 산점도 */}
        <article className="mvp-report-card">
          <header><div><small>04 · SCATTER</small><h3>하중-토크 산점도 (분야 구분)</h3></div>
            <div className="mvp-report-dls">
              <DlButton icon={ImageIcon} disabled={!scatter.points.length} onClick={() => downloadSvgAsPng(scatterRef.current, `coldguard_scatter_${fileTag}.png`)}>PNG</DlButton>
              <DlButton icon={FileSpreadsheet} disabled={!scatter.points.length} onClick={() => downloadCsv(`coldguard_scatter_${fileTag}.csv`,
                [{label: '경보 ID', key: 'alarm_id'}, {label: '분야', value: p => L.DOMAIN_LABEL[p.domain] || p.domain}, {label: '스탠드', value: p => (p.stand ? `S${p.stand}` : '')},
                  {label: '롤 ID', key: 'roll_id'}, {label: 'Row', key: 'row_num'}, {label: '가상 시각', key: 'sim_time'}, {label: '하중', key: 'x'}, {label: '토크', key: 'y'}, {label: '경보 스탠드', value: p => (p.focus ? 'Y' : '')}], scatter.points)}>CSV</DlButton>
            </div>
          </header>
          <label className="mvp-checkbox-label mvp-report-inline"><input type="checkbox" checked={scatterAll} onChange={e => setScatterAll(e.target.checked)}/><span>같은 코일의 다른 스탠드 값도 포함 (연한 점)</span></label>
          {scatter.points.length ? <>
            <ScatterChart ref={scatterRef} series={scatter.series} labels={L.DOMAIN_LABEL} title="하중-토크 산점도"/>
            <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>분야</th><th>점</th><th>기울기 (토크/하중)</th><th>상관계수 r</th><th>R²</th></tr></thead>
              <tbody>{scatter.series.map(s => <tr key={s.key}><td><i className="mvp-report-dot" style={{background: s.color}}/>{L.DOMAIN_LABEL[s.key]}</td><td>{s.points.length}</td><td>{fmt(s.fit?.slope, 4)}</td><td>{fmt(s.fit?.r, 3)}</td><td>{fmt(s.fit?.r2, 3)}</td></tr>)}</tbody></table></div>
            <p className="mvp-muted">기획안 가정: 작업롤 이상은 하중과 토크가 함께 오르고(기울기·상관 큼), 베어링 이상은 하중은 그대로이고 토크만 오릅니다(점이 세로로 퍼짐).</p>
          </> : <p className="mvp-muted">판정 원본 측정값(하중·토크)이 있는 경보가 없습니다.</p>}
        </article>

        {/* 5. 오판 분석 */}
        <article className="mvp-report-card wide">
          <header><div><small>05 · FALSE ALARM</small><h3>오판 사유 분석</h3></div>
            <div className="mvp-report-dls">
              <DlButton icon={FileSpreadsheet} disabled={!falseAlarm.cases.length} onClick={() => downloadCsv(`coldguard_false_alarms_${fileTag}.csv`,
                [{label: '경보 ID', key: 'alarm_id'}, {label: '분야', key: 'domain_label'}, {label: '스탠드', value: c => (c.stand ? `S${c.stand}` : '')}, {label: '대상', key: 'target'},
                  {label: '판정', key: 'decision'}, {label: '점수', value: c => round(c.score, 4)}, {label: '모델', key: 'model'}, {label: '규칙 버전', key: 'rule_version'},
                  {label: '오판 사유', key: 'reason'}, {label: '처리자', key: 'username'}, {label: '처리 시각', key: 'created_at'}], falseAlarm.cases)}>오판 사례 CSV ({falseAlarm.cases.length})</DlButton>
            </div>
          </header>
          <p className="mvp-muted">'정상·오판'으로 처리된 경보의 사유를 모아, 어느 분야·스탠드에서 헛경보가 많은지 보여줍니다. 규칙·임계값을 고칠 때 근거로 씁니다.</p>
          {falseAlarm.cases.length ? <div className="mvp-report-split">
            <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>오판 사유</th><th>건수</th><th>비중</th></tr></thead>
              <tbody>{falseAlarm.reasons.slice(0, 8).map(r => <tr key={r.reason}><td>{r.reason}</td><td>{r.count}</td><td>{pct(r.count / falseAlarm.cases.length)}</td></tr>)}</tbody></table></div>
            <div className="mvp-table-wrap"><table className="mvp-table"><thead><tr><th>스탠드</th><th>경보</th><th>완료</th><th>오판</th><th>오판 비율</th></tr></thead>
              <tbody>{falseAlarm.byStand.map(r => <tr key={r.stand}><td>S{r.stand}</td><td>{r.alarms}</td><td>{r.closed}</td><td>{r.false_alarm}</td><td>{pct(r.ratio)}</td></tr>)}
                <tr className="mvp-report-total"><td>분야별</td><td colSpan="4">{falseAlarm.byDomain.map(d => `${L.DOMAIN_LABEL[d.domain]} ${d.count}`).join(' · ')}</td></tr></tbody></table></div>
          </div> : <p className="mvp-muted">불러온 범위에 '정상·오판'으로 처리된 경보가 없습니다.</p>}
        </article>
      </div>
    </>}
  </section>;
}
