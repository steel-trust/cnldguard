"""주차별 CT의 고정 규칙 (학습·채점 범위, 게이트). 모델·데이터 없이 테스트할 수 있게 따로 둔다.

ct_weekly.py 가 이 함수들을 쓴다. 규칙을 바꾸려면 tests/test_ct_rules.py 를 먼저 고친다.
"""
from __future__ import annotations

import numpy as np

WEEKS = 4


def week_of(row_num, weeks: int = WEEKS) -> np.ndarray:
    """파일 5의 행 번호(0부터)를 시간순 weeks주로 똑같이 나눈 주차(0~weeks-1)."""
    r = np.asarray(row_num)
    return (r * weeks // len(r)).astype(int)


def round_masks(data_id, week, k: int, weeks: int = WEEKS):
    """회차 k: 학습 = 파일 5가 아닌 것 + 5번 0~k-1주차, 채점 = 5번 k주차. (학습, 채점) 불리언 배열."""
    if not 1 <= k < weeks:
        raise ValueError(f"회차는 1~{weeks - 1} (받은 값 {k})")
    data_id, week = np.asarray(data_id), np.asarray(week)
    is5 = data_id == 5
    train = (~is5) | (is5 & (week >= 0) & (week < k))
    test = is5 & (week == k)
    return train, test


def gate(cand: dict, act: dict, types) -> tuple[bool, list[str]]:
    """같은 주 데이터로 후보와 운영 모델 비교. 분야마다 재현율 >=, 오경보/1000 <=, 놓침 <= 이어야 통과."""
    why = []
    for t in types:
        c, a = cand.get(t), act.get(t)
        if c is None or a is None:
            why.append(f"{t} 지표 없음")
            continue
        if c["recall"] < a["recall"]:
            why.append(f"{t} 재현율 {c['recall']}<{a['recall']}")
        if c["FA_per_1000"] > a["FA_per_1000"]:
            why.append(f"{t} 오경보 {c['FA_per_1000']}>{a['FA_per_1000']}")
        if c["FN"] > a["FN"]:
            why.append(f"{t} 놓침 {c['FN']}>{a['FN']}")
    return (not why), why


def next_round(weeks_landed: int, done, weeks: int = WEEKS):
    """주 데이터가 weeks_landed주치 도착했을 때 돌릴 회차. 기다리거나 이미 했으면 None.
    회차 k = 도착한 주 - 1 (마지막 도착 주를 채점, 그 전 주까지 학습)."""
    k = weeks_landed - 1
    done = sorted(int(x) for x in done)
    if k < 1:
        return None
    if k in done:
        return None
    if k >= weeks:
        raise ValueError(f"{weeks_landed}주차는 없습니다 (파일 5는 {weeks}주)")
    if k != (done[-1] if done else 0) + 1:
        raise ValueError(f"회차 순서가 어긋났습니다 (끝난 회차 {done}, 이번 {k})")
    return k


def sha256_of(path) -> str:
    """파일 sha256 (1MB씩 읽음)"""
    import hashlib
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def check_sha256(path, expected) -> None:
    """모델 파일을 열기(joblib.load) 전에 부른다. 기록된 sha256과 다르거나 기록이 없으면 ValueError."""
    if not expected:
        raise ValueError(f"기록된 sha256이 없습니다: {path}")
    got = sha256_of(path)
    if got != expected:
        raise ValueError(f"모델 파일 sha256 불일치: {path} (기록 {expected[:12]}…, 실제 {got[:12]}…)")
