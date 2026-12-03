"""가동 감지 기준 구현 (OpenCV) — 화면의 브라우저 CV(web/src/cvLite.js)와 같은 계산

대시보드의 스탠드 카메라는 브라우저가 3D 모델로 그리고, 그 화면을 브라우저 CV가 직접 분석한다.
이 파일은 그 계산의 기준이 되는 OpenCV 구현이다. 두 구현은 같은 프레임에 같은 결과를 낸다
(회색조·블러 화소 단위로 일치, 상태 판정 900/900 일치 — README.md).

쓰임
  - 실제 카메라 영상(파일·RTSP)으로 기준값을 보정할 때:  python detector.py 영상.mp4 [--csv 결과.csv]
  - 브라우저 구현을 고친 뒤 결과가 같은지 비교할 때

판정 방법
  회색조 → 블러(노이즈 제거) → 감지 영역(ROI)만 자르기 → 이전 프레임과 차이(absdiff)
  → 차이가 pixel_threshold보다 큰 화소의 비율 = motion_ratio
  → 최근 프레임들의 중앙값(순간 흔들림 제거) → 히스테리시스(켜짐·꺼짐 기준을 다르게, 일정 시간 유지돼야 인정)
"""
import argparse
import logging
from collections import deque
from dataclasses import dataclass, field
from statistics import median

import cv2
import numpy as np

log = logging.getLogger('cam')

# ---------- 감지 기준 (모의 영상으로 보정한 기본값, tcm.camera.params로 덮어쓸 수 있음) ----------
DEFAULT_ROI = {'x': 0.15, 'y': 0.07, 'w': 0.70, 'h': 0.79}   # 화면 비율. 맨 위·아래(글자 HUD, 바닥) 제외
DEFAULT_PARAMS = {
    'pixel_threshold': 20,     # 화소 밝기 차이가 이보다 크면 '바뀐 화소' (센서 노이즈·조명 깜빡임은 이보다 작다)
    'threshold': 0.012,        # 가동으로 판정하는 motion_ratio (켜짐 기준)
    'off_threshold': 0.006,    # 정지로 판정하는 motion_ratio (꺼짐 기준, 켜짐보다 낮게 → 경계에서 깜빡이지 않게)
    'window': 7,               # 중앙값을 낼 최근 프레임 수 (1픽셀 흔들림 같은 순간 튐 제거)
    'on_hold_sec': 0.5,        # 켜짐 기준을 이만큼 계속 넘어야 가동으로 바꿈
    'off_hold_sec': 1.5,       # 꺼짐 기준 아래로 이만큼 계속 있어야 정지로 바꿈
    'dark_mean': 15,           # 평균 밝기가 이보다 낮고
    'dark_std': 8,             # 밝기 편차도 이보다 작으면 → 검은 화면(신호 없음)
    'nosignal_hold_sec': 1.0,
}


@dataclass
class Sample:
    raw: float          # 이번 프레임의 motion_ratio
    score: float        # 중앙값 (판정에 쓰는 값)
    dark: bool          # 검은 화면인가
    state: str          # 판정 결과
    changed: bool       # 이번 프레임에서 상태가 바뀌었나


