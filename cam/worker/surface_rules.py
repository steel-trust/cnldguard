"""표면 판정 규칙 (모델·DB·영상과 무관한 순수 계산). 테스트: tests/test_surface_rules.py

  - 코일 1개 = 영상의 한 시각 (반복 재생)
  - S5(출측) 카메라 0.2초 간격 2장 모두에서 같은 긁힘(가로 중심 8px 이내)이 잡혀야 확정
  - 나란한 긁힘·같은 세로줄의 떨어진 긁힘은 따로 센다 (12/11 CV팀 '인접 긁힘 구별')
  - 확정되면 S4→S1로 거슬러 올라가며 처음 나타난 카메라 = 원인 스탠드
  - 판정 행: 원인 = inspect, 그 뒤 카메라에서 보임 = watch, 안 보임 = normal (긁힘 목록에서 정함)
"""
from __future__ import annotations

from typing import Callable, Iterable

EXIT_STAND = 5
FRAME_GAP = 0.2       # 초. 같은 코일에서 보는 두 장 사이
# 같은 긁힘 기준 (12/11 CV팀, CR7-DET 400×400 사진 픽셀 기준. 영상은 사진을 1:1로 붙임)
SAME_DX = 8.0         # 가로 중심 차이 이내면 같은 세로줄 (상자 중심 오차 90%가 3px, 나란한 다른 긁힘은 최소 13.3px)
MIN_GAP = 20.0        # 같은 세로줄에서 이 이상 떨어지면 다른 긁힘 (따로 표시된 긁힘 틈 하위 10%가 46px)
INSIDE = 0.7          # 조각 면적의 이 비율 이상이 긴 상자 안이면 중복 상자


def video_time(row_num: int, start_row: int, sec_per_coil: float, duration: float) -> float:
    if row_num < start_row:
        raise ValueError(f"재생 시작 행({start_row}) 이전 코일은 표면 영상이 없습니다: {row_num}")
    return round(((row_num - start_row) * sec_per_coil) % duration, 6)


def frame_times(t: float, duration: float, n: int = 2, gap: float = FRAME_GAP) -> list[float]:
    return [round((t + i * gap) % duration, 6) for i in range(n)]


def _cx(g) -> float:
    return (g["x1"] + g["x2"]) / 2


def _as_scratch(b) -> dict:
    x1, y1, x2, y2, s = b[:5]
    return {"x1": float(x1), "x2": float(x2), "y1": float(y1), "y2": float(y2), "score": float(s)}


def same_line(a: dict, b: dict) -> bool:
    """같은 세로줄 = 가로 중심 차이 SAME_DX 이내 (세로 위치는 안 봄. 원인 기억용)"""
    return abs(_cx(a) - _cx(b)) <= SAME_DX


def same_scratch(a: dict, b: dict) -> bool:
    """카메라끼리 같은 긁힘 = 같은 세로줄 + 세로 구간 겹침 (같은 프레임 번호 = 같은 강판 구간)"""
    return same_line(a, b) and min(a["y2"], b["y2"]) > max(a["y1"], b["y1"])


def _gap(a: dict, b: dict) -> float:
    return max(a["y1"], b["y1"]) - min(a["y2"], b["y2"])


def _union(a: dict, b: dict) -> dict:
    return {"x1": min(a["x1"], b["x1"]), "x2": max(a["x2"], b["x2"]), "y1": min(a["y1"], b["y1"]),
            "y2": max(a["y2"], b["y2"]), "score": max(a["score"], b["score"])}


def _inside(piece: dict, long_: dict) -> float:
    w = min(piece["x2"], long_["x2"]) - max(piece["x1"], long_["x1"])
    h = min(piece["y2"], long_["y2"]) - max(piece["y1"], long_["y1"])
    area = (piece["x2"] - piece["x1"]) * (piece["y2"] - piece["y1"])
    return max(0.0, w) * max(0.0, h) / max(1e-9, area)


def _runs(items: list[dict]) -> list[list[dict]]:
    """세로 순으로 놓고 틈이 MIN_GAP 미만이면 한 덩어리"""
    out: list[list[dict]] = []
    for g in sorted(items, key=lambda g: g["y1"]):
        if out and _gap(max(out[-1], key=lambda o: o["y2"]), g) < MIN_GAP:
            out[-1].append(g)
        else:
            out.append([g])
    return out


