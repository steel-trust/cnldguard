// 브라우저 CV: 카메라 화면(3D)을 프레임마다 분석해 가동(running) / 정지(stopped) / 신호 없음(no_signal)을 판정한다.
//
// OpenCV(cam/detector.py)와 같은 연산을 같은 이름으로 옮겼다. OpenCV.js(약 10MB)를 받지 않아도 오프라인에서 돈다.
//   cvtColor(BGR2GRAY)  : 0.299 R + 0.587 G + 0.114 B (OpenCV와 같은 고정소수점 반올림)
//   GaussianBlur(5x5,0) : OpenCV가 sigma=0일 때 쓰는 고정 커널 [1,4,6,4,1]/16, 가로·세로 분리, 경계는 BORDER_REFLECT_101
//   absdiff → threshold(THRESH_BINARY) → countNonZero / 화소 수 = motion_ratio
//   최근 프레임 중앙값 + 히스테리시스(켜짐·꺼짐 기준과 유지 시간) — 판정 규칙은 Python과 같다
// Python OpenCV와 같은 프레임을 넣어 비교 검증했다 (cam/README.md).

export const DEFAULT_ROI = { x: 0.08, y: 0.06, w: 0.84, h: 0.86 };
export const DEFAULT_PARAMS = {
  pixel_threshold: 20,    // 화소 밝기 차이가 이보다 크면 '바뀐 화소'
  threshold: 0.012,       // 가동 판정 motion_ratio (켜짐 기준)
  off_threshold: 0.006,   // 정지 판정 motion_ratio (꺼짐 기준)
  window: 7,              // 중앙값을 낼 최근 프레임 수
  on_hold_sec: 0.5,
  off_hold_sec: 1.5,
  dark_mean: 15,
  dark_std: 8,
  nosignal_hold_sec: 1.0,
};

// ---------- OpenCV 연산 ----------
/** RGBA(ImageData.data) → 회색조 Uint8Array. cv2.cvtColor(..., COLOR_BGR2GRAY)와 같은 계수·반올림 */
export function cvtColorGray(rgba, w, h) {
  const out = new Uint8Array(w * h);
  // OpenCV: (R*4899 + G*9617 + B*1868 + 8192) >> 14
  for (let i = 0, p = 0; i < out.length; i++, p += 4) out[i] = (rgba[p] * 4899 + rgba[p + 1] * 9617 + rgba[p + 2] * 1868 + 8192) >> 14;
  return out;
}

const reflect101 = (i, n) => (i < 0 ? -i : i >= n ? 2 * n - 2 - i : i);

/** cv2.GaussianBlur(src, (5,5), 0) — 고정 커널 [1,4,6,4,1]/16, BORDER_REFLECT_101 */
export function gaussianBlur5(src, w, h) {
  const tmp = new Uint16Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      tmp[row + x] = src[row + reflect101(x - 2, w)] + 4 * src[row + reflect101(x - 1, w)] + 6 * src[row + x]
        + 4 * src[row + reflect101(x + 1, w)] + src[row + reflect101(x + 2, w)];
    }
  }
  for (let y = 0; y < h; y++) {
    const r0 = reflect101(y - 2, h) * w, r1 = reflect101(y - 1, h) * w, r2 = y * w, r3 = reflect101(y + 1, h) * w, r4 = reflect101(y + 2, h) * w;
    for (let x = 0; x < w; x++) {
      const v = tmp[r0 + x] + 4 * tmp[r1 + x] + 6 * tmp[r2 + x] + 4 * tmp[r3 + x] + tmp[r4 + x];
      out[r2 + x] = (v + 128) >> 8;                      // /256, 반올림
    }
  }
  return out;
}

/** ROI 자르기 (화면 비율) */
export function cropRoi(gray, w, h, roi = DEFAULT_ROI) {
  const x0 = Math.floor(roi.x * w), y0 = Math.floor(roi.y * h);
  const x1 = Math.floor((roi.x + roi.w) * w), y1 = Math.floor((roi.y + roi.h) * h);
  const cw = x1 - x0, ch = y1 - y0, out = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) out.set(gray.subarray((y0 + y) * w + x0, (y0 + y) * w + x1), y * cw);
  return { data: out, w: cw, h: ch, x0, y0 };
}

