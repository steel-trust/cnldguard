// 스탠드 카메라 패널: 3D 디지털 트윈의 스탠드 근접 시점(카메라) + 브라우저 CV 가동 감지
//
// 영상  : StandScene3D variant='camera' — 대시보드와 같은 3D 모델을 선택한 스탠드 앞 카메라 위치에서 그린다.
//         재생이 멈추면 설비도 멈추고, 모델이 '점검'으로 판정한 코일은 불량이 겉모습으로 보인다.
// CV    : 카메라 화면을 초당 5번 320×180으로 줄여 cvLite.js(OpenCV와 같은 연산)로 분석한다.
//         회색조 → 블러 → ROI → 이전 프레임과 차분 → 임계값 → 바뀐 화소 비율 → 중앙값 → 히스테리시스
//         판정이 바뀔 때만 서버에 기록한다 (tcm.camera_status).
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {AlertTriangle, Camera} from 'lucide-react';
import StandScene3D from './StandScene3D.jsx';
import {MotionDetector, DEFAULT_PARAMS} from './cvLite.js';
import './cameraPanel.css';

const CV_W = 320, CV_H = 180, CV_FPS = 5;
// 3D 카메라 화면 기준 보정값: 렌더링 화면에는 센서 노이즈가 없어 화소 임계값을 10으로 낮춘다
// (5개 스탠드·불량 4종·재생/정지 전 조합에서 가동 0.020 이상, 정지 0.000 — cam/README.md)
const CV_PARAMS = {pixel_threshold: 10};
const ON = DEFAULT_PARAMS.threshold, OFF = DEFAULT_PARAMS.off_threshold;

const STATE_META = {
  running: {label: '가동 중', cls: 'ok', desc: '프레임 변화 감지 — 롤·판이 움직임'},
  stopped: {label: '정지', cls: 'warn', desc: '프레임 변화 없음 — 설비 멈춤'},
  no_signal: {label: '신호 없음', cls: 'off', desc: '영상 대기 중'},
};
export const DEFECT_META = [
  ['workroll', '작업롤', '롤 표면 손상'],
  ['bearing', '베어링', '축받이 과열·진동'],
  ['electrical', '전기', '제어반 경고·스파크'],
  ['reduction', '압하', '판 물결(두께 불균일)'],
];

function drawGray(canvas, roi) {
  if (!canvas || !roi) return;
  if (canvas.width !== roi.w) { canvas.width = roi.w; canvas.height = roi.h; }
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(roi.w, roi.h);
  for (let i = 0, p = 0; i < roi.data.length; i++, p += 4) { const v = roi.data[i]; img.data[p] = v; img.data[p + 1] = v; img.data[p + 2] = v; img.data[p + 3] = 255; }
  ctx.putImageData(img, 0, 0);
}