@dataclass
class MotionDetector:
    """프레임을 하나씩 넣으면 motion_ratio와 상태를 돌려준다 (DB·네트워크와 무관 → 단독 테스트 가능)"""
    fps: float
    roi: dict = field(default_factory=lambda: dict(DEFAULT_ROI))
    params: dict = field(default_factory=lambda: dict(DEFAULT_PARAMS))
    state: str = 'no_signal'

    def __post_init__(self):
        self.prev = None
        self.recent = deque(maxlen=int(self.params['window']))
        self.pending, self.pending_since = None, 0

    def configure(self, roi=None, params=None):
        if roi:
            self.roi = {**DEFAULT_ROI, **roi}
        if params:
            self.params = {**DEFAULT_PARAMS, **params}
            self.recent = deque(self.recent, maxlen=int(self.params['window']))

    def _crop(self, gray):
        h, w = gray.shape
        r = self.roi
        x0, y0 = int(r['x'] * w), int(r['y'] * h)
        x1, y1 = int((r['x'] + r['w']) * w), int((r['y'] + r['h']) * h)
        return gray[y0:y1, x0:x1]

    def _want(self, target, hold_sec, now_frame):
        """target 상태가 hold_sec 동안 이어지면 확정 (히스테리시스의 '유지 시간')"""
        if self.pending != target:
            self.pending, self.pending_since = target, now_frame
        return now_frame - self.pending_since + 1 >= hold_sec * self.fps

    def update(self, frame, index: int) -> Sample:
        p = self.params
        if frame is None:                                   # 읽기 실패 = 신호 없음
            self.prev = None
            self.recent.clear()
            return self._set('no_signal', 0.0, 0.0, True)
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        gray = cv2.GaussianBlur(gray, (5, 5), 0)            # 센서 노이즈 완화
        roi = self._crop(gray)
        dark = roi.mean() < p['dark_mean'] and roi.std() < p['dark_std']

        raw = 0.0
        if self.prev is not None and self.prev.shape == roi.shape:
            diff = cv2.absdiff(roi, self.prev)                                      # 이전 프레임과의 차이
            _, mask = cv2.threshold(diff, p['pixel_threshold'], 255, cv2.THRESH_BINARY)
            raw = cv2.countNonZero(mask) / mask.size                                # 바뀐 화소 비율
        # 검은 화면 다음 첫 프레임은 '검정→밝음' 차이가 커서 가동으로 오판하므로, 검은 화면은 비교 기준으로 쓰지 않는다
        self.prev = None if dark else roi
        if dark:
            self.recent.clear()
        else:
            self.recent.append(raw)
        score = median(self.recent) if self.recent else 0.0

        # ----- 판정 -----
        if dark:
            target, hold = 'no_signal', p['nosignal_hold_sec']
        elif score >= p['threshold']:
            target, hold = 'running', p['on_hold_sec']
        elif score <= p['off_threshold']:
            target, hold = 'stopped', p['off_hold_sec']
        else:                                               # 두 기준 사이 = 지금 상태 유지
            target, hold = self.state, 0
        if self.state == 'no_signal' and not dark:
            # 신호가 돌아오면 짧은 유지 시간으로 바로 가동/정지를 보여 준다 (정지 확정 1.5초를 기다리지 않음)
            # 단, 중앙값 창이 찰 때까지는 기다린다 (첫 프레임은 비교 대상이 없어 0 → '정지' 오기록 방지)
            if len(self.recent) < p['window']:
                target, hold = 'no_signal', 0
            else:
                target, hold = ('running' if score >= p['threshold'] else 'stopped'), p['on_hold_sec']

        if target != self.state and self._want(target, hold, index):
            return self._set(target, raw, score, dark)
        if target == self.state:
            self.pending = None
        return Sample(raw, score, dark, self.state, False)

    def _set(self, state, raw, score, dark):
        changed = state != self.state
        self.state = state
        self.pending = None
        return Sample(raw, score, dark, state, changed)


def main():
    ap = argparse.ArgumentParser(description='영상 파일(또는 rtsp://)의 가동/정지 판정')
    ap.add_argument('source', help='영상 파일 경로 또는 rtsp:// 주소')
    ap.add_argument('--fps', type=float, default=0, help='판정에 쓸 초당 프레임 (0이면 영상 fps)')
    ap.add_argument('--pixel-threshold', type=int, default=DEFAULT_PARAMS['pixel_threshold'])
    ap.add_argument('--csv', help='프레임별 결과를 저장할 CSV 경로')
    a = ap.parse_args()
    cap = cv2.VideoCapture(a.source)
    if not cap.isOpened():
        raise SystemExit(f'영상을 열 수 없음: {a.source}')
    src_fps = cap.get(cv2.CAP_PROP_FPS) or 30
    fps = a.fps or src_fps
    step = max(1, round(src_fps / fps))
    det = MotionDetector(fps=src_fps / step, params={**DEFAULT_PARAMS, 'pixel_threshold': a.pixel_threshold})
    out = open(a.csv, 'w', encoding='utf-8') if a.csv else None
    if out:
        out.write('frame,sec,raw,score,state\n')
    i = n = 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        if i % step == 0:
            s = det.update(frame, n)
            sec = i / src_fps
            if out:
                out.write(f'{i},{sec:.2f},{s.raw:.5f},{s.score:.5f},{s.state}\n')
            if s.changed:
                print(f'{sec:7.2f}s  {s.state:9s}  motion_ratio={s.score:.4f}')
            n += 1
        i += 1
    if out:
        out.close()


if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO, format='%(message)s')
    main()