def scratches(boxes: Iterable) -> list[dict]:
    """한 장 안의 상자 → 긁힘 목록 [{"x1","x2","y1","y2","score"}] (12/11 CV팀 '인접 긁힘 구별')

    1) 긴 상자 안(면적 INSIDE 이상)에 같은 세로줄 조각이 있으면: 조각이 틈 MIN_GAP 이상으로 2덩어리 이상 → 조각을 남김,
       아니면 → 긴 상자만 남김 (같은 긁힘의 중복)
    2) 같은 세로줄에서 틈 MIN_GAP 미만이면 이어 붙여 하나
    3) 가로 중심이 SAME_DX 넘게 떨어지면 상자가 겹쳐도 다른 긁힘
    """
    items = [_as_scratch(b) for b in boxes]
    area = lambda g: (g["x2"] - g["x1"]) * (g["y2"] - g["y1"])
    gone: set[int] = set()
    for i in sorted(range(len(items)), key=lambda k: -area(items[k])):
        if i in gone:
            continue
        L = items[i]
        pieces = [j for j in range(len(items)) if j != i and j not in gone and area(items[j]) <= area(L)
                  and same_line(items[j], L) and _inside(items[j], L) >= INSIDE]
        if not pieces:
            continue
        if len(_runs([items[j] for j in pieces])) >= 2:
            gone.add(i)
        else:
            L.update(score=max([L["score"]] + [items[j]["score"] for j in pieces]))
            gone.update(pieces)
    out: list[dict] = []
    for g in sorted((items[k] for k in range(len(items)) if k not in gone), key=lambda g: g["y1"]):
        for o in out:
            if same_line(o, g) and _gap(o, g) < MIN_GAP:
                o.update(_union(o, g))
                break
        else:
            out.append(dict(g))
    return out


def confirm(frames: list[list]) -> list[dict]:
    """여러 장 모두에서 잡힌 같은 긁힘만 (가로 중심 SAME_DX 이내, 1:1, 같은 세로줄은 위에서부터 짝지음)
    → [{"x1","x2","y1","y2","score"}]. 가로는 합치고 세로는 첫 장 기준 (장 사이에 강판이 내려감)"""
    if not frames:
        return []
    per = [scratches(f) for f in frames]
    out = []
    for g in sorted(per[0], key=lambda g: g["y1"]):
        cur, ok = dict(g), True
        for other in per[1:]:
            cand = [o for o in other if not o.get("_used") and same_line(cur, o)]
            if not cand:
                ok = False
                break
            m = min(cand, key=lambda o: (o["y1"], abs(_cx(o) - _cx(cur))))
            m["_used"] = True
            cur.update(x1=min(cur["x1"], m["x1"]), x2=max(cur["x2"], m["x2"]), score=max(cur["score"], m["score"]))
        if ok:
            out.append(cur)
    return out


def trace_origin(seen_at: Callable[[int], bool]) -> int:
    """S4→S1로 거슬러 보며, 긁힘이 안 보이는 첫 카메라 바로 뒤가 원인 스탠드"""
    origin = EXIT_STAND
    for stand in range(EXIT_STAND - 1, 0, -1):
        if not seen_at(stand):
            break
        origin = stand
    return origin


def trace_all(targets: list[dict], look: Callable[[int], list[dict]]) -> tuple[list[int], dict[int, list[dict]]]:
    """S5에서 확정된 긁힘 여러 개를 같이 거슬러 본다. 카메라마다 look()은 한 번만 (사진 한 장에 긁힘이 전부 나옴)

    반환: (긁힘마다 원인 스탠드, {본 카메라: 그 카메라에서 이어진 긁힘들})"""
    origins = [EXIT_STAND] * len(targets)
    alive = set(range(len(targets)))
    hits: dict[int, list[dict]] = {}
    for stand in range(EXIT_STAND - 1, 0, -1):
        if not alive:
            break
        found, lst = look(stand), hits.setdefault(stand, [])
        for i in sorted(alive):
            m = [b for b in found if same_scratch(b, targets[i])]
            if m:
                origins[i] = stand
                lst.extend(b for b in m if b not in lst)
            else:
                alive.discard(i)
    return origins, hits


def judgment_rows(coil_id: int, checked: dict[int, list[dict]], scratches: list[dict], t: float) -> list[dict]:
    """카메라 1대 = 1행. 상태는 긁힘 목록(scratches: 긁힘마다 origin)에서 정한다
      - 그 스탠드가 원인인 긁힘이 하나라도 있으면 inspect, 아니면 보이는 긁힘이 있으면 watch, 없으면 normal
      - 원인을 이어 쓴 긁힘(다시 보지 않은 카메라)도 원인~S5 행을 만든다 (from_memory) → 경보가 끊기지 않음"""
    stands = set(checked) | {s for g in scratches for s in range(g["origin"], EXIT_STAND + 1)}
    origins = sorted({g["origin"] for g in scratches})
    rows = []
    for stand in sorted(stands, reverse=True):
        found = checked.get(stand, [])
        covering = [g for g in scratches if g["origin"] <= stand]
        fresh = stand in checked
        best = max((f["score"] for f in (found if fresh else covering)), default=0.0)
        decision = "inspect" if stand in origins else ("watch" if found or covering else "normal")
        rows.append({
            "domain": "surface", "coil_id": int(coil_id), "stand": int(stand), "roll_id": None,
            "score": float(best), "prob": float(best), "decision": decision,
            "features": {"camera": f"S{stand}", "t": float(t), "boxes": found, "origin_stands": origins,
                         "scratches": scratches, "from_memory": not fresh},
        })
    return rows