function drawMask(canvas, mask, roi) {
  if (!canvas || !roi) return;
  if (canvas.width !== roi.w) { canvas.width = roi.w; canvas.height = roi.h; }
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(roi.w, roi.h);
  for (let i = 0, p = 0; i < roi.w * roi.h; i++, p += 4) {
    const on = mask && mask[i];
    img.data[p] = on ? 56 : 10; img.data[p + 1] = on ? 224 : 16; img.data[p + 2] = on ? 255 : 24; img.data[p + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}

/** 카메라 프레임을 받아 CV 판정. onChange(state, score)는 판정이 바뀔 때만 */
function useCameraCV(standKey, onChange) {
  const det = useRef(null), small = useRef(null), last = useRef(0), hist = useRef([]);
  const roiCanvas = useRef(null), maskCanvas = useRef(null), changeRef = useRef(onChange);
  changeRef.current = onChange;
  if (!det.current) det.current = new MotionDetector(CV_FPS, CV_PARAMS);
  const [cv, setCv] = useState({state: 'no_signal', raw: 0, score: 0, pending: null, progress: 0, history: []});
  useEffect(() => { det.current.reset(); hist.current = []; }, [standKey]);

  const onFrame = useCallback((canvas, meta) => {
    if (meta.switched) { det.current.reset(); hist.current = []; }      // 다른 스탠드 카메라 = 새 영상
    if (meta.now - last.current < 1000 / CV_FPS - 2) return;
    last.current = meta.now;
    if (!small.current) {
      const c = document.createElement('canvas'); c.width = CV_W; c.height = CV_H;
      small.current = c.getContext('2d', {willReadFrequently: true});
    }
    small.current.drawImage(canvas, 0, 0, CV_W, CV_H);
    const r = det.current.update(small.current.getImageData(0, 0, CV_W, CV_H).data, CV_W, CV_H);
    drawGray(roiCanvas.current, r.roi);
    drawMask(maskCanvas.current, r.mask, r.roi);
    hist.current = [...hist.current.slice(-59), r.raw];
    setCv({state: r.state, raw: r.raw, score: r.score, pending: r.pending, progress: r.pendingProgress, history: hist.current});
    if (r.changed) changeRef.current?.(meta.stand, r.state, r.score);
  }, []);
  return {cv, onFrame, roiCanvas, maskCanvas};
}

function Sparkline({values}) {
  const W = 260, H = 64, top = Math.max(0.06, ...values) * 1.1;
  const y = v => H - 4 - (v / top) * (H - 8);
  const pts = values.map((v, i) => `${(i / 59) * W},${y(v).toFixed(1)}`).join(' ');
  return <svg className="cgcam-spark" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="프레임 변화량 최근 12초">
    <line x1="0" x2={W} y1={y(ON)} y2={y(ON)} className="on"/>
    <line x1="0" x2={W} y1={y(OFF)} y2={y(OFF)} className="off"/>
    {values.length > 1 && <polyline points={pts} fill="none"/>}
  </svg>;
}

export default function CameraPanel({selectedStand = 'S1', onSelectStand, standDefects, row, simTime, running, connected, playSpeed = 1,
  stands = [], cameras = [], onCvChange, embedded = false, onOpenFull}) {
  const standNo = Number(String(selectedStand).slice(1)) || 1;
  const {cv, onFrame, roiCanvas, maskCanvas} = useCameraCV(selectedStand, onCvChange);
  const meta = STATE_META[cv.state] || STATE_META.no_signal;
  const fx = standDefects?.[selectedStand] || {};
  const active = DEFECT_META.filter(([k]) => (fx[k] || 0) > 0);
  const dbCam = cameras.find(c => c.stand === standNo);

  const video = <div className="cgcam-video">
    <StandScene3D variant="camera" cameraStand={selectedStand} defects={standDefects} onFrame={onFrame}
      stands={stands} selected={selectedStand} running={running} connected={connected} playSpeed={playSpeed}/>
    <div className="cgcam-hud top"><span>{`CAM-0${standNo} · S${standNo} 스탠드`}</span><span className="rec"><i/>LIVE</span></div>
    <div className="cgcam-hud bottom"><span>{row != null ? `COIL ${String(row).padStart(5, '0')}` : 'COIL —'}</span><span>{simTime ? String(simTime).slice(0, 16).replace('T', ' ') : ''}</span></div>
    {active.length > 0 && <div className="cgcam-alerts" role="status">
      {active.map(([k, label, desc]) => <span key={k} className={`cgcam-alert ${k}`}><AlertTriangle size={14}/>{`${label} 이상 판정 · ${desc}`}</span>)}
    </div>}
  </div>;

  const chips = <div className="cgcam-stands" role="group" aria-label="스탠드 카메라 선택">
    {[1, 2, 3, 4, 5].map(n => {
      const key = `S${n}`, f = standDefects?.[key] || {}, on = n === standNo;
      const flags = DEFECT_META.filter(([k]) => (f[k] || 0) > 0 && k !== 'reduction');
      return <button type="button" key={key} className={on ? 'active' : ''} aria-pressed={on} onClick={() => onSelectStand?.(key)}>
        <b>{key}</b>
        <span>{flags.length ? flags.map(([k, label]) => <em key={k} className={k}>{label}</em>) : (f.reduction > 0 ? <em className="reduction">압하</em> : <small>정상</small>)}</span>
      </button>;
    })}
  </div>;

  const cvState = <div className={`cgcam-state ${meta.cls}`}>
    <div><small>CV 가동 감지 (브라우저)</small><b>{meta.label}</b><span>{meta.desc}</span></div>
    <div className="cgcam-ratio"><small>변화량 / 기준</small><b>{cv.score.toFixed(4)} <i>/ {ON}</i></b></div>
    {cv.pending && <div className="cgcam-pending"><span style={{width: `${Math.round(cv.progress * 100)}%`}}/><small>{`${STATE_META[cv.pending]?.label || cv.pending} 확인 중`}</small></div>}
  </div>;

  if (embedded) {
    return <div className="cgcam embedded">
      <div className="cgcam-bar">
        <span><Camera size={15} aria-hidden="true"/> {`설비 카메라 · CAM-0${standNo}`}</span>
        {onOpenFull && <button type="button" className="mvp-text-btn" onClick={onOpenFull}>CV 분석 보기 →</button>}
      </div>
      {video}
      {chips}
      {cvState}
    </div>;
  }

  return <section className="mvp-panel cgcam">
    <div className="mvp-panel-head">
      <div>
        <span className="mvp-eyebrow">STAND CAMERA · CV MOTION DETECTION</span>
        <h2>스탠드 카메라와 영상 분석 가동 감지</h2>
      </div>
      <span className={`mvp-cam-badge ${meta.cls}`}>{meta.label}</span>
    </div>
    <div className="cgcam-grid">
      <div className="cgcam-main">{video}{chips}</div>
      <aside className="cgcam-side" aria-label="CV 분석 과정">
        {cvState}
        <div className="cgcam-card">
          <small>분석 화면 (320×180, 초당 5회)</small>
          <div className="cgcam-views">
            <figure><canvas ref={roiCanvas} width={CV_W} height={CV_H}/><figcaption>① 회색조 + 블러 (감지 영역)</figcaption></figure>
            <figure><canvas ref={maskCanvas} width={CV_W} height={CV_H}/><figcaption>② 이전 프레임과 차이 &gt; {CV_PARAMS.pixel_threshold}</figcaption></figure>
          </div>
        </div>
        <div className="cgcam-card">
          <small>③ 바뀐 화소 비율 (최근 12초) · 켜짐 {ON} / 꺼짐 {OFF}</small>
          <Sparkline values={cv.history}/>
          <p>최근 7번의 중앙값이 켜짐 기준을 0.5초 넘으면 가동, 꺼짐 기준 아래로 1.5초 있으면 정지로 확정합니다. 판정이 바뀔 때만 서버에 기록합니다.</p>
        </div>
        <div className="cgcam-card db">
          <small>서버 기록 (camera_status)</small>
          <b>{STATE_META[dbCam?.state]?.label || '—'}</b>
          <span>{dbCam?.changed_at ? new Date(dbCam.changed_at).toLocaleString('ko-KR') : '기록 없음'}</span>
        </div>
      </aside>
    </div>
  </section>;
}
