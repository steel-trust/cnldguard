"""S3 스탠드 모의 카메라 영상 만들기

실제 설비 영상이 생기기 전까지 쓰는 '가짜 카메라' 영상이다. 감지기(detector.py)가
가동·정지·신호 없음을 모두 겪어 보도록 60초 안에 아래 구간을 넣고, 끝나면 처음으로 이어진다(반복 재생).

    0~ 2초  가속        2~20초  가동        20~22초 감속        22~36초 정지
   36~38초  가속       38~52초  가동        52~54초 감속        54~56초 정지
   56~59초  신호 없음(검은 화면)             59~60초 정지

실제 카메라처럼 보이도록 넣은 방해 요소 (감지기 임계값을 정할 때 이걸 견뎌야 한다)
  - 센서 노이즈: 매 프레임 화소마다 조금씩 다른 값
  - 조명 깜빡임: 화면 전체 밝기가 천천히 오르내림
  - 카메라 흔들림: 가끔 1픽셀씩 화면이 밀림
  - 화면 글자(HUD, 왼쪽 아래): 시계가 매 프레임 바뀜 → 감지 영역(ROI)에서 빼야 함

사용: python make_mock_video.py out/s3_mock.mp4  [--seconds 60 --fps 15]
"""
import argparse
import math
from pathlib import Path

import cv2
import numpy as np

W, H = 960, 540
PASS_Y = 270                        # 판(스트립)이 지나가는 높이
ROLLS = [                           # (중심 y, 반지름, 회전 방향, 이름)  — 판 기준 위/아래로 작업롤·보강롤
    (PASS_Y - 34, 32, -1, 'WR-T'),
    (PASS_Y + 34, 32, +1, 'WR-B'),
    (PASS_Y - 34 - 32 - 74, 74, +1, 'BUR-T'),
    (PASS_Y + 34 + 32 + 74, 74, -1, 'BUR-B'),
]
CX = 480
WORK_REV_PER_SEC = 0.9              # 최고 속도에서 작업롤 회전수 (초당)
STRIP_PX_PER_SEC = 260              # 최고 속도에서 판이 움직이는 속도 (픽셀/초)


def speed_at(t: float) -> float:
    """시각 t(초)의 상대 속도 0~1. 가속·감속은 부드럽게(코사인)"""
    def ramp(a, b, up):
        x = (t - a) / (b - a)
        s = 0.5 - 0.5 * math.cos(math.pi * x)
        return s if up else 1 - s
    for a, b, kind in [(0, 2, 'up'), (2, 20, 'run'), (20, 22, 'down'), (22, 36, 'stop'),
                       (36, 38, 'up'), (38, 52, 'run'), (52, 54, 'down'), (54, 60, 'stop')]:
        if a <= t < b:
            return {'up': ramp(a, b, True), 'down': ramp(a, b, False), 'run': 1.0, 'stop': 0.0}[kind]
    return 0.0


def phase_at(t: float) -> str:
    """정답 라벨 (검증·학습 자료용). 감지기는 이 값을 모른다"""
    if 56 <= t < 59:
        return 'no_signal'
    return 'running' if speed_at(t) > 0.05 else 'stopped'


def make_background(rng) -> np.ndarray:
    """정지된 배경: 공장 벽 그라데이션 + 거친 질감 + 설비 하우징(프레임)"""
    y = np.linspace(0, 1, H, dtype=np.float32)[:, None]
    base = (70 + 40 * y) * np.ones((H, W), np.float32)
    texture = cv2.GaussianBlur(rng.normal(0, 10, (H, W)).astype(np.float32), (0, 0), 3)
    img = np.clip(base + texture, 0, 255).astype(np.uint8)
    img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    img[:, :, 0] = np.clip(img[:, :, 0].astype(int) + 12, 0, 255)          # 살짝 푸른 조명
    # 바닥
    cv2.rectangle(img, (0, 480), (W, H), (52, 56, 60), -1)
    # 하우징: 좌우 기둥 + 위쪽 빔 + 바닥 받침
    for x in (CX - 150, CX + 110):
        cv2.rectangle(img, (x, 40), (x + 40, 480), (88, 96, 104), -1)
        cv2.rectangle(img, (x, 40), (x + 40, 480), (40, 44, 48), 2)
    cv2.rectangle(img, (CX - 160, 28), (CX + 160, 58), (96, 104, 112), -1)
    cv2.rectangle(img, (CX - 170, 470), (CX + 170, 492), (70, 76, 82), -1)
    # 판이 지나가는 롤러 테이블 (좌우)
    for x0, x1 in ((0, CX - 150), (CX + 150, W)):
        cv2.rectangle(img, (x0, PASS_Y + 10), (x1, PASS_Y + 22), (60, 64, 70), -1)
    # 안전 표시선
    for x in range(0, W, 40):
        cv2.line(img, (x, 486), (x + 20, 486), (40, 170, 220), 3)
    return img


