import React, {useEffect, useRef, useState} from 'react';
import {Download, Film, ScanLine, Square} from 'lucide-react';

// 영상으로 AI 검사: 내 PC의 영상 파일을 골라 재생하면서 프레임을 CAM-AI(/api/cam-ai/detect)에 보내 선형 긁힘을 찾는다.
//  - 실시간 검사: 재생 중인 화면을 응답이 오는 대로 계속 보낸다 (서버 속도만큼, 보통 0.3~0.6초마다 1장)
//  - 간격 검사: 영상 처음부터 '간격(초)'마다 멈춰 1장씩 검사해서 개수를 센다
//    → 사진을 2초에 1장씩 흘린 검수 영상이면 간격 2초·시작 0초로 두면 사진 1장당 정확히 1번 검사된다
// 영상은 서버에 올리지 않는다 (브라우저에서 프레임만 JPG로 잘라 보냄). 결과는 CSV로 저장할 수 있다.
const DETECT_URL = '/api/cam-ai/detect';
const fmtT = t => `${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(1).padStart(4, '0')}`;

async function grab(video, canvas) {
  const w = video.videoWidth, h = video.videoHeight;
  canvas.width = w; canvas.height = h;
  canvas.getContext('2d').drawImage(video, 0, 0, w, h);
  const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.95));
  const fd = new FormData();
  fd.append('image', blob, 'frame.jpg');
  const r = await fetch(DETECT_URL, {method: 'POST', body: fd, credentials: 'include', cache: 'no-store'});
  const v = await r.json().catch(() => null);
  if (!r.ok) throw new Error(v?.detail || `요청 실패 (HTTP ${r.status})`);
  return v;
}

function drawResult(target, source, result) {
  if (!target || !source || !result) return;
  target.width = source.width; target.height = source.height;
  const g = target.getContext('2d');
  g.drawImage(source, 0, 0);
  const lw = Math.max(2, Math.round(source.width / 200));
  g.lineWidth = lw; g.strokeStyle = '#ffd600'; g.font = `700 ${Math.max(11, Math.round(source.width / 30))}px sans-serif`;
  for (const b of result.boxes) {
    g.strokeRect(b.x1, b.y1, b.x2 - b.x1, b.y2 - b.y1);
    const label = `${Math.round(b.score * 100)}%`;
    const tw = g.measureText(label).width + 8, th = Math.max(14, Math.round(source.width / 24));
    const lx = Math.min(b.x2 + 3, source.width - tw), ly = Math.max(0, b.y1);
    g.fillStyle = '#ffd600'; g.fillRect(lx, ly, tw, th);
    g.fillStyle = '#0a0e14'; g.fillText(label, lx + 4, ly + th - 4);
  }
}

const seek = (video, t) => new Promise(res => {
  const done = () => { video.removeEventListener('seeked', done); res(); };
  video.addEventListener('seeked', done);
  video.currentTime = t;
});

