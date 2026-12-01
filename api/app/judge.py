"""판정 규칙 (B안 판정기의 첫 조각, TDD로 작성)

모델이 낸 확률을 경보선과 비교해 판정 하나를 정한다.
A안에서는 데이터팀이 미리 계산해서 적재했고, B안에서는 서버가 이 함수로 직접 정한다.
테스트: tests/test_unit.py 의 test_decide_*
"""
from typing import Optional

DECISIONS = ('normal', 'watch', 'inspect', 'hold')


def decide(prob: Optional[float], threshold: float, product_is_new: bool = False) -> str:
    """확률 → 판정

    - 처음 보는 제품이거나 확률을 못 구했으면 'hold' (판정 보류)
    - 확률이 경보선 이상이면 'inspect', 아니면 'normal'
    """
    if not 0 <= threshold <= 1:
        raise ValueError(f'경보선은 0~1 사이여야 합니다: {threshold}')
    if product_is_new or prob is None:
        return 'hold'
    if not 0 <= prob <= 1:
        raise ValueError(f'확률은 0~1 사이여야 합니다: {prob}')
    return 'inspect' if prob >= threshold else 'normal'