def draw_roll(img, cy, r, angle):
    """롤 하나: 몸통 + 회전이 보이도록 반지름 방향 무늬 6개 + 축"""
    cv2.circle(img, (CX, cy), r, (150, 156, 162), -1, cv2.LINE_AA)
    cv2.circle(img, (CX, cy), r, (60, 64, 68), 2, cv2.LINE_AA)
    for k in range(6):
        a = angle + k * math.pi / 3
        x2, y2 = CX + int(r * 0.9 * math.cos(a)), cy + int(r * 0.9 * math.sin(a))
        x1, y1 = CX + int(r * 0.35 * math.cos(a)), cy + int(r * 0.35 * math.sin(a))
        cv2.line(img, (x1, y1), (x2, y2), (70, 74, 80), max(2, r // 14), cv2.LINE_AA)
    cv2.circle(img, (CX, cy), max(4, r // 5), (45, 48, 52), -1, cv2.LINE_AA)


def draw_strip(img, offset):
    """판(스트립): 밝은 띠 + 일정 간격 무늬가 offset만큼 흘러감"""
    cv2.rectangle(img, (0, PASS_Y - 5), (W, PASS_Y + 5), (196, 200, 204), -1)
    period = 70
    start = -int(offset) % period - period
    for x in range(start, W + period, period):
        cv2.line(img, (x, PASS_Y - 4), (x + 18, PASS_Y + 4), (120, 124, 130), 2)


def main():
    ap = argparse.ArgumentParser(description='S3 스탠드 모의 카메라 영상 만들기')
    ap.add_argument('out', nargs='?', default='out/s3_mock.mp4')
    ap.add_argument('--seconds', type=float, default=60)
    ap.add_argument('--fps', type=int, default=15)
    ap.add_argument('--seed', type=int, default=7)
    args = ap.parse_args()

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(args.seed)
    background = make_background(rng)
    writer = cv2.VideoWriter(str(out), cv2.VideoWriter_fourcc(*'mp4v'), args.fps, (W, H))
    if not writer.isOpened():
        raise SystemExit('VideoWriter를 열 수 없습니다 (OpenCV 코덱 확인)')

    n = int(args.seconds * args.fps)
    dt = 1 / args.fps
    angle = 0.0
    strip = 0.0
    for i in range(n):
        t = i * dt
        v = speed_at(t)
        angle += v * WORK_REV_PER_SEC * 2 * math.pi * dt
        strip += v * STRIP_PX_PER_SEC * dt

        if phase_at(t) == 'no_signal':
            frame = rng.normal(6, 2, (H, W, 3)).clip(0, 255).astype(np.uint8)   # 검은 화면 + 약한 잡음
            cv2.putText(frame, 'NO SIGNAL', (W // 2 - 110, H // 2), cv2.FONT_HERSHEY_SIMPLEX, 1.2, (40, 40, 40), 2)
            writer.write(frame)
            continue

        frame = background.copy()
        draw_strip(frame, strip)
        for cy, r, direction, _ in ROLLS:
            # 롤 표면 속도가 같도록: 큰 롤은 천천히 돈다 (각속도 = 선속도 / 반지름)
            draw_roll(frame, cy, r, direction * angle * 32 / r)

        # 조명 깜빡임 (화면 전체 밝기 ±3%)
        gain = 1 + 0.03 * math.sin(2 * math.pi * 0.7 * t)
        frame = np.clip(frame.astype(np.float32) * gain + rng.normal(0, 3.0, frame.shape), 0, 255).astype(np.uint8)
        # 카메라 흔들림: 5% 확률로 1픽셀 밀림
        if rng.random() < 0.05:
            dx, dy = rng.integers(-1, 2, size=2)
            frame = cv2.warpAffine(frame, np.float32([[1, 0, dx], [0, 1, dy]]), (W, H), borderMode=cv2.BORDER_REPLICATE)
        # HUD (감지 영역 밖, 왼쪽 아래 — 대시보드가 위쪽에 자체 표시를 겹쳐 그리므로): 카메라 이름 + 시계
        cv2.rectangle(frame, (0, H - 30), (300, H), (20, 22, 24), -1)
        cv2.putText(frame, f'CAM-01 S3  {int(t // 60):02d}:{t % 60:05.2f}', (8, H - 9),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.6, (220, 230, 235), 1, cv2.LINE_AA)
        writer.write(frame)

    writer.release()
    print(f'저장: {out}  ({n}프레임, {args.fps}fps, {args.seconds:.0f}초, {W}x{H})')


if __name__ == '__main__':
    main()