export default function CamAiVideo({ready}) {
  const videoRef = useRef(null);
  const grabRef = useRef(null);      // 보낸 프레임 (보이지 않음)
  const viewRef = useRef(null);      // 결과 그림
  const liveRef = useRef(false);
  const stopRef = useRef(false);
  const [src, setSrc] = useState('');
  const [name, setName] = useState('');
  const [live, setLive] = useState(false);
  const [liveStat, setLiveStat] = useState({frames: 0, hit: 0, boxes: 0, ms: null});
  const [last, setLast] = useState(null);
  const [step, setStep] = useState(2);
  const [offset, setOffset] = useState(0);
  const [scan, setScan] = useState(null);   // {running, done, total, rows:[]}
  const [error, setError] = useState('');

  useEffect(() => () => { liveRef.current = false; stopRef.current = true; if (src) URL.revokeObjectURL(src); }, [src]);

  function onFile(e) {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    liveRef.current = false; stopRef.current = true;
    setLive(false); setScan(null); setLast(null); setError('');
    setLiveStat({frames: 0, hit: 0, boxes: 0, ms: null});
    setName(f.name); setSrc(URL.createObjectURL(f));
  }

  async function liveLoop() {
    const v = videoRef.current;
    while (liveRef.current && v) {
      if (v.paused || v.ended || v.readyState < 2) { await new Promise(r => setTimeout(r, 150)); continue; }
      const t = v.currentTime;
      try {
        const res = await grab(v, grabRef.current);
        drawResult(viewRef.current, grabRef.current, res);
        setLast({t, ...res});
        setLiveStat(s => ({frames: s.frames + 1, hit: s.hit + (res.boxes.length ? 1 : 0), boxes: s.boxes + res.boxes.length, ms: res.ms}));
      } catch (err) { setError(err.message); liveRef.current = false; setLive(false); }
    }
  }

  function toggleLive() {
    if (live) { liveRef.current = false; setLive(false); return; }
    setError(''); liveRef.current = true; setLive(true);
    videoRef.current?.play().catch(() => {});
    liveLoop();
  }

  async function runScan() {
    const v = videoRef.current;
    if (!v || !(v.duration > 0)) return;
    liveRef.current = false; setLive(false); v.pause();
    stopRef.current = false; setError('');
    const st = Math.max(0.1, Number(step) || 2), off = Math.max(0, Number(offset) || 0);
    const times = [];
    for (let t = off; t < v.duration - 0.01; t += st) times.push(Math.round(t * 1000) / 1000);
    const rows = [];
    setScan({running: true, done: 0, total: times.length, rows});
    for (const t of times) {
      if (stopRef.current) break;
      await seek(v, t);
      try {
        const res = await grab(v, grabRef.current);
        drawResult(viewRef.current, grabRef.current, res);
        setLast({t, ...res});
        rows.push({t, n: res.boxes.length, top: res.boxes[0]?.score ?? null, boxes: res.boxes});
        setScan({running: true, done: rows.length, total: times.length, rows: [...rows]});
      } catch (err) { setError(err.message); break; }
    }
    setScan(s => ({...s, running: false}));
  }

  async function showRow(r) {
    const v = videoRef.current;
    if (!v || scan?.running) return;
    v.pause(); await seek(v, r.t);
    // 저장된 결과를 그 프레임 위에 다시 그린다
    const c = grabRef.current; c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    drawResult(viewRef.current, c, {boxes: r.boxes});
    setLast({t: r.t, boxes: r.boxes});
  }

  function saveCsv() {
    if (!scan?.rows?.length) return;
    const lines = ['순서,영상시각,초,AI_긁힘상자,최고점수,상자(x1 y1 x2 y2 점수)'];
    scan.rows.forEach((r, i) => lines.push([i + 1, fmtT(r.t), r.t, r.n, r.top ?? '',
      `"${r.boxes.map(b => `${b.x1} ${b.y1} ${b.x2} ${b.y2} ${b.score}`).join(' | ')}"`].join(',')));
    const blob = new Blob(['﻿' + lines.join('\n')], {type: 'text/csv'});
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `${name.replace(/\.[^.]+$/, '') || 'video'}_ai_scan.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  const rows = scan?.rows || [];
  const hitRows = rows.filter(r => r.n > 0).length;
  const boxSum = rows.reduce((s, r) => s + r.n, 0);

  return <div className="cg-camai cg-camai-video">
    <div className="cg-camai-head">
      <div>
        <b>영상으로 AI 검사 · 선형 긁힘</b>
        <small>{ready ? '내 PC의 영상 파일을 골라 재생하면서 프레임을 AI 서버로 보내 검사합니다 (영상은 업로드하지 않음)' : 'AI 서버가 꺼져 있습니다 (docker compose --profile cam up -d)'}</small>
      </div>
      <label className={'cg-btn sm' + (ready && !scan?.running ? '' : ' disabled')}>
        <Film size={14} aria-hidden="true"/>영상 선택
        <input type="file" accept="video/*" hidden disabled={!ready || scan?.running} onChange={onFile}/>
      </label>
    </div>
    {error && <div className="mvp-error" role="alert">{error}</div>}
    {src && <>
      <div className="cg-camai-tools">
        <button type="button" className={'cg-btn sm' + (live ? ' active' : '')} onClick={toggleLive} disabled={scan?.running}>
          {live ? <Square size={14} aria-hidden="true"/> : <ScanLine size={14} aria-hidden="true"/>}{live ? '실시간 검사 끄기' : '실시간 검사 켜기'}
        </button>
        <span className="cg-camai-sep"/>
        <label>간격 <input type="number" min="0.1" step="0.1" value={step} onChange={e => setStep(e.target.value)} disabled={scan?.running}/>초</label>
        <label>시작 <input type="number" min="0" step="0.1" value={offset} onChange={e => setOffset(e.target.value)} disabled={scan?.running}/>초</label>
        {scan?.running
          ? <button type="button" className="cg-btn sm" onClick={() => { stopRef.current = true; }}><Square size={14} aria-hidden="true"/>멈춤 ({scan.done}/{scan.total})</button>
          : <button type="button" className="cg-btn sm" onClick={runScan}><ScanLine size={14} aria-hidden="true"/>간격 검사 (처음부터 끝까지)</button>}
        {rows.length > 0 && !scan?.running && <button type="button" className="cg-btn sm" onClick={saveCsv}><Download size={14} aria-hidden="true"/>CSV 저장</button>}
      </div>
      <div className="cg-camai-vgrid">
        <div>
          <small className="cg-camai-cap">{name}</small>
          <video ref={videoRef} src={src} controls muted playsInline preload="auto"/>
        </div>
        <div>
          <small className="cg-camai-cap">AI가 마지막으로 본 프레임 {last ? `· ${fmtT(last.t)} · 긁힘 ${last.boxes.length}곳` : ''}</small>
          <canvas ref={viewRef} className="cg-camai-canvas"/>
          <canvas ref={grabRef} hidden/>
        </div>
      </div>
      <div className="cg-camai-stats">
        <div><small>실시간 검사</small><b>{liveStat.frames}장 검사 · 긁힘 프레임 {liveStat.hit}장</b>
          <span>상자 합계 {liveStat.boxes}개{liveStat.ms != null ? ` · 1장 ${liveStat.ms}ms` : ''} · 흐르는 영상이라 같은 긁힘이 여러 번 셀 수 있음</span></div>
        <div><small>간격 검사 {scan ? `(${scan.done}/${scan.total})` : ''}</small><b>{rows.length ? `${rows.length}장 중 긁힘 ${hitRows}장` : '—'}</b>
          <span>{rows.length ? `AI 상자 합계 ${boxSum}개 · 간격 ${step}초 · 시작 ${offset}초` : '간격 2초·시작 0초면 2초에 1장씩 흐르는 검수 영상의 사진마다 1번씩 검사'}</span></div>
      </div>
      {rows.length > 0 && <div className="cg-camai-table">
        <table>
          <thead><tr><th>#</th><th>시각</th><th>긁힘</th><th>최고 점수</th></tr></thead>
          <tbody>{rows.map((r, i) => <tr key={i} className={r.n ? 'hit' : ''} onClick={() => showRow(r)} title="눌러서 이 프레임 보기">
            <td>{i + 1}</td><td>{fmtT(r.t)}</td><td>{r.n}</td><td>{r.top != null ? `${Math.round(r.top * 100)}%` : '—'}</td>
          </tr>)}</tbody>
        </table>
      </div>}
    </>}
  </div>;
}
