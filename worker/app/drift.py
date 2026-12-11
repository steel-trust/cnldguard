"""입력 데이터 드리프트 (PSI)

무엇을 비교하나
  기준: 학습 구간(재생 시작 전 행 0 ~ REPLAY_START-1)의 원본 측정값
  대상: 재생 구간에서 WINDOW개 코일이 쌓일 때마다 그 창의 원본 측정값
  모델 피처가 아니라 원본 센서값을 본다. 피처는 기준선이 자동으로 바뀌면 같이 움직여서
  "데이터가 변했는지"와 "보정이 바뀌었는지"가 섞이기 때문이다.

PSI = Σ (q - p) · ln(q / p),  p = 기준 구간 비율, q = 대상 창 비율 (기준 구간 분위수 10칸)
  < 0.1 안정, 0.1 ~ 0.2 관찰, > 0.2 변화 (flagged)
기준 구간은 DB에서 언제든 다시 계산할 수 있으므로 상태를 따로 저장하지 않는다.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

BINS = 10
EPS = 1e-4
PSI_FLAG = 0.2
STAND_COLS = ("force", "torque", "motor_power", "reduction", "roll_speed", "tension")
COLUMNS = tuple(f"{c}_{s}" for c in STAND_COLS for s in range(1, 6)) + ("tension_0", "thickness_entry", "width")


def reference(raw: pd.DataFrame, columns=COLUMNS) -> dict[str, tuple[np.ndarray, np.ndarray]]:
    """기준 구간 → {컬럼: (칸 경계, 칸 비율)}. 값이 하나뿐인 컬럼은 건너뜀."""
    ref = {}
    for c in columns:
        x = raw[c].to_numpy(float)
        x = x[np.isfinite(x)]
        if len(x) < BINS * 5:
            continue
        edges = np.unique(np.quantile(x, np.linspace(0, 1, BINS + 1)[1:-1]))
        if len(edges) == 0:
            continue
        p = np.bincount(np.searchsorted(edges, x, side="right"), minlength=len(edges) + 1) / len(x)
        ref[c] = (edges, p)
    return ref


def psi(ref: dict[str, tuple[np.ndarray, np.ndarray]], window: pd.DataFrame) -> dict[str, float]:
    """피처별 PSI(분포 이동 지수): 기준 구간 분포(ref: 구간 경계·비율)와 최근 판정 구간(window)을 비교한다. 값이 클수록 입력 분포가 달라졌다는 뜻"""
    out = {}
    for c, (edges, p) in ref.items():
        x = window[c].to_numpy(float)
        x = x[np.isfinite(x)]
        if len(x) == 0:
            continue
        q = np.bincount(np.searchsorted(edges, x, side="right"), minlength=len(edges) + 1) / len(x)
        pp, qq = np.clip(p, EPS, None), np.clip(q, EPS, None)
        out[c] = float(np.sum((qq - pp) * np.log(qq / pp)))
    return out
