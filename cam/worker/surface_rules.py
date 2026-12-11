"""표면 판정 규칙 (모델·DB·영상과 무관한 순수 계산). 테스트: tests/test_surface_rules.py

  - 코일 1개 = 영상의 한 시각 (반복 재생)
  - S5(출측) 카메라 0.2초 간격 2장이 같은 자리(가로 위치)에서 모두 잡혀야 긁힘 확정
  - 확정되면 S4→S1로 거슬러 올라가며 처음 나타난 카메라 = 원인 스탠드
  - 판정 행: 원인 = inspect, 그 뒤 카메라에서 보임 = watch, 안 보임 = normal
"""
from __future__ import annotations

from typing import Callable, Iterable

EXIT_STAND = 5
FRAME_GAP = 0.2       # 초. 같은 코일에서 보는 두 장 사이
MIN_OVERLAP = 0.5     # 가로 겹침 비율 (좁은 쪽 폭 기준) 이 이상이면 같은 자리


def video_time(row_num: int, start_row: int, sec_per_coil: float, duration: float) -> float:
    """코일 행 → 영상 시각(초). 코일마다 sec_per_coil초씩, 영상 길이로 나눈 나머지 (반복 재생)"""
    if row_num < start_row:
        raise ValueError(f"재생 시작 행({start_row}) 이전 코일은 표면 영상이 없습니다: {row_num}")
    return round(((row_num - start_row) * sec_per_coil) % duration, 6)


def frame_times(t: float, duration: float, n: int = 2, gap: float = FRAME_GAP) -> list[float]:
    """한 코일에서 볼 사진 시각들: t부터 gap(0.2초) 간격으로 n장"""
    return [round((t + i * gap) % duration, 6) for i in range(n)]


def _overlap(a, b) -> float:
    """두 가로 구간의 겹침 비율 (좁은 쪽 폭 기준, 0~1)"""
    inter = min(a[1], b[1]) - max(a[0], b[0])
    if inter <= 0:
        return 0.0
    return inter / max(1e-9, min(a[1] - a[0], b[1] - b[0]))


def _columns(boxes: Iterable) -> list[list[float]]:
    """한 장 안에서 가로로 겹치는 상자를 한 줄(긁힘 하나)로 합친다 → [x1, x2, 최고 점수]"""
    cols: list[list[float]] = []
    for x1, _y1, x2, _y2, s in sorted(boxes, key=lambda b: b[0]):
        for c in cols:
            if _overlap((x1, x2), (c[0], c[1])) >= MIN_OVERLAP:
                c[0], c[1], c[2] = min(c[0], x1), max(c[1], x2), max(c[2], s)
                break
        else:
            cols.append([float(x1), float(x2), float(s)])
    return cols


def confirm(frames: list[list]) -> list[dict]:
    """여러 장 모두에서 같은 자리에 잡힌 긁힘만 → [{"x1","x2","score"}]"""
    if not frames:
        return []
    per = [_columns(f) for f in frames]
    out = []
    for c in per[0]:
        x1, x2, s = c
        ok = True
        for other in per[1:]:
            m = [o for o in other if _overlap((x1, x2), (o[0], o[1])) >= MIN_OVERLAP]
            if not m:
                ok = False
                break
            x1, x2, s = min(x1, *[o[0] for o in m]), max(x2, *[o[1] for o in m]), max(s, *[o[2] for o in m])
        if ok:
            out.append({"x1": x1, "x2": x2, "score": s})
    return out


def same_spot(a: dict, b: dict) -> bool:
    """두 긁힘이 같은 자리인지 (가로 겹침 MIN_OVERLAP 이상)"""
    return _overlap((a["x1"], a["x2"]), (b["x1"], b["x2"])) >= MIN_OVERLAP


def trace_origin(seen_at: Callable[[int], bool]) -> int:
    """S4→S1로 거슬러 보며, 긁힘이 안 보이는 첫 카메라 바로 뒤가 원인 스탠드"""
    origin = EXIT_STAND
    for stand in range(EXIT_STAND - 1, 0, -1):
        if not seen_at(stand):
            break
        origin = stand
    return origin


def judgment_rows(coil_id: int, checked: dict[int, list[dict]], origins: list[int], t: float) -> list[dict]:
    """카메라마다 판정 행 1개: 원인 스탠드 = inspect, 긁힘이 보이면 watch, 없으면 normal. 점수는 그 카메라의 가장 높은 YOLO 점수"""
    rows = []
    for stand in sorted(checked, reverse=True):
        found = checked[stand]
        best = max((f["score"] for f in found), default=0.0)
        decision = "inspect" if stand in origins else ("watch" if found else "normal")
        rows.append({
            "domain": "surface", "coil_id": int(coil_id), "stand": int(stand), "roll_id": None,
            "score": float(best), "prob": float(best), "decision": decision,
            "features": {"camera": f"S{stand}", "t": float(t), "boxes": found, "origin_stands": sorted(set(origins))},
        })
    return rows
