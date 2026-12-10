"""테스트용 가짜 냉연 코일 데이터 (실제 CSV·정답 라벨 없이 피처 계산을 돌려 보기 위함)

컬럼 이름은 실제 TCM5 원본(앞 51열)과 같다. 값은 물리적으로 그럴듯한 범위의 난수.
"""
import numpy as np
import pandas as pd

ST = [1, 2, 3, 4, 5]
PRODUCTS = [  # (입측 두께, 출측 두께, 폭, 입측 항복, 출측 항복)
    (3.7, 1.31, 1002.0, 372.0, 566.0),
    (2.8, 0.95, 1220.0, 410.0, 610.0),
    (4.1, 1.69, 1233.0, 325.0, 521.0),
]


def coils(n=300, data_id=3, seed=0, products=PRODUCTS):
    rng = np.random.default_rng(seed)
    p = np.array([products[i % len(products)] for i in range(n)])
    d = {"data_id": data_id, "row_num": np.arange(n), "coil_id": data_id * 1_000_000 + np.arange(n)}
    for j, c in enumerate(["thickness_entry", "thickness_exit", "width", "ys_entry", "ys_exit"]):
        d[c] = p[:, j]
    for s in ST:
        d[f"work_roll_diam_{s}"] = 560 + rng.normal(0, 5, n)
        d[f"work_roll_mileage_{s}"] = (np.arange(n) % 60) * 10.0 + rng.uniform(0, 5, n)
        d[f"reduction_{s}"] = np.clip(0.30 - 0.04 * s + rng.normal(0, 0.005, n) + 0.01 * (p[:, 0] - 3.5), 0.05, 0.5)
        d[f"roll_speed_{s}"] = 3 + 2 * s + rng.normal(0, 0.1, n)
    for s in range(0, 6):
        d[f"tension_{s}"] = 80 + 10 * s + rng.normal(0, 2, n)
    for s in ST:
        f = 4e6 + 1e6 * (p[:, 3] / 400) * (p[:, 2] / 1100) + rng.normal(0, 5e4, n)
        d[f"force_{s}"] = f
        d[f"torque_{s}"] = f * 0.02 * (1 + rng.normal(0, 0.01, n))
        omega = d[f"roll_speed_{s}"] / (d[f"work_roll_diam_{s}"] / 2000)
        d[f"motor_power_{s}"] = d[f"torque_{s}"] * omega / 1000 * (1.05 + rng.normal(0, 0.01, n))
        d[f"gap_{s}"] = rng.normal(1, 0.05, n)
    return pd.DataFrame(d)