/** absdiff + threshold(THRESH_BINARY) → { mask, ratio } */
export function diffMask(a, b, thresh) {
  const mask = new Uint8Array(a.length);
  let n = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] > b[i] ? a[i] - b[i] : b[i] - a[i];
    if (d > thresh) { mask[i] = 255; n++; }
  }
  return { mask, ratio: a.length ? n / a.length : 0 };
}

function meanStd(a) {
  let s = 0, s2 = 0;
  for (let i = 0; i < a.length; i++) { s += a[i]; s2 += a[i] * a[i]; }
  const m = s / a.length;
  return [m, Math.sqrt(Math.max(0, s2 / a.length - m * m))];
}

const median = list => {
  const s = [...list].sort((x, y) => x - y), k = s.length >> 1;
  return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2;
};

// ---------- 판정 (cam/detector.py MotionDetector와 같은 규칙) ----------
export class MotionDetector {
  constructor(fps, params = {}, roi = {}) {
    this.fps = fps;
    this.params = { ...DEFAULT_PARAMS, ...params };
    this.roi = { ...DEFAULT_ROI, ...roi };
    this.reset();
  }

  reset() {
    this.prev = null;
    this.recent = [];
    this.state = 'no_signal';
    this.pending = null;
    this.pendingSince = 0;
    this.index = 0;
  }

  _want(target, holdSec) {
    if (this.pending !== target) { this.pending = target; this.pendingSince = this.index; }
    return this.index - this.pendingSince + 1 >= holdSec * this.fps;
  }

  /** rgba = ImageData.data (null이면 영상을 못 받은 것 = 신호 없음) → 판정 결과 + 시각화용 중간 결과 */
  update(rgba, w, h) {
    const p = this.params;
    let raw = 0, dark = true, roi = null, mask = null;
    if (rgba) {
      const gray = gaussianBlur5(cvtColorGray(rgba, w, h), w, h);
      roi = cropRoi(gray, w, h, this.roi);
      const [m, sd] = meanStd(roi.data);
      dark = m < p.dark_mean && sd < p.dark_std;
      if (this.prev && this.prev.length === roi.data.length) {
        const d = diffMask(roi.data, this.prev, p.pixel_threshold);
        raw = d.ratio; mask = d.mask;
      }
      // 검은 화면은 비교 기준으로 쓰지 않는다 (검정→밝음 차이로 가동 오판 방지)
      this.prev = dark ? null : roi.data;
    } else {
      this.prev = null;
    }
    if (dark) this.recent = []; else { this.recent.push(raw); if (this.recent.length > p.window) this.recent.shift(); }
    const score = this.recent.length ? median(this.recent) : 0;

    let target, hold;
    if (dark) { target = 'no_signal'; hold = p.nosignal_hold_sec; }
    else if (score >= p.threshold) { target = 'running'; hold = p.on_hold_sec; }
    else if (score <= p.off_threshold) { target = 'stopped'; hold = p.off_hold_sec; }
    else { target = this.state; hold = 0; }
    if (this.state === 'no_signal' && !dark) {           // 신호가 돌아오면 짧게 확정
      // 단, 중앙값 창(7번)이 찰 때까지는 기다린다 — 첫 프레임은 비교 대상이 없어 0이라 '정지'로 잘못 기록되므로
      if (this.recent.length < p.window) { target = 'no_signal'; hold = 0; }
      else { target = score >= p.threshold ? 'running' : 'stopped'; hold = p.on_hold_sec; }
    }
    let changed = false;
    if (target !== this.state && this._want(target, hold)) { this.state = target; this.pending = null; changed = true; }
    else if (target === this.state) this.pending = null;
    // 확정까지 남은 비율 (화면에 '판정 대기' 막대로 보여 줌)
    const pendingProgress = this.pending && this.pending !== this.state
      ? Math.min(1, (this.index - this.pendingSince + 1) / Math.max(1, hold * this.fps)) : 0;
    this.index += 1;
    return { state: this.state, changed, raw, score, dark, roi, mask, pending: this.pending, pendingProgress };
  }
}
